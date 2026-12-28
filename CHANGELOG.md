# Changelog

## 0.2.0 — 适配 DSH 0.4.0-rc.1

### 破坏性/兼容性变化

- 改为 DSH bundle 形式：`package.json` 增加 `dsh.bundle.patch`、`exports`、`engines.dsh: ^0.4.0-rc.1`，新增 `cordis.patch.yml`、`locale/`、`icon.svg`。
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
