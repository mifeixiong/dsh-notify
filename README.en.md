# dsh-notify

A DeepSeek Harness (DSH) system notification plugin: sends a desktop notification when an agent **finishes a task**, **errors**, **blocks on a question**, or **waits for approval**, so you notice when you are away from the window.

> This repository is a fork of [haytham818/dsh-notify](https://github.com/haytham818/dsh-notify), adapted to **DSH 0.4.0-rc.1** (bundle installation, `session/event`, removal of `agents.roots()`, and more). See [FORK.md](FORK.md) for the change list.

## Triggers

| Scenario | Notification title | Details |
| --- | --- | --- |
| Task complete | `DSH · 任务完成` | The agent returns to idle after a turn whose `turn/end` reason is `completed` / `max-tokens`; the body is the latest human user message summary |
| Task error | `DSH · 任务出错` | A turn ends with reason `error`; the body is the error message |
| Blocking question | `DSH · 需要你回答` | The agent calls `ask_user_question`, which blocks until you answer; the body is the question text |
| Waiting for approval | `DSH · 等待审批` | A tool dispatch is suspended for approval; the body is the approval reason |

By default only **root agents** notify (subagent completions stay silent to avoid fan-out spam), and user-aborted turns do not notify.

## Install (DSH 0.4+)

The plugin installs as a **bundle**: `dsh.bundle.patch` in `package.json` points to `cordis.patch.yml`, which inserts the `dsh-notify` row into the profile.

```powershell
# 1. Install the notifier dependency (optional; the built-in system-command fallback works without it)
cd E:\code\dsh-notify
npm install

# 2. Add the local directory to the profile (creates a link under the profile's node_modules)
dsh plugin --profile desktop add link:E:/code/dsh-notify
```

Alternatively, in DSH Desktop open **Plugins** → **Add plugin** → choose the local directory `E:\code\dsh-notify`; or use a tarball:

```powershell
npm pack
dsh plugin --profile desktop add file:E:/code/dsh-notify/dsh-notify-0.2.0.tgz
```

If the plugin row is not enabled after installation, enable `dsh-notify` on the **Plugins** page. If the updated plugin files do not take effect after an update, restart DSH Desktop (HMR in some Desktop builds cannot compare module files and reports that a restart is required).

## Configuration

Override the row's config by id in the profile's `cordis.patch.yml` (omitted fields keep defaults):

```yaml
- id: dsh-notify
  config:
    appName: DSH
    notifyOnComplete: true
    notifyOnError: true
    notifyOnQuestion: true
    notifyOnApproval: true
    rootsOnly: true
    completeUrgency: normal   # low | normal | critical
    blockingUrgency: critical # questions/approvals (waiting on you) default to critical
    errorUrgency: critical
    bodyLimit: 100
    appId: Dsh.Notify         # Windows Toast AppUserModelId
    enabled: true
```

## Test

- Type `/dsh-notify-test` in a session to send a test notification immediately.
- Or give the agent any task; a "task complete" notification should appear when it finishes.

## How it works

- **Session state**: listens to `session/event` and incrementally records each Session's latest `turn/end` reason and the latest `user/message` whose `source.kind === "user"` (DSH 0.4 removed synchronous `session.events`; the plugin never rescans history).
- **Task complete / error**: listens to `agent/status` (`running` → `idle`). While blocked on a question or approval the phase stays `running`; only a real finish returns to `idle`, at which point the latest `turn/end` reason distinguishes completed / max-tokens / error / aborted / blocked.
- **Blocking question**: listens to the `user-questions/request` waterfall (both native and PTC `ask_user_question` calls trigger it when they actually start waiting); registers with `{ prepend: true, global: true }` to run before the Web UI answer forwarder and always returns `next()` to keep the answer chain intact.
- **Waiting for approval**: listens to the `approval/request` waterfall with `{ prepend: true, global: true }` and returns `next()` (the Web UI answer forwarder registers first and short-circuits later listeners, so prepend is required).
- **Root-agent filtering**: reads `agent.session.header`; `origin === "subagent"` or `delegationDepth > 0` marks a subagent (DSH 0.4 removed `agents.roots()`).
- **Delivery**: on Linux/macOS prefers **node-notifier** (Linux `notify-send`, macOS terminal-notifier), falling back to direct system commands (`notify-send` / `osascript`) when the library is missing or fails. On Windows it uses the system-provided PowerShell 5.1 WinRT Toast directly (node-notifier 10's bundled snoretoast crashes on current Windows 11 and its callback reports no error). Failures are logged only and never affect the agent.

## Troubleshooting

- No notification: check that `notify-send` is on PATH (Linux) and that the dsh host inherits the desktop session environment (`DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`/`WAYLAND_DISPLAY`).
- The host log prints each notification and any failure with a `[dsh-notify]` prefix. A "node-notifier 未安装" warning means the repository dependency is missing (see install step 1); the built-in system-command fallback is used instead.
- Windows: uses a PowerShell 5.1 Toast and registers the display name under `HKCU\Software\Classes\AppUserModelId\Dsh.Notify`. If the notification header looks wrong, adjust `appId`.
- Mount check: type `/dsh-notify-test`; if it executes, the plugin is mounted.

## Compatibility

- DSH: `^0.4.0-rc.1` (developed and verified on `0.4.0-rc.1`).
- Node: `>=22.19.0` (provided with DSH Desktop).

## License

MIT, see [LICENSE](LICENSE).
