/**
 * Web 进程内的定时巡检。
 *
 * 每 N 分钟（默认 30）在指定工作区开一条新会话、投一句「跑巡检脚本、读日志末行、
 * 报一句」，让空闲的 harness 不会安静太久，同时留下一份看得见的对话记录。
 *
 * 为什么必须在 Web 进程内做：DSH 的 storage 是「内存权威，只在打开时读一次文件」
 * （packages/storage/storage-json/src/single-unit.ts）。由 headless 子进程创建、
 * 再由子进程写进 workspace.json 的会话，Web 内存里永远看不见，必须重启才认。
 * 只有让创建动作发生在 Web 进程内部，attach 才走同一份内存，侧边栏立刻可见。
 *
 * 为什么走 sessionController 而不是 ctx.agents：直接用 ctx.agents.create 建出来的
 * agent 缺 modelSelection 的安装（session-controller 的 selectionFor 里调
 * installModelSelection 那一步），结果 followup 虽然把 user 消息写进了会话，
 * turn 却起不来 —— 会话里只有一句提问、没有回答，也不报错（agent-loop 的 kick()
 * 把异常吞在 driver 边界）。sessionController.create / prompt 是 Web 前端自己走的
 * 路，模型、预设、工作区 attach 全都处理好了。
 *
 * 官方 @deepseek-ai/dsh-schedule 覆盖不到这个场景：它是 agent-scoped、
 * deliveryMode 固定 session-local —— 会话活着才响，会话关了就是 overdue。
 * 「没有任何会话开着也要每半小时醒一次」只能由进程级定时器承担。
 *
 * 配置分两层：组合条目（profile 的 cordis.patch.yml）是 base；设置服务在场时
 * 用 installSection 注册 `wake-timer` 命名空间，设置页改的值写进 settings.yaml
 * 并覆盖 base。设置服务不在场就只读组合条目，行为与没有这段一致。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'

/** Cordis 函数插件名。 */
export const name = 'wake-timer'

/** sessionController 负责建会话并投递 prompt；workspaceRegistry 只用来查工作区 id。 */
export const inject = ['sessionController', 'workspaceRegistry']

/**
 * 可配置项。
 *
 * workspacePath 是巡检会话的落点（该目录会作为工作区出现在侧边栏）；
 * scriptPath / logPath 留空时取 workspacePath 的上一级目录，适合
 * `<workspace>/wake/runs` 这种布局。
 */
export const Config = Schema.object({
  workspacePath: Schema.string().default(''),
  scriptPath: Schema.string().default(''),
  logPath: Schema.string().default(''),
  intervalMs: Schema.natural().default(30 * 60 * 1000),
})

/** 设置页里这个命名空间的名字（小写、连字符文法）。 */
const SETTINGS_NAMESPACE = 'wake-timer'

/** 启动后第一次巡检的延迟，留出 Web 自身启动完的时间。 */
const FIRST_DELAY_MS = 60 * 1000

/** 间隔缺省或非法时的兜底。 */
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000

/** 看一眼有没有人按了手动触发，间隔 2 秒。 */
const TRIGGER_POLL_MS = 2000

/**
 * 把一层配置解析成运行期用得到的路径与间隔。
 * @param config - 组合条目或设置服务解析出的那一层。
 * @returns 巡检落点、脚本、日志、间隔，以及插件自己的两个文件位置。
 */
function resolvePaths(config) {
  const workspacePath = (config.workspacePath ?? '').trim()
  const baseDir = workspacePath === '' ? '' : dirname(workspacePath)
  const scriptPath = (config.scriptPath ?? '').trim()
    || (baseDir === '' ? '' : join(baseDir, 'wake.ps1'))
  const logPath = (config.logPath ?? '').trim()
    || (baseDir === '' ? '' : join(baseDir, 'wake.log'))
  const intervalMs = Number.isFinite(config.intervalMs) && config.intervalMs > 0
    ? config.intervalMs
    : DEFAULT_INTERVAL_MS
  return {
    workspacePath,
    scriptPath,
    logPath,
    intervalMs,
    tracePath: baseDir === '' ? '' : join(baseDir, 'web-timer.log'),
    triggerPath: baseDir === '' ? '' : join(baseDir, 'trigger-now'),
  }
}

/**
 * 拼投给新会话的巡检指令。
 * @param scriptPath - 巡检脚本的绝对路径。
 * @param logPath - 巡检日志的绝对路径。
 * @returns 一整句提示词。
 */
function buildPrompt(scriptPath, logPath) {
  return [
    `巡检：跑 powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}" -NoModel，`,
    `然后读 ${logPath} 最后一行，`,
    '用一句话报告余额、listener(pid)、四个端口；有异常才展开说。',
  ].join('')
}

/**
 * 装定时器。到点前先置 running 标记，避免上一轮没跑完就叠上下一轮。
 * @param ctx - Web 进程的根上下文。
 * @param config - 组合条目配置；设置服务挂上后会被它的解析值替换。
 */
export function apply(ctx, config) {
  // source 先指向组合条目；installSection 附着后换成 settings 的解析值快照。
  let source = () => config

  /**
   * 追加一行计时器日志。Web 进程内的 logger 不上屏，出问题没法查。
   * @param text - 要记录的内容。
   */
  const trace = (text) => {
    const { tracePath } = resolvePaths(source())
    if (tracePath === '') return
    try {
      appendFileSync(tracePath, `${new Date().toISOString()} ${text}\n`)
    } catch {
      // 写不进去不能影响巡检本身。
    }
  }

  let running = false

  /**
   * 建一条巡检会话并投递巡检指令。
   */
  const runOnce = async () => {
    const p = resolvePaths(source())
    if (p.workspacePath === '') throw new Error('未配置 workspacePath')
    const workspace = await ctx.workspaceRegistry.resolveByPath(p.workspacePath)
    trace(`workspace=${workspace === undefined ? 'undefined' : workspace.id}`)
    if (workspace === undefined) throw new Error(`没找到工作区 ${p.workspacePath}`)

    const created = await ctx.sessionController.create({ workspaceId: workspace.id })
    trace(`created=${created.sessionId}`)

    // 第二个参数是 AbortSignal，走 RPC 时由框架注入；直接调服务必须自己给一个，
    // 否则 session-controller 里那句 `signal.throwIfAborted()` 直接炸 TypeError。
    await ctx.sessionController.prompt({
      requestId: `req-${randomUUID()}`,
      sessionId: created.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: buildPrompt(p.scriptPath, p.logPath) }],
    }, new AbortController().signal)
    trace('prompted')
  }

  const tick = async () => {
    if (running) {
      trace('skip: previous round still running')
      return
    }
    running = true
    try {
      trace('tick start')
      await runOnce()
      trace('tick done')
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      trace(`tick failed: ${detail}`)
      ctx.logger.warn(`wake-timer: 巡检发起失败：${detail}`)
    } finally {
      running = false
    }
  }

  // 递归 setTimeout 而不是 setInterval：设置页改了 intervalMs，下一轮就按新值走，
  // 不用重启。每次预约前先清掉旧的，onChange 连着来也只留一个计时器。
  let timer = null
  const scheduleNext = (delayMs) => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      void tick().finally(() => {
        scheduleNext(resolvePaths(source()).intervalMs)
      })
    }, delayMs)
  }

  ctx.effect(() => {
    trace('plugin loaded')
    const p = resolvePaths(source())
    trace(`scheduled: first in ${FIRST_DELAY_MS / 1000}s, then every ${p.intervalMs}ms`)
    scheduleNext(FIRST_DELAY_MS)
    return () => {
      trace('disposed')
      if (timer !== null) clearTimeout(timer)
      timer = null
    }
  }, 'wake-timer.schedule()')

  // 手动触发口子：每 2 秒看一眼有没有 trigger-now 文件。有就先删再跑，删不掉也照跑。
  // 它和定时那枪共用同一个 tick()，所以「上一轮没跑完就叠上来」那个守卫照样有效。
  ctx.effect(() => {
    const watch = setInterval(() => {
      const { triggerPath } = resolvePaths(source())
      if (triggerPath === '' || !existsSync(triggerPath)) return
      try {
        unlinkSync(triggerPath)
      } catch {
        // 删不掉也要跑，大不了下一轮再触发一次（tick 自己有 running 守卫）。
      }
      trace('manual trigger')
      void tick()
    }, TRIGGER_POLL_MS)
    return () => clearInterval(watch)
  }, 'wake-timer.trigger()')

  // 设置服务在场时注册 `wake-timer` 命名空间：设置页出现一张卡片，改的值写
  // settings.yaml 的用户层并覆盖组合条目；改间隔不用重启，下一轮按新值走。
  // 服务不在场就退回组合条目，行为与没有这段完全一致。
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.settings.installSection(ctx, SETTINGS_NAMESPACE, Config, config, {
      setSource: (current) => {
        source = current
      },
      onChange: () => {
        const p = resolvePaths(source())
        trace(`settings changed: workspacePath=${p.workspacePath} intervalMs=${p.intervalMs}`)
        scheduleNext(p.intervalMs)
      },
    })
  })
}
