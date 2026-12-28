# Changelog

## 0.3.1 — 点击「查看」提速

- VBS 协议 helper 改为直接使用 MSXML `ServerXMLHTTP` POST 到宿主，并用 `Shell.Application.ShellExecute` 先唤起 `dsh://open`；不再启动 PowerShell，POST 延迟从约 425ms 降到约 50ms。
- Client 改为长轮询 `/dsh-notify/pending?wait=15000`（宿主激活路由会立即唤醒等待中的请求），消除原先最多 800ms 的轮询等待。
- 通知头与插件图标改用 DSH 官方图标 `assets/dsh.png`（来自安装目录 `resources/icon.png`）。

## 0.3.0 — 交互增强

### 新增

- 完成/出错/提问/审批通知显示**会话标题**（跟踪 `session/title`，回退 `sessionTitle` 服务），不再显示 session id。
- Windows 通知按钮：默认「查看」「忽略」；点击正文通过 `dsh://open` 唤起/聚焦 DSH；「查看」通过 `dsh-notify://` 协议 + helper + 宿主路由 + Client 插件 `uiWorkspace.openSession` 定位到会话；「忽略」为系统 dismiss。
- 通知头（AUMID DisplayName）与默认 `appName` 改为 `DeepSeek Harness`，并使用 DSH 官方图标 `assets/dsh.png`。
- Agent 自定义通知工具 `notify_user`：可自定义标题、正文、urgency 与最多 5 个按钮（`view` / `dismiss` / `open_url`）。
- 提问/审批与界面联动：正文包含会话标题、问题选项与工具名；监听 `agent/paused` / `agent/resumed`，在界面回答/审批后按 tag/group 移除对应通知。
- 长文本摘要：通过 `AuxiliaryModel.bindSlot`（任务 `notify-summary`，配置行 `auxiliary-model-notify-summary`）+ `ctx.llm.prepareCall` 调用辅助模型；超时、不可用、空输出或异常时回退截断。
- 新增 Client 半侧 `client.js`，轮询宿主 `/dsh-notify/pending` 并调用 `uiWorkspace.openSession`。
- 新增 `scripts/dsh-notify-action.vbs` + `scripts/dsh-notify-action.ps1`（`wscript.exe` 静默启动 PowerShell 协议 helper，避免点击「查看」时闪出 pwsh 窗口）与 DSH 图标 `assets/dsh.png`。
- 新增 `test/client.test.mjs`，扩展 Host 单元测试。

### 调整

- 提问/审批监听器在调用 `next()` 之后异步准备通知，不阻塞提问/审批界面。
- `questionTextRaw` 保留完整问题与选项；摘要阈值默认 180 字符，正文目标长度默认 100。
- Windows Toast 发送脚本改为接收 Base64 XML，支持 `<actions>`、tag/group 与移除。

## 0.2.0 — 适配 DSH 0.4.0-rc.1

### 破坏性/兼容性变化

- 改为 DSH bundle 形式：`package.json` 增加 `dsh.bundle.patch`、`exports`、`engines.dsh: ^0.4.0-rc.1`，新增 `cordis.patch.yml`、`locale/`、图标。
- 移除对 `agents.roots()` 的调用：根 agent 判断改为读取 `agent.session.header.origin` / `delegationDepth`。
- 移除对同步 `agent.session.events` 的读取：改为监听 `session/event` 增量维护最近一次 `turn/end` 的 reason 与最近一条人类用户消息。
- 摘要只取 `source.kind === 'user'` 的 `user/message`，忽略 `agent.inject` 等合成消息。
- Windows 通知：改用系统自带 PowerShell 5.1 的 WinRT Toast（无需额外依赖），并注册 `Dsh.Notify` 的显示名称；实测 node-notifier 10 的 snoretoast 在当前 Windows 11 上会崩溃且回调不报错，因此 Windows 不再优先走 node-notifier。
- 审批原因优先取 `reason`，其次取本地化的 `displayReason.zh` / `displayReason.en`。
- 提问通知改听 `user-questions/request`（原生与 PTC 的 `ask_user_question` 都会触发）；提问与审批监听器使用 `{ prepend: true, global: true }`，避免被先注册的 Web UI 应答转发器短路，并始终 `return next()` 保持分发链。

### 其它

- 新增 `/dsh-notify-test` 的可选命令注册（通过 `ctx.inject(['commands'])`，没有 commands 服务的 profile 仍可挂载通知）。
- 新增 `test/notify.test.mjs` 单元测试与 `npm test` 脚本。
- 更新 README（中文/英文）与安装说明。

## 0.1.0 — 上游版本

- 初始版本：任务完成、任务出错、阻塞提问、等待审批四类系统通知。