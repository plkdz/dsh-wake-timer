# dsh-wake-timer

DeepSeek Harness 插件：**Web 进程里的定时巡检器**。

每 N 分钟（默认 30）在工作区里开一条新会话，投一句「跑巡检脚本、读日志末行、报一句」。
空闲的 harness 不会安静太久，而且每次醒来都留下一条**看得见**的对话，不是只往日志里写一行。

## 为什么不用官方 `@deepseek-ai/dsh-schedule`

官方 schedule 是 **agent-scoped** 的，源码里写得很清楚：

```js
/** Disposable live timer projection for one exact root agent. */
'Delivery is session-local: the reminder runs on time only while this session '
'is live and otherwise becomes overdue until the session is resumed.'
```

它是往**当前这条会话**里投提醒，会话活着才响。而这里要的是「**什么会话都没开着，
Web 进程也得每半小时自己醒一次、开一条新会话**」——这是进程级的活，官方那套覆盖不到。

## 安装

```bash
dsh plugin --profile web add 'github:plkdz/dsh-wake-timer#<完整提交 SHA>'
```

包声明了 `dsh.bundle`，`dsh plugin` 会把它追加进 profile 的 `dsh.profile.bundles`，
Web 下次启动时自动加载包内 patch，不用手改 profile 的 `cordis.patch.yml` 启用项。

**切换需要重启 Web。** 正在跑的进程只热重读用户 patch 层，换成组合包要重新组装。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖（按 `id` 覆盖，不用写 `name`）：

```yaml
- id: wake-timer
  config:
    workspacePath: 'D:\my thing\deepseek_workspace\wake\runs'
    # scriptPath: 'D:\my thing\deepseek_workspace\wake\wake.ps1'
    # logPath:    'D:\my thing\deepseek_workspace\wake\wake.log'
    # intervalMs: 1800000
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `workspacePath` | 空（不配就不启动） | 巡检会话的落点，会成为侧边栏里的一个工作区 |
| `scriptPath` | `<workspacePath>/../wake.ps1` | 巡检脚本 |
| `logPath` | `<workspacePath>/../wake.log` | 巡检日志 |
| `intervalMs` | `1800000`（30 分钟） | 固定间隔；启动后 60 秒先跑一轮 |

`scriptPath` / `logPath` 留空时取 `workspacePath` 的上一级目录，适合
`<workspace>/wake/runs` 这种布局。

### 在设置页里改（不重启）

组合条目是 base；设置服务在场时，插件用 `ctx.settings.installSection` 注册一个
`wake-timer` 命名空间，于是 **设置 → 插件 → 插件配置** 里会多出一张卡片，字段就是上面这四项。

- 页面上改的值写进 `$DSH_HOME/settings.yaml` 的 `wake-timer:` 段，覆盖 patch 里的 base
- 改过的字段带「已覆盖」徽标，点「恢复默认」回到 patch 那层
- `intervalMs` 当场生效：定时器是递归 `setTimeout`，下一轮就按新间隔走
- 设置服务不在场（没挂 `dsh-settings-file`）时只读组合条目，行为与没有这段一致

## 运行时会写哪些文件

都在 `workspacePath` 的上一级目录：

- `web-timer.log` —— 插件自己的动作（`plugin loaded` / `tick start` / `created=` / `tick done` / `tick failed`）。**UTC 时间**
- `trigger-now` —— 手动触发口子：文件一出现就跑一轮，跑完删掉

手动立刻跑一轮：

```bash
touch '<base>/trigger-now'      # Windows: New-Item -ItemType File '<base>\trigger-now'
```

## 验收

```bash
dsh --profile web --dump-config        # 应该只有一条 wake-timer，name 为 dsh-wake-timer
```

重启 Web 后：

- 侧边栏出现一个新工作区，里面每分钟多一条会话
- `web-timer.log` 里出现 `plugin loaded` → `scheduled: ...` → `tick done`
- 如果请求官方清单，`dsh_plugin_packages` 里能看到 `dsh-wake-timer` 与版本号

## 踩过的坑

1. **包目录的 `package.json` 必须带非空 `name` + `version`**。`plugin-package-inventory-deepseek`
   从模块目录向上找最近的 `package.json` 读身份，读到没有 `version` 的直接抛错，
   表现成 `REQUEST_EXTENSION`，整个请求失败。
2. **不要用 `ctx.agents.create` 建巡检会话**。缺 `installModelSelection`，turn 起不来，
   而且不报错（异常被 `agent-loop` 的 `kick()` 吞在 driver 边界）。
3. **`sessionController.prompt` 的第二个参数是 `AbortSignal`**。走 RPC 时框架给，
   直接调服务得自己传 `new AbortController().signal`。
4. **`id` 不能重复**。手工 `insert` 和包内 `insert` 用同一个 `id` 会报
   `duplicate loader entry id`；从旧的手工挂载迁过来时，先删旧的整段。
5. **热加载换文件名才能绕过 ESM 缓存**：同文件改了内容再加载拿到的还是旧模块。

## 许可

MIT
