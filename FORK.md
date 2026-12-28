# 本地 fork 说明（dsh-notify 0.3.1）

上游：[haytham818/dsh-notify](https://github.com/haytham818/dsh-notify)（0.1.0，最后提交 `d8b29a1`）。
本仓库 fork：[mifeixiong/dsh-notify](https://github.com/mifeixiong/dsh-notify)。

本 fork 让插件在 **DSH 0.4.0-rc.1** 上可用，并在此基础上增强了通知交互。

## 0.3.0 交互增强

| 需求 | 实现 |
| --- | --- |
| 完成通知显示会话标题，不再显示 session id | 监听 `session/title` 增量记录标题，回退 `ctx.sessionTitle.get(session)`；正文为「标题」+ 用户消息摘要，空标题时也不会回退到 id |
| 通知带「忽略」「查看」按钮 | Windows Toast `<actions>`：查看为 `dsh-notify://view?...` 协议动作；忽略为 `activationType="system" arguments="dismiss"` |
| 点击通知跳回 DSH | 正文点击使用 DSH 自带 `dsh://open` 聚焦/唤起窗口；「查看」进一步定位到会话 |
| 通知头从 dsh 改为 deepseek harness | 默认 `appName` 与 AUMID `DisplayName` 改为 `DeepSeek Harness`；启动时更新 `HKCU\Software\Classes\AppUserModelId\Dsh.Notify`，图标使用 DSH 官方图标 `assets/dsh.png`（复制自安装目录 `resources/icon.png`） |
| Agent 自定义通知与按钮 | 注册模型工具 `notify_user`（`title`/`body`/`urgency`/`actions`），按钮支持 `view`、`dismiss`、`open_url`，最多 5 个 |
| 选项类/审批类与界面联动 | 问题正文包含选项、审批正文包含工具名；`agent/paused`/`agent/resumed` 配对 tag，在界面回答/审批后移除通知；「查看」打开对应会话 |
| 长文本调用辅助模型简化并回退 | `AuxiliaryModel.bindSlot`（任务 `notify-summary`，配置行 `auxiliary-model-notify-summary`）+ `ctx.llm.prepareCall`；超时/不可用/空输出/异常时回退截断 |

### 新增文件

- `client.js`：Client 半侧，长轮询 `/dsh-notify/pending?wait=15000` 并调用 `uiWorkspace.openSession(sessionId)`。
- `scripts/dsh-notify-action.vbs`（主路径）+ `scripts/dsh-notify-action.ps1`（兜底）：`wscript.exe` 直接运行 VBS，无 PowerShell 启动、无控制台窗口；VBS 先 `ShellExecute dsh://open`，再用 MSXML `ServerXMLHTTP` 直接 POST 到 `/dsh-notify/activate`（约 50ms）。
- `assets/dsh.png`：通知头与插件图标（DSH 官方图标，来自 `D:\Program Files\dsh\resources\icon.png`）。
- `test/client.test.mjs`：Client 轮询/清理/容错测试。

## 为什么不兼容 0.4.0-rc.1（0.2.0 的适配）

| 上游用法 | 0.4.0-rc.1 现状 | 本 fork 的改法 |
| --- | --- | --- |
| `agents.roots()` 判断根 agent | `AgentRegistry` 已无 `roots()` 方法 | 读取 `agent.session.header.origin`（`subagent` 视为子 agent）与 `delegationDepth`（>0 视为子 agent） |
| `agent.session.events` 同步扫描最近 `turn/end` / `user/message` | Session 已无同步 `events` 数组 | 监听 `session/event`，用 `WeakMap` 增量记录每个 Session 的最近 `turn/end` reason、人类用户消息与标题 |
| 普通 Cordis 插件 + 手写插入行 | 插件以 bundle 安装，需 `dsh.bundle.patch` | 增加 `cordis.patch.yml`、`exports`、`engines.dsh`、`locale/`、`icon`、`dsh.client` |
| `user/message.data.content` 可能是字符串 | 0.4 中 `content` 固定为 ContentBlock 数组 | `contentText()` 拼接 `type: 'text'` 块，同时兼容字符串 |
| 只监听 `tools/execute` / `approval/request` | 事件仍存在，但 Web UI 应答转发器先注册、应答时不调 `next()`，后注册监听器会被短路 | 提问改听 `user-questions/request`；提问与审批都用 `{ prepend: true, global: true }` 先于转发器执行，立即 `next()` 后再异步发通知 |
| Windows 回退路径不支持通知；node-notifier 的 snoretoast 在当前 Windows 11 崩溃 | 上游回退在 Windows 只记日志 | Windows 使用 PowerShell 5.1 WinRT Toast；node-notifier 仅用于 Linux/macOS |

## 验证

- 单元测试：`npm test`，27 项通过：覆盖标题跟踪、根 agent 过滤、暂停 tag、Toast XML/按钮、协议 URI、`prepareBody` 摘要与回退、`notify_user` 工具定义、宿主激活/pending 路由与长轮询唤醒、Client 长轮询/清理/容错。
- 点击「查看」延迟：VBS 直连 POST 实测约 52ms（旧 PowerShell helper 约 425ms）；协议经 `cmd`/ShellExecute 唤起后由长轮询立即唤醒，不再等待最多 800ms 的轮询间隔。
- Windows Toast 实机：`History.GetHistory('Dsh.Notify')` 能读回带 `<actions>` 的通知；正文 `launch="dsh://open"`，查看按钮为 `dsh-notify://view?...`，忽略为 `activationType="system" arguments="dismiss"`；自定义按钮与中文/转义正常。
- tag/group 移除：发送 tag=`ptest`/group=`dsh-notify` 的通知后历史可见，调用 `History.Remove` 后消失。
- 协议链路：`dsh-notify://` → helper → 本地 mock 服务器，收到 `POST /dsh-notify/activate {"token":"tok","sessionId":"proto-test","action":"view"}`；非 loopback origin 被拒绝（由 helper 测试覆盖）。
- AUMID：`DisplayName` 已更新为 `DeepSeek Harness`，`IconUri` 指向插件内的 `assets/dsh.png`（本机实测路径为仓库目录下该文件）。
- Cordis 顺序验证：用真实 `@deepseek-ai/cordis@4.3.0` 先注册「应答时不调用 next()」的转发器，再加载插件；提问/审批 waterfall 均返回转发器结果，同时插件仍发出通知。
- 注意：Desktop 的 HMR 在模块比较上返回 `restart-required (module-comparison)`；最终版（含 Client 半侧、协议注册、按钮）需要重启 DSH Desktop 后加载。重启前的安装版本已验证挂载与基础 Toast 送达。
