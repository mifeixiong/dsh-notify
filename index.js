// dsh-notify — DSH 系统通知插件（适配 DSH 0.4.0-rc.1）
//
// 在宿主进程内监听 Cordis 事件，把以下时机以操作系统通知的形式推送出来：
//
//   - 任务完成    agent/status 由 running 回到 idle，且最近一轮 turn/end 的
//                reason 为 completed / max-tokens（只通知根 agent，忽略子 agent）
//   - 任务出错    最近一轮 turn/end 的 reason 为 error
//   - 阻塞提问    user-questions/request 派发（ask_user_question 进入等待回答）
//   - 等待审批    approval/request 派发（工具等待用户批准）
//
// DSH 0.4 起 Session 事件日志不再有同步的 session.events 数组，且
// agents.roots() 已移除：本插件在 session/event 上增量记录每会话最近一轮的
// 结束原因与用户消息，并通过 session.header.origin / delegationDepth 判断根 agent。
//
// 通知发送：Linux/macOS 优先走 node-notifier（Linux→notify-send、
// macOS→terminal-notifier），库不可用或发送失败时回退到直接调用系统命令；
// Windows 直接使用系统自带 PowerShell 5.1 的 WinRT Toast。
//
// 安装、配置与排查见仓库 README.md。

import { execFile } from "node:child_process";
import { createRequire } from "node:module";

/** Cordis 插件名（与组合行的 name 一致）。 */
const name = "dsh-notify";

/** 默认配置；可由组合行的 config 覆盖。 */
const DEFAULTS = {
  enabled: true,
  appName: "DSH",
  notifyOnComplete: true,
  notifyOnError: true,
  notifyOnQuestion: true,
  notifyOnApproval: true,
  // 只通知根 agent（子 agent 完成时静默，避免子代理扇出刷屏）。
  rootsOnly: true,
  completeUrgency: "normal",
  blockingUrgency: "critical",
  errorUrgency: "critical",
  bodyLimit: 100,
  // Windows Toast 使用的 AppUserModelId（会显示在通知头部与通知中心）。
  appId: "Dsh.Notify",
};

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function mergeConfig(config) {
  if (config === null || typeof config !== "object") return { ...DEFAULTS };
  return { ...DEFAULTS, ...config };
}

/** 压缩为单行并截断。 */
function truncate(text, limit) {
  if (typeof text !== "string") return "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!Number.isFinite(limit) || limit <= 0) return oneLine;
  return oneLine.length <= limit ? oneLine : oneLine.slice(0, Math.max(0, limit - 1)) + "…";
}

/** 把模型消息的 content blocks 拼成纯文本。 */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join(" ");
}

/** 从 ask_user_question 的参数里取出问题文本。 */
function questionText(args) {
  if (args === null || typeof args !== "object") return "";
  const questions = args.questions;
  if (!Array.isArray(questions)) return "";
  const texts = [];
  for (const question of questions) {
    if (question === null || typeof question !== "object") continue;
    const text =
      typeof question.question === "string" && question.question
        ? question.question
        : typeof question.header === "string"
          ? question.header
          : "";
    if (text) texts.push(text);
  }
  return truncate(texts.join(" / "), 120);
}

/** 从 turn/end reason.error 里提取可读信息（0.4 的 error 是结构化 LlmFailure）。 */
function errorText(reason) {
  const error = reason?.error;
  if (error === undefined || error === null) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const message = error.message;
    if (typeof message === "string" && message) return message;
    const code = error.code;
    if (typeof code === "string" && code) return code;
  }
  return "";
}

/** 从审批请求里取可读原因。 */
function approvalText(req, bodyLimit) {
  if (typeof req?.reason === "string" && req.reason) return truncate(req.reason, bodyLimit);
  const display = req?.displayReason;
  if (display !== null && typeof display === "object") {
    const text = display.zh ?? display.en;
    if (typeof text === "string" && text) return truncate(text, bodyLimit);
  }
  return truncate("工具 " + (req?.toolName ?? "?") + " 需要审批", bodyLimit);
}

// ---------------------------------------------------------------------------
// 会话状态（增量维护，不重扫历史日志）
// ---------------------------------------------------------------------------

/** 每个 Session 最近一轮的结束原因与最近一条用户消息。 */
const sessionStates = new WeakMap();

function stateOf(session) {
  let state = sessionStates.get(session);
  if (state === undefined) {
    state = { lastTurnReason: undefined, lastUserText: "" };
    sessionStates.set(session, state);
  }
  return state;
}

/** 记录 session/event：turn/end 与 user/message。 */
function observeSessionEvent(session, event) {
  if (session === null || typeof session !== "object") return;
  if (event === null || typeof event !== "object") return;
  if (event.type === "turn/end") {
    stateOf(session).lastTurnReason = event.data?.reason;
    return;
  }
  if (event.type === "user/message") {
    const data = event.data;
    // 只把真正的人类输入作为摘要，忽略 agent.inject 等合成 user/message。
    const sourceKind = data?.source?.kind;
    if (sourceKind !== undefined && sourceKind !== "user") return;
    const text = contentText(data?.content);
    if (text) stateOf(session).lastUserText = text;
  }
}

/** 是否根 agent：0.4 中 subagent 的 Session header 带 origin: 'subagent' 或 delegationDepth > 0。 */
function isRootAgent(agent, options) {
  if (agent === undefined || agent === null) return !options.rootsOnly;
  if (!options.rootsOnly) return true;
  const header = agent.session?.header;
  if (header === undefined || header === null) return true;
  if (header.origin === "subagent") return false;
  return (header.delegationDepth ?? 0) === 0;
}

// ---------------------------------------------------------------------------
// 通知发送
// ---------------------------------------------------------------------------

// 主路径：node-notifier（跨平台封装，处理了各平台的参数映射、转义与
// Windows 支持）。从插件自身位置解析，避免依赖宿主进程的模块图。
// 未安装时置空，走下方回退路径——通知插件不应因缺依赖而拖垮宿主加载。
let notifier;
let notifierChecked = false;
function getNotifier() {
  if (!notifierChecked) {
    notifierChecked = true;
    try {
      notifier = createRequire(import.meta.url)("node-notifier");
    } catch (error) {
      notifier = null;
      console.warn(
        "[dsh-notify] node-notifier 未安装（在仓库目录执行 npm install 可装），回退到直接调用系统命令: " +
          (error?.message ?? error),
      );
    }
  }
  return notifier;
}

function logFailure(prefix) {
  return (error) => {
    if (error) console.error("[dsh-notify] " + prefix + ": " + (error.message ?? error));
  };
}

/** 内置回退：直接调用系统命令。 */
function sendNative(options, title, body, urgency) {
  try {
    if (process.platform === "linux") {
      execFile(
        "notify-send",
        ["-a", options.appName, "-u", urgency, title, body],
        { timeout: 8000 },
        logFailure("notify-send 失败"),
      );
    } else if (process.platform === "darwin") {
      const script = "display notification " + JSON.stringify(body) + " with title " + JSON.stringify(title);
      execFile("osascript", ["-e", script], { timeout: 8000 }, logFailure("osascript 失败"));
    } else if (process.platform === "win32") {
      sendWindowsToast(options, title, body);
    } else {
      console.log("[dsh-notify] 当前平台 " + process.platform + " 不支持桌面通知，仅记录日志");
    }
  } catch (error) {
    console.error("[dsh-notify] 发送通知失败: " + String(error));
  }
}

// Windows：系统自带的 Windows PowerShell 5.1 可直接解析 WinRT 类型，零额外依赖。
// 标题/正文通过环境变量传入（Windows 环境块为 UTF-16），脚本经 UTF-16LE Base64
// 的 -EncodedCommand 传入，彻底避开中文、引号、换行与 &<> 的转义问题。
const WINDOWS_TOAST_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "$appId = [string]$env:DSH_NOTIFY_APPID",
  "$title = [string]$env:DSH_NOTIFY_TITLE",
  "$body = [string]$env:DSH_NOTIFY_BODY",
  "$appName = [string]$env:DSH_NOTIFY_APPNAME",
  "$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $appId",
  "if (-not (Test-Path $key)) {",
  "  New-Item -Path $key -Force | Out-Null",
  "  New-ItemProperty -Path $key -Name DisplayName -Value $appName -PropertyType String -Force | Out-Null",
  "  New-ItemProperty -Path $key -Name ShowInSettings -Value 1 -PropertyType DWord -Force | Out-Null",
  "}",
  "$escape = [System.Security.SecurityElement]::Escape",
  "$text = '<toast><visual><binding template=\"ToastGeneric\"><text>' + $escape.Invoke($title) + '</text><text>' + $escape.Invoke($body) + '</text></binding></visual></toast>'",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml($text)",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  "Write-Output 'SHOW_OK'",
].join("; ");

const WINDOWS_TOAST_ENCODED = Buffer.from(WINDOWS_TOAST_SCRIPT, "utf16le").toString("base64");

/** 去掉 XML 1.0 不允许的控制字符，避免 LoadXml 抛 0xC00CE508。 */
function cleanXmlText(value, fallback) {
  const text = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  return text || fallback;
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return root + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
}

function sendWindowsToast(options, title, body) {
  const rawAppId = typeof options.appId === "string" ? options.appId.trim() : "";
  // AUMID 含反斜杠或 ! 会被 WinRT 拒绝或加包前缀，回退到默认值。
  const appId = rawAppId && !/[\\!]/.test(rawAppId) ? rawAppId : "Dsh.Notify";
  const env = {
    ...process.env,
    DSH_NOTIFY_APPID: appId,
    DSH_NOTIFY_APPNAME: cleanXmlText(options.appName, "DSH"),
    DSH_NOTIFY_TITLE: cleanXmlText(title, "DSH"),
    DSH_NOTIFY_BODY: cleanXmlText(body, " "),
  };
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    WINDOWS_TOAST_ENCODED,
  ];
  try {
    execFile(
      powershellPath(),
      args,
      { env, timeout: 8000, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          console.error(
            "[dsh-notify] Windows Toast 发送失败: " + (error.code ?? error.message) + " " + String(stderr || "").trim().slice(0, 300),
          );
          return;
        }
        if (!/SHOW_OK/.test(stdout)) {
          console.warn("[dsh-notify] Windows Toast 未确认送达: " + String(stdout || "").trim().slice(0, 300));
        }
      },
    );
  } catch (error) {
    console.error("[dsh-notify] Windows Toast 启动失败: " + String(error));
  }
}

/**
 * 发送一条系统通知。
 * @param options 合并后的插件配置（appName 等）
 * @param title 标题
 * @param body 正文
 * @param urgency low | normal | critical（macOS 不支持，会被忽略）
 */
function sendNotification(options, title, body, urgency) {
  console.log("[dsh-notify] " + title + ": " + body);

  // Windows：直接用系统自带的 PowerShell 5.1 Toast。实测 node-notifier 10 内置的
  // snoretoast 在当前 Windows 11 上会以 -1073740791 崩溃且回调不报错，故不优先使用。
  if (process.platform === "win32") {
    sendWindowsToast(options, title, body);
    return;
  }

  const lib = getNotifier();
  if (lib !== null) {
    try {
      const payload = { title, message: body, urgency, appName: options.appName };
      lib.notify(payload, (error) => {
        if (error) {
          console.error("[dsh-notify] node-notifier 发送失败，改用系统命令: " + (error.message ?? error));
          sendNative(options, title, body, urgency);
        }
      });
      return;
    } catch (error) {
      console.error("[dsh-notify] node-notifier 发送异常，改用系统命令: " + String(error));
    }
  }

  sendNative(options, title, body, urgency);
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

function apply(ctx, config) {
  const options = mergeConfig(config);
  if (!options.enabled) {
    console.log("[dsh-notify] disabled by config, not mounting listeners");
    return;
  }

  // 1) 增量记录每会话最近一轮的 turn/end 原因与用户消息（0.4 无 session.events）。
  ctx.on("session/event", (session, event) => {
    try {
      observeSessionEvent(session, event);
    } catch (error) {
      console.error("[dsh-notify] session/event 处理失败: " + String(error));
    }
  });

  // 2) 任务完成 / 任务出错：agent 由 running 回到 idle（此刻 turn/end 已落盘）。
  ctx.on("agent/status", (payload) => {
    try {
      if (payload?.status !== "idle") return;
      const agent = payload.agent;
      if (!isRootAgent(agent, options)) return;
      const state = sessionStates.get(agent?.session);
      const reason = state?.lastTurnReason;
      if (reason === undefined) return;
      if (reason.kind === "completed" || reason.kind === "max-tokens") {
        if (!options.notifyOnComplete) return;
        const summary = truncate(state?.lastUserText ?? "", options.bodyLimit) || "会话 " + agent.id;
        const suffix = reason.kind === "max-tokens" ? "（达到输出上限）" : "";
        sendNotification(options, options.appName + " · 任务完成" + suffix, summary, options.completeUrgency);
      } else if (reason.kind === "error") {
        if (!options.notifyOnError) return;
        const detail = truncate(errorText(reason), options.bodyLimit) || "agent 运行出错";
        sendNotification(options, options.appName + " · 任务出错", detail, options.errorUrgency);
      }
      // kind === "aborted"（用户取消）、"blocked"、"interrupted"、"forked" 不通知。
    } catch (error) {
      console.error("[dsh-notify] agent/status 处理失败: " + String(error));
    }
  });

  // 3) 阻塞提问：user-questions/request 在问题真正进入等待时触发（原生与 PTC 调用都会走这里）。
  //    prepend + global 确保先于 Web UI 的应答转发器执行；始终 return next() 保持回答链。
  ctx.on("user-questions/request", (request, next) => {
    try {
      if (options.notifyOnQuestion && isRootAgent(request?.agent, options)) {
        const text = questionText({ questions: request?.questions });
        sendNotification(
          options,
          options.appName + " · 需要你回答",
          text || "agent 正在等待你的回答",
          options.blockingUrgency,
        );
      }
    } catch (error) {
      console.error("[dsh-notify] user-questions/request 处理失败: " + String(error));
    }
    return next();
  }, { prepend: true, global: true });

  // 4) 等待审批：工具派发被审批环节挂起。
  //    同样用 prepend + global 先于 Web UI 的应答转发器执行（转发器应答时不调用 next）。
  ctx.on("approval/request", (req, next) => {
    try {
      if (options.notifyOnApproval && isRootAgent(req?.agent, options)) {
        sendNotification(
          options,
          options.appName + " · 等待审批",
          approvalText(req, options.bodyLimit),
          options.blockingUrgency,
        );
      }
    } catch (error) {
      console.error("[dsh-notify] approval/request 处理失败: " + String(error));
    }
    return next();
  }, { prepend: true, global: true });

  // 5) 测试命令：/dsh-notify-test —— 手动验证通知链路。
  //    用 ctx.inject 让命令注册成为可选：没有 commands 服务的 profile 仍能挂载通知。
  ctx.inject(["commands"], (cmdCtx) => {
    cmdCtx.effect(function* () {
      yield cmdCtx.commands.register({
        name: "dsh-notify-test",
        description: "发送一条 dsh-notify 测试系统通知",
        handler: () => {
          sendNotification(options, options.appName + " · 测试通知", "dsh-notify 插件工作正常", "normal");
          return { kind: "success", text: "已发送测试通知，请查看系统通知栏。" };
        },
      });
    }, "dsh-notify test command");
  });

  console.log(
    "[dsh-notify] 插件已挂载 (rootsOnly=" +
      options.rootsOnly +
      ", notifyOnComplete=" +
      options.notifyOnComplete +
      ", notifyOnQuestion=" +
      options.notifyOnQuestion +
      ", notifyOnApproval=" +
      options.notifyOnApproval +
      ", notifyOnError=" +
      options.notifyOnError +
      ")",
  );
}

export { apply, name };

/** 仅用于测试的纯函数与会话状态；不构成公开 API。 */
export const __testing = {
  DEFAULTS,
  mergeConfig,
  truncate,
  contentText,
  questionText,
  errorText,
  approvalText,
  observeSessionEvent,
  isRootAgent,
  sessionStates,
  cleanXmlText,
  WINDOWS_TOAST_SCRIPT,
};
