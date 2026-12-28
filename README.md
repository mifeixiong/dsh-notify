# dsh-notify

DSH（DeepSeek Harness）系统通知插件：当 agent **完成任务**、**出错**、**阻塞等待你的回答**、**等待审批**，或 agent 主动调用通知工具时，向操作系统发送桌面通知。

> 本仓库是 [haytham818/dsh-notify](https://github.com/haytham818/dsh-notify) 的 fork，已适配 **DSH 0.4.0-rc.1**。改动说明见 [FORK.md](FORK.md)。

## 功能

- 通知标题统一为 `DeepSeek Harness · …`，Windows 通知头显示 **DeepSeek Harness**。
- 完成/出错通知显示**会话标题**与摘要，不再显示 session id。
- 通知带「查看」「忽略」按钮：点正文唤起/聚焦 DSH；点「查看」跳转到对应会话；点「忽略」关闭通知。
- 提问/审批通知与 DSH 界面联动：正文包含会话标题、问题选项/工具名；在界面回答或审批后自动移除对应通知。
- Agent 可通过内置工具 `notify_user` 发送自定义通知，并自定义最多 5 个按钮（查看会话 / 忽略 / 打开 URL）。
- 通知正文过长时调用**辅助模型**压缩为单行摘要；不可用、超时或失败时自动回退到截断。

## 触发场景

| 场景 | 通知标题 | 说明 |
| --- | --- | --- |
| 任务完成 | `DeepSeek Harness · 任务完成` | agent 结束一轮运行回到 idle（`turn/end` reason 为 `completed` / `max-tokens`），正文为「会话标题」+ 最近一条人类用户消息摘要 |
| 任务出错 | `DeepSeek Harness · 任务出错` | 一轮运行以 `error` 结束，正文为「会话标题」+ 错误信息 |
| 阻塞提问 | `DeepSeek Harness · 需要你回答` | `ask_user_question` 进入等待回答，正文为「会话标题」+ 问题与选项 |
| 等待审批 | `DeepSeek Harness · 等待审批` | 工具派发被审批环节挂起，正文为「会话标题」+ 工具名与审批原因 |
| Agent 自定义 | 由 agent 指定 | agent 调用 `notify_user` 工具发送 |

默认只通知**根 agent**（子 agent 不通知，避免扇出刷屏），用户主动取消（aborted）不通知。

## 按钮、点击与界面联动（Windows）

- **点击通知正文**：通过 DSH Desktop 自带的 `dsh://open` 协议唤起或聚焦 DSH 窗口。
- **查看**：触发 `dsh-notify://view?...` 自定义协议 → `wscript.exe` 静默运行 `scripts/dsh-notify-action.vbs`（不启动 PowerShell、无控制台窗口）→ VBS 先唤起 `dsh://open`，再用 MSXML 直接 POST 到宿主 `/dsh-notify/activate` → 已打开的 DSH 页面通过长轮询 `/dsh-notify/pending?wait=15000` 立即收到目标并调用 `uiWorkspace.openSession(sessionId)`。
- **忽略**：使用 Windows 系统级 dismiss 动作，仅关闭通知，不改变会话状态。
- **提问/审批联动**：插件监听 `agent/paused` / `agent/resumed`；在 DSH 界面回答或审批后，对应通知会按 tag/group 从通知中心移除。通知本身不代替用户回答或审批。
- 首次使用会在当前用户注册：
  - `HKCU\Software\Classes\dsh-notify`（自定义协议，指向本插件的 helper 脚本）
  - `HKCU\Software\Classes\AppUserModelId\Dsh.Notify`（显示名 `DeepSeek Harness`、DSH 官方图标 `assets/dsh.png`）
- 若 DSH 重启，旧通知里的令牌会失效：点击「查看」仍会唤起 DSH，但不会再定位旧会话（避免错误跳转）。
- Linux/macOS 保留基础通知（node-notifier / notify-send / osascript），不提供上述 Windows 按钮与协议跳转。

## 安装（DSH 0.4+）

要求：DSH Desktop 或 Web `0.4.0-rc.1` 及以上；Windows 10/11 才能使用通知按钮与会话跳转。通过 GitHub 安装时依赖会自动安装，无需手动 `npm install`。

**方式一：在 DSH 插件页安装（推荐）**

1. 打开 DSH → **插件（Plugins）** → **添加插件**。
2. 输入仓库地址 `https://github.com/mifeixiong/dsh-notify`（或 `github:mifeixiong/dsh-notify`）。
3. 安装后在插件页启用 `dsh-notify`。
4. 重启 DSH Desktop 一次（加载 Client 半侧与协议注册），并刷新已打开的页面。

**方式二：命令行安装**

```powershell
dsh plugin --profile desktop add github:mifeixiong/dsh-notify
```

Web profile 把 `desktop` 换成 `web`。

**更新**：重新执行安装命令，或在插件页更新；完成后重启 DSH Desktop。  
**卸载**：在插件页移除 `dsh-notify`，或执行 `dsh plugin --profile desktop remove dsh-notify`。

> 使用 tarball 时，把 `<tgz 文件>` 换成实际路径：`dsh plugin --profile desktop add file:<tgz 文件>`。

### 本地开发 / 从源码安装

仅在修改插件源码时需要：

```powershell
git clone https://github.com/mifeixiong/dsh-notify.git
cd dsh-notify
npm install
dsh plugin --profile desktop add link:<仓库绝对路径>
```

`npm install` 只用于本地 `link:` 安装；GitHub 或 tarball 安装由 pnpm 自动处理依赖。

## 配置

在 profile 的 `cordis.patch.yml` 中按行 id 覆盖配置（未写的字段用默认值）：

```yaml
- id: dsh-notify
  config:
    appName: DeepSeek Harness
    notifyOnComplete: true
    notifyOnError: true
    notifyOnQuestion: true
    notifyOnApproval: true
    rootsOnly: true
    completeUrgency: normal
    blockingUrgency: critical
    errorUrgency: critical
    bodyLimit: 100
    appId: Dsh.Notify
    viewLabel: 查看
    dismissLabel: 忽略
    summarizeLongText: true
    summarizeThreshold: 180
    summarizeTimeoutMs: 8000
    summarizeMaxTokens: 160
    enableAgentTool: true
    agentToolName: notify_user
    actionProtocol: dsh-notify
    enabled: true
```

- `bodyLimit`：通知正文目标长度（字符）。
- `summarizeLongText`：正文超过 `summarizeThreshold` 时是否调用辅助模型压缩。
- `summarizeTimeoutMs` / `summarizeMaxTokens`：摘要请求的超时与输出上限。
- `enableAgentTool` / `agentToolName`：是否注册以及如何命名 agent 自定义通知工具。
- `actionProtocol`：Windows 自定义协议名（默认 `dsh-notify`）。

## Agent 自定义通知

插件注册模型工具 `notify_user`（可在配置中改名或关闭）。参数：

```json
{
  "title": "构建完成",
  "body": "所有测试通过，可以合并了。",
  "urgency": "normal",
  "actions": [
    { "label": "查看", "action": "view" },
    { "label": "忽略", "action": "dismiss" },
    { "label": "文档", "action": "open_url", "url": "https://example.com" }
  ]
}
```

- `title` / `body` 必填；`urgency` 可选（`low` | `normal` | `critical`，Linux/macOS 使用）。
- `actions` 可选，最多 5 个；不传则默认「查看」「忽略」。
  - `view`：打开当前会话（agent 调用时的会话）。
  - `dismiss`：关闭通知。
  - `open_url`：打开 `http`/`https` URL（需提供 `url`）。
- 长正文同样会走辅助模型摘要/截断回退。

## 长文本摘要

- 摘要任务使用辅助模型，任务名为 `notify-summary`，对应配置行 `auxiliary-model-notify-summary`（已在 bundle patch 中插入）。可在 **插件** 页面或 profile patch 中为它单独选择模型/推理强度。
- 默认使用共享辅助模型（跟随「设置 → 模型」）；未配置时回退到当前会话的主模型。
- 任何失败（辅助模型不可用、超时、空输出、非正常结束）都会回退到原有截断逻辑，不会阻塞通知或提问/审批界面。
- 摘要请求最多读取 4000 字符原文；输出再按 `bodyLimit` 截断。

## 测试

- 在会话里输入 `/dsh-notify-test`，会立即发送一条「测试通知」。
- 随便给 agent 一个任务，运行结束后应出现「任务完成」通知（含会话标题）。
- 在 agent 对话中让它调用 `notify_user` 发送带自定义按钮的通知。
- 仓库单元测试：`npm test`（覆盖 Host 事件/标题/按钮/路由/摘要回退/工具定义与 Client 轮询）。

## 原理

- **会话状态**：监听 `session/event`，增量记录每个 Session 最近一次 `turn/end` 的 reason、最近一条 `source.kind === "user"` 的 `user/message` 文本，以及 `session/title` 标题。
- **任务完成/出错**：监听 `agent/status`（`running` → `idle`）；阻塞提问/审批时 phase 保持 `running`，真正结束才回到 `idle`。
- **阻塞提问/审批**：监听 `user-questions/request` 与 `approval/request` 瀑布，使用 `{ prepend: true, global: true }` 先于 Web UI 应答转发器执行；立即 `next()` 不阻塞界面，再异步准备并发送通知。
- **根 agent 过滤**：读取 `agent.session.header`：`origin === "subagent"` 或 `delegationDepth > 0` 视为子 agent。
- **通知发送**：Windows 使用 PowerShell 5.1 + WinRT Toast；Linux/macOS 优先 node-notifier，缺失或失败时回退系统命令。
- **会话定位**：Host 注册 `/dsh-notify/activate`（匿名 + loopback + 随机 token）与 `/dsh-notify/pending`（需认证，支持 `?wait=15000` 长轮询）；Client 插件长轮询 pending，收到命令后立即调用 `uiWorkspace.openSession`。
- **辅助模型**：通过 `AuxiliaryModel.bindSlot` + `ctx.llm.prepareCall` 流式获取摘要；模块动态导入失败时静默回退截断。

## 排查

- 通知没出现：确认系统通知/勿扰设置允许；宿主日志中 `[dsh-notify]` 前缀会打印每次通知内容与失败原因。
- 点通知按钮弹出“找不到应用”：说明 `dsh-notify` 协议未注册（通常是插件尚未重启加载）。重启 DSH Desktop 后插件会重新注册；也可手动检查 `HKCU\Software\Classes\dsh-notify\shell\open\command`。
- 点「查看」只唤起 DSH 但没跳到会话：确认 Client 插件已加载（重启并刷新页面）、目标会话仍存在、且通知不是重启前发送的旧通知。
- 通知头不是 DeepSeek Harness：检查 `HKCU\Software\Classes\AppUserModelId\Dsh.Notify` 的 `DisplayName`；插件启动时会更新。
- 摘要没有生效：检查 `summarizeLongText` 与辅助模型配置；日志出现「长文本摘要失败，回退到截断」即已走回退。
- Linux 通知：确认 `notify-send` 在 PATH，且宿主进程继承桌面会话环境。

## 兼容性

- DSH：`^0.4.0-rc.1`（在 `0.4.0-rc.1` 上开发与实测）。
- Node：`>=22.19.0`（随 DSH Desktop 提供）。
- 按钮/协议跳转为 Windows 10/11 特性；其它平台为基础通知。

## 许可

MIT，见 [LICENSE](LICENSE)。
