# dsh-notify

A DeepSeek Harness (DSH) system notification plugin: sends desktop notifications when an agent **finishes a task**, **errors**, **blocks on a question**, **waits for approval**, or sends a custom notification through its tool.

> This repository is a fork of [haytham818/dsh-notify](https://github.com/haytham818/dsh-notify), adapted to **DSH 0.4.0-rc.1**. See [FORK.md](FORK.md).

## Features

- Notification titles use `DeepSeek Harness · …`; the Windows notification header shows **DeepSeek Harness**.
- Completion/error notifications show the **session title** and a summary, never the session id.
- Notifications include **View** and **Dismiss** buttons: clicking the body focuses DSH; **View** opens the matching session; **Dismiss** closes the notification.
- Question/approval notifications link to the DSH UI: the body includes the session title, question options or tool name; the notification is removed when the question/approval is answered in the UI.
- Agents can send custom notifications with the built-in `notify_user` tool, including up to 5 custom buttons (view session / dismiss / open URL).
- Long bodies are summarized by an **auxiliary model**; if unavailable, timed out or failing, the plugin falls back to truncation.

## Triggers

| Scenario | Notification title | Details |
| --- | --- | --- |
| Task complete | `DeepSeek Harness · 任务完成` | The agent returns to idle after a turn whose `turn/end` reason is `completed` / `max-tokens`; the body is the session title + latest human user message summary |
| Task error | `DeepSeek Harness · 任务出错` | A turn ends with reason `error`; the body is the session title + error message |
| Blocking question | `DeepSeek Harness · 需要你回答` | `ask_user_question` starts waiting; the body is the session title + question and options |
| Waiting for approval | `DeepSeek Harness · 等待审批` | A tool dispatch is suspended for approval; the body is the session title + tool name and reason |
| Agent custom | Agent-provided | Sent by the agent through the `notify_user` tool |

By default only **root agents** notify (subagents stay silent to avoid fan-out spam), and user-aborted turns do not notify.

## Buttons, clicks and UI linkage (Windows)

- **Clicking the notification body** opens or focuses DSH through its built-in `dsh://open` protocol.
- **View** triggers the `dsh-notify://view?...` protocol → `wscript.exe` silently runs `scripts/dsh-notify-action.vbs` (no PowerShell startup, no console window) → the VBS focuses `dsh://open` and POSTs to host `/dsh-notify/activate` via MSXML → the open DSH page long-polls `/dsh-notify/pending?wait=15000` and calls `uiWorkspace.openSession(sessionId)` immediately.
- **Dismiss** uses the Windows system dismiss action; it only closes the notification and does not change session state.
- **Question/approval linkage**: the plugin listens to `agent/paused` / `agent/resumed`; when you answer or approve in DSH, the matching notification is removed from the notification center by tag/group. The notification never answers or approves on your behalf.
- On first use the plugin registers for the current user:
  - `HKCU\Software\Classes\dsh-notify` (custom protocol pointing to the bundled helper script)
  - `HKCU\Software\Classes\AppUserModelId\Dsh.Notify` (display name `DeepSeek Harness`, the official DSH icon `assets/dsh.png`)
- After a DSH restart, old notifications carry an expired token: clicking **View** still focuses DSH but will not navigate to a stale session.
- Linux/macOS keep basic notifications (node-notifier / notify-send / osascript) without the Windows buttons/protocol navigation.

## Install (DSH 0.4+)

Requirements: DSH Desktop or Web `0.4.0-rc.1` or newer; Windows 10/11 for notification buttons and session navigation. Installing from GitHub installs dependencies automatically; no manual `npm install` is needed.

**Option 1: install from the DSH Plugins page (recommended)**

1. Open DSH → **Plugins** → **Add plugin**.
2. Enter the repository URL `https://github.com/mifeixiong/dsh-notify` (or `github:mifeixiong/dsh-notify`).
3. Enable `dsh-notify` on the Plugins page after installation.
4. Restart DSH Desktop once (to load the Client half and protocol registration), then refresh open pages.

**Option 2: install from the command line**

```powershell
dsh plugin --profile desktop add github:mifeixiong/dsh-notify
```

For a Web profile, replace `desktop` with `web`.

**Update**: rerun the install command or use the Plugins page; restart DSH Desktop afterwards.  
**Uninstall**: remove `dsh-notify` on the Plugins page, or run `dsh plugin --profile desktop remove dsh-notify`.

> For a tarball, replace `<path-to-tgz>`: `dsh plugin --profile desktop add file:<path-to-tgz>`.

### Local development / install from source

Only needed when modifying the plugin source:

```powershell
git clone https://github.com/mifeixiong/dsh-notify.git
cd dsh-notify
npm install
dsh plugin --profile desktop add link:<absolute-path-to-checkout>
```

`npm install` is only for local `link:` installs; GitHub and tarball installs install dependencies through pnpm.

## Configuration

Override the row config by id in the profile's `cordis.patch.yml`:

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

- `bodyLimit`: target notification body length (characters).
- `summarizeLongText`: summarize bodies longer than `summarizeThreshold` with the auxiliary model.
- `summarizeTimeoutMs` / `summarizeMaxTokens`: summary timeout and output cap.
- `enableAgentTool` / `agentToolName`: register the agent notification tool and choose its name.
- `actionProtocol`: Windows custom protocol name (default `dsh-notify`).

## Agent custom notifications

The plugin registers the model tool `notify_user` (rename or disable it in config). Parameters:

```json
{
  "title": "Build finished",
  "body": "All tests pass; ready to merge.",
  "urgency": "normal",
  "actions": [
    { "label": "View", "action": "view" },
    { "label": "Dismiss", "action": "dismiss" },
    { "label": "Docs", "action": "open_url", "url": "https://example.com" }
  ]
}
```

- `title` / `body` are required; `urgency` is optional (`low` | `normal` | `critical`, used on Linux/macOS).
- `actions` is optional, up to 5 buttons; omitted means the default View/Dismiss pair.
  - `view`: open the current session (the agent's session at call time).
  - `dismiss`: close the notification.
  - `open_url`: open an `http`/`https` URL (requires `url`).
- Long bodies also use the auxiliary-model summary/truncation fallback.

## Long-text summaries

- The summary task is named `notify-summary` and its preference row is `auxiliary-model-notify-summary` (inserted by the bundle patch). You can pick a model/effort for it on the **Plugins** page or in a profile patch.
- By default it follows the shared auxiliary model (Settings → Models); without one it falls back to the session's primary model.
- Any failure (auxiliary model unavailable, timeout, empty output, non-normal finish) falls back to the original truncation and never blocks notifications or the question/approval UI.
- The summary request reads at most 4000 characters of source text; output is truncated to `bodyLimit`.

## Test

- Type `/dsh-notify-test` in a session to send a test notification immediately.
- Give the agent any task; a completion notification with the session title should appear.
- Ask the agent to call `notify_user` to send a notification with custom buttons.
- Repository tests: `npm test` (host events/title/buttons/routes/summary fallback/tool definition and client polling).

## How it works

- **Session state**: listens to `session/event` and incrementally records each Session's latest `turn/end` reason, the latest `user/message` with `source.kind === "user"`, and `session/title`.
- **Task complete/error**: listens to `agent/status` (`running` → `idle`); while blocked on a question/approval the phase stays `running`.
- **Blocking question/approval**: listens to `user-questions/request` and `approval/request` waterfalls with `{ prepend: true, global: true }` so it runs before the Web UI answer forwarder; it calls `next()` immediately and prepares/sends the notification asynchronously.
- **Root-agent filtering**: reads `agent.session.header`; `origin === "subagent"` or `delegationDepth > 0` marks a subagent.
- **Delivery**: Windows uses PowerShell 5.1 + WinRT Toast; Linux/macOS prefer node-notifier and fall back to system commands.
- **Session navigation**: the Host registers `/dsh-notify/activate` (anonymous + loopback + random token) and `/dsh-notify/pending` (authenticated, supports `?wait=15000` long polling); the Client plugin long-polls pending and calls `uiWorkspace.openSession` as soon as a command arrives.
- **Auxiliary model**: `AuxiliaryModel.bindSlot` + `ctx.llm.prepareCall` stream the summary; if dynamic module import fails it silently falls back to truncation.

## Troubleshooting

- No notification: check system notification/Do Not Disturb settings; host logs print each notification and failure with the `[dsh-notify]` prefix.
- Clicking a button shows "no app": the `dsh-notify` protocol is not registered (usually the plugin has not been restarted). Restart DSH Desktop to re-register; check `HKCU\Software\Classes\dsh-notify\shell\open\command`.
- View only focuses DSH without navigating: confirm the Client plugin is loaded (restart and refresh), the session still exists, and the notification is not from before a restart.
- Header is not DeepSeek Harness: check `DisplayName` under `HKCU\Software\Classes\AppUserModelId\Dsh.Notify`; the plugin updates it on startup.
- Summaries not applied: check `summarizeLongText` and auxiliary model config; a log line "长文本摘要失败，回退到截断" means the fallback ran.
- Linux: ensure `notify-send` is on PATH and the host inherits the desktop session environment.

## Compatibility

- DSH: `^0.4.0-rc.1` (developed and verified on `0.4.0-rc.1`).
- Node: `>=22.19.0` (provided with DSH Desktop).
- Buttons/protocol navigation are Windows 10/11 features; other platforms keep basic notifications.

## License

MIT, see [LICENSE](LICENSE).
