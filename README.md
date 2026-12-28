# dsh-notify

DSH（DeepSeek Harness）系统通知插件：当 agent **完成任务**、**出错**、**阻塞等待你的回答**或**等待审批**时，向操作系统发送桌面通知，这样你切走窗口也能第一时间知道。

> 本仓库是 [haytham818/dsh-notify](https://github.com/haytham818/dsh-notify) 的 fork，已适配 **DSH 0.4.0-rc.1**（bundle 安装方式、`session/event`、移除 `agents.roots()` 等变化）。改动说明见 [FORK.md](FORK.md)。

## 触发场景

| 场景 | 通知标题 | 说明 |
| --- | --- | --- |
| 任务完成 | `DSH · 任务完成` | agent 结束一轮运行回到 idle（`turn/end` reason 为 `completed` / `max-tokens`），正文为最近一条人类用户消息摘要 |
| 任务出错 | `DSH · 任务出错` | 一轮运行以 `error` 结束，正文为错误信息 |
| 阻塞提问 | `DSH · 需要你回答` | agent 调用 `ask_user_question`，工具阻塞等待你的回答，正文为问题文本 |
| 等待审批 | `DSH · 等待审批` | agent 的工具派发被审批环节挂起，正文为审批原因 |

默认只通知**根 agent**（子 agent 完成任务不通知，避免子代理扇出刷屏），用户主动取消（aborted）不通知。

## 安装（DSH 0.4+）

插件以 **bundle** 形式安装：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，安装后会在 profile 中插入 `dsh-notify` 行。

```powershell
# 1. 安装通知库依赖（可选；不装也能用内置的系统命令回退）
cd E:\code\dsh-notify
npm install

# 2. 把本地目录加入 profile（会在 profile 的 node_modules 里建链接）
dsh plugin --profile desktop add link:E:/code/dsh-notify
```

也可以：在 DSH Desktop 打开 **插件（Plugins）** 页面 → **添加插件** → 选择本地目录 `E:\code\dsh-notify`；或使用 tarball：

```powershell
npm pack
dsh plugin --profile desktop add file:E:/code/dsh-notify/dsh-notify-0.2.0.tgz
```

安装后若插件行未启用，在 **插件** 页面启用 `dsh-notify`。更新插件文件后若未生效，重启 DSH Desktop 即可（部分 Desktop 构建的 HMR 无法比较模块文件，会提示需要重启）。

## 配置

在 profile 的 `cordis.patch.yml` 中按行 id 覆盖配置（未写的字段用默认值）：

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
    blockingUrgency: critical # 提问/审批（等待你操作）默认 critical（常驻）
    errorUrgency: critical
    bodyLimit: 100
    appId: Dsh.Notify         # Windows Toast 的 AppUserModelId
    enabled: true
```

## 测试

- 在会话里输入 `/dsh-notify-test`，会立即发送一条「测试通知」。
- 或者随便给 agent 一个任务，运行结束后应出现「任务完成」通知。

## 原理

- **会话状态**：监听 `session/event`，增量记录每个 Session 最近一次 `turn/end` 的 reason 与最近一条 `source.kind === "user"` 的 `user/message` 文本（DSH 0.4 已移除同步的 `session.events`，不重扫历史日志）。
- **任务完成/出错**：监听 `agent/status`（`running` → `idle`）。agent 阻塞等待提问/审批时 phase 保持 `running`，只有真正结束运行才回到 `idle`，此时最近一轮 `turn/end` 的 reason 已记录，据此区分 completed / max-tokens / error / aborted / blocked。
- **阻塞提问**：监听 `user-questions/request` 瀑布（`ask_user_question` 原生与 PTC 调用都会在真正进入等待时触发）；用 `{ prepend: true, global: true }` 先于 Web UI 的应答转发器执行，并始终 `return next()` 保持回答链。
- **等待审批**：监听 `approval/request` 瀑布，同样使用 `{ prepend: true, global: true }` 并 `return next()`（Web UI 的应答转发器先注册，若不 prepend 会被其短路）。
- **根 agent 过滤**：读取 `agent.session.header`：`origin === "subagent"` 或 `delegationDepth > 0` 视为子 agent（DSH 0.4 已移除 `agents.roots()`）。
- **通知发送**：Linux/macOS 优先 **node-notifier** 跨平台封装（Linux 走 `notify-send`，macOS 走 terminal-notifier），库未安装或发送失败时回退为直接调用系统命令（`notify-send` / `osascript`）。Windows 直接使用系统自带 PowerShell 5.1 的 WinRT Toast（实测 node-notifier 10 内置的 snoretoast 在当前 Windows 11 上会崩溃且回调不报错）。失败只记日志，不影响 agent。

## 排查

- 通知没出现：确认 `notify-send` 在 PATH（Linux），且 dsh 宿主进程继承了桌面会话环境（`DBUS_SESSION_BUS_ADDRESS`、`DISPLAY`/`WAYLAND_DISPLAY`）。
- 宿主日志中 `[dsh-notify]` 前缀会打印每次通知内容与失败原因。若日志出现「node-notifier 未安装」警告，说明仓库依赖没装好（见安装步骤 1），此时会使用内置系统命令回退。
- Windows：使用 PowerShell 5.1 Toast，并尝试在 `HKCU\Software\Classes\AppUserModelId\Dsh.Notify` 注册显示名称。若通知头部显示异常，可修改配置项 `appId`。
- 挂载是否成功：输入 `/dsh-notify-test`，能执行即已挂载。

## 兼容性

- DSH：`^0.4.0-rc.1`（在 `0.4.0-rc.1` 上开发与实测）。
- Node：`>=22.19.0`（随 DSH Desktop 提供）。

## 许可

MIT，见 [LICENSE](LICENSE)。
