# 本地 fork 说明（dsh-notify 0.2.0）

上游：[haytham818/dsh-notify](https://github.com/haytham818/dsh-notify)（0.1.0，最后提交 `d8b29a1`）。
本仓库 fork：[mifeixiong/dsh-notify](https://github.com/mifeixiong/dsh-notify)。

本 fork 的目标是让插件在 **DSH 0.4.0-rc.1** 上重新可用，保留上游的触发场景、配置项命名与通知文案，只修改不兼容的 API 与安装方式。

## 为什么不兼容 0.4.0-rc.1

| 上游用法 | 0.4.0-rc.1 现状 | 本 fork 的改法 |
| --- | --- | --- |
| `agents.roots()` 判断根 agent | `AgentRegistry` 已无 `roots()` 方法 | 读取 `agent.session.header.origin`（`subagent` 视为子 agent）与 `delegationDepth`（>0 视为子 agent） |
| `agent.session.events` 同步扫描最近 `turn/end` / `user/message` | Session 已无同步 `events` 数组（仅 `snapshotEvents()` 等，且新代码不应使用） | 监听 `session/event`，用 `WeakMap` 增量记录每个 Session 的最近 `turn/end` reason 与人类用户消息 |
| 普通 Cordis 插件 + `dsh plugin add` + 手写 `cordis.patch.yml` 插入行 | 插件以 bundle 安装，需 `dsh.bundle.patch` | 增加 `cordis.patch.yml`、`exports`、`engines.dsh`、`locale/`、`icon.svg`，由 `plugin_manager` / `dsh plugin add` 安装 |
| `user/message.data.content` 可能是字符串 | 0.4 中 `content` 固定为 ContentBlock 数组 | `contentText()` 拼接 `type: 'text'` 块，同时兼容字符串 |
| 只监听 `tools/execute` / `approval/request` | 事件仍存在，但 `approval/request` 的 Web UI 转发器先注册、应答时不调 `next()`，后注册的监听器会被短路 | 提问改听 `user-questions/request`（真正进入等待时触发）；提问与审批都用 `{ prepend: true, global: true }` 先于转发器执行并 `return next()`；审批增加 `displayReason` 本地化回退 |
| Windows 回退路径不支持通知；node-notifier 的 snoretoast 在当前 Windows 11 崩溃 | 0.4 无变化，但上游回退在 Windows 只记日志 | Windows 直接使用 PowerShell 5.1 WinRT Toast（标题/正文经环境变量传递，避免转义问题）；node-notifier 仅用于 Linux/macOS |

## 仍保留的行为

- 默认只通知根 agent（`rootsOnly: true`）；用户取消（aborted）、blocked、interrupted、forked 不通知。
- `completed` / `max-tokens` 触发完成通知，`error` 触发错误通知。
- `ask_user_question` 派发触发提问通知；`approval/request` 触发审批通知；两者都以 `return next()` 保持原有分发链。
- 配置项与上游一致（`appName`、`notifyOn*`、`rootsOnly`、`*Urgency`、`bodyLimit`、`enabled`），新增 Windows 可选的 `appId`（默认 `Dsh.Notify`）。
- Linux/macOS 优先 node-notifier，缺失或失败时回退到系统命令；Windows 使用 PowerShell Toast。

## 验证

- 单元测试：`npm test`（Node 内置 test runner，8 项通过，覆盖状态跟踪、根 agent 过滤、提问/审批透传与 prepend 选项、命令注册）。
- 实机（Windows 11，DSH Desktop 0.4.0-rc.1）：`plugin_manager install_bundle` 安装成功并报告 `applied`，插件行 `include:dsh-notify` 为 `enabled: true` / `fiberPhase: active`；通过测试触发五类通知后，`ToastNotificationManager.History.GetHistory('Dsh.Notify')` 能读回「任务完成 / 任务出错 / 需要你回答 / 等待审批 / 测试通知」的标题与正文。
- Cordis 顺序验证：用安装目录中的真实 `@deepseek-ai/cordis@4.3.0` 先注册一个「应答时不调用 next()」的转发器，再加载本插件；`waterfall('approval/request')` 与 `waterfall('user-questions/request')` 均返回转发器结果，同时本插件仍发出了通知，证明 `prepend: true` 生效且 `return next()` 不破坏应答链。
- 注意：最终版监听器改动后，Desktop 的 HMR 返回 `restart-required (module-comparison)`，需要重启 DSH Desktop 才会加载最终代码；重启前的首次安装版本已验证挂载与 Toast 送达。
