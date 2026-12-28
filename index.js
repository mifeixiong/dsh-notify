// dsh-notify — DSH 系统通知插件（适配 DSH 0.4.0-rc.1）
//
// 在宿主进程内监听 Cordis 事件，把以下时机以操作系统通知的形式推送出来：
//
//   - 任务完成    agent/status 由 running 回到 idle，且最近一轮 turn/end 的
//                reason 为 completed / max-tokens（只通知根 agent，忽略子 agent）
//   - 任务出错    最近一轮 turn/end 的 reason 为 error
//   - 阻塞提问    user-questions/request 派发（ask_user_question 进入等待回答）
//   - 等待审批    approval/request 派发（工具等待用户批准）
//   - Agent 自定义  notify_user 工具（可自定义标题、正文、按钮）
//
// DSH 0.4 起 Session 事件日志不再有同步的 session.events 数组，且
// agents.roots() 已移除：本插件在 session/event 上增量记录每会话最近一轮的
// 结束原因、用户消息与标题，并通过 session.header.origin / delegationDepth
// 判断根 agent。
//
// 通知发送：Linux/macOS 优先走 node-notifier（Linux→notify-send、
// macOS→terminal-notifier），库不可用或发送失败时回退到直接调用系统命令；
// Windows 使用系统自带 PowerShell 5.1 的 WinRT Toast（支持按钮、点击回跳、
// tag/group 移除与 AUMID 显示名）。
//
// 安装、配置与排查见仓库 README.md。

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Cordis 插件名（与组合行的 name 一致）。 */
const name = "dsh-notify";

/** Windows Toast 通知分组（同一应用的通知共享 group，便于按 tag 移除）。 */
const TOAST_GROUP = "dsh-notify";

/** 默认配置；可由组合行的 config 覆盖。 */
const DEFAULTS = {
  enabled: true,
  appName: "DeepSeek Harness",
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
  // 默认按钮文案。
  viewLabel: "查看",
  dismissLabel: "忽略",
  // 长文本交给辅助模型压缩；失败/超时回退到截断。
  summarizeLongText: true,
  summarizeThreshold: 180,
  summarizeTimeoutMs: 8000,
  summarizeMaxTokens: 160,
  // Agent 自定义通知工具。
  enableAgentTool: true,
  agentToolName: "notify_user",
  // 自定义协议名（Windows 注册 dsh-notify://，用于通知按钮回调）。
  actionProtocol: "dsh-notify",
  // 可选：固定激活令牌（默认每次启动随机生成；仅用于测试/高级场景）。
  actionToken: "",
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

/** 从 ask_user_question / user-questions 的 questions 里取出问题文本（不截断）。 */
function questionTextRaw(args) {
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
    const optionLabels = Array.isArray(question.options)
      ? question.options
          .map((option) => (option !== null && typeof option === "object" ? option.label ?? option.text : option))
          .filter((label) => typeof label === "string" && label.trim())
      : [];
    const withOptions = optionLabels.length > 0 ? text + "（选项：" + optionLabels.join(" / ") + "）" : text;
    if (withOptions) texts.push(withOptions);
  }
  return texts.join(" / ");
}

/** 兼容旧测试/调用：截断到 120 字符的问题文本。 */
function questionText(args) {
  return truncate(questionTextRaw(args), 120);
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

/** 审批请求的原始原因文本（不截断）。 */
function approvalRaw(req) {
  if (typeof req?.reason === "string" && req.reason.trim()) return req.reason;
  const display = req?.displayReason;
  if (display !== null && typeof display === "object") {
    const text = display.zh ?? display.en;
    if (typeof text === "string" && text.trim()) return text;
  }
  return "";
}

/** 审批请求的兜底文案。 */
function approvalFallback(req) {
  return "工具 " + (req?.toolName ?? "?") + " 需要审批";
}

/** 兼容旧测试/调用：截断后的审批原因。 */
function approvalText(req, bodyLimit) {
  const raw = approvalRaw(req);
  return raw ? truncate(raw, bodyLimit) : truncate(approvalFallback(req), bodyLimit);
}

/** 把会话标题与正文组合成通知正文；不显示 session id。 */
function composeSessionBody(sessionTitle, detail, prefixTitle) {
  const title = truncate(sessionTitle, 60);
  const text = truncate(detail, 100000);
  if (!prefixTitle) return text;
  if (title && text && text !== title) return "「" + title + "」" + text;
  return title || text;
}

// ---------------------------------------------------------------------------
// 会话状态（增量维护，不重扫历史日志）
// ---------------------------------------------------------------------------

/** 每个 Session 最近一轮的结束原因、最近一条人类用户消息、标题与暂停记录。 */
const sessionStates = new WeakMap();

function stateOf(session) {
  let state = sessionStates.get(session);
  if (state === undefined) {
    state = { lastTurnReason: undefined, lastUserText: "", sessionTitle: "", pauses: [], pauseSeq: 0 };
    sessionStates.set(session, state);
  }
  return state;
}

/** 记录 session/event：turn/end、user/message 与 session/title。 */
function observeSessionEvent(session, event) {
  if (session === null || typeof session !== "object") return;
  if (event === null || typeof event !== "object") return;
  if (event.type === "turn/end") {
    stateOf(session).lastTurnReason = event.data?.reason;
    return;
  }
  if (event.type === "session/title") {
    const title = event.data?.title;
    if (typeof title === "string" && title.trim()) stateOf(session).sessionTitle = title.trim();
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

/** 取当前会话标题：优先增量跟踪的 session/title，其次 sessionTitle 服务。 */
function sessionTitleOf(ctx, agent, state) {
  const fromState = state?.sessionTitle;
  if (typeof fromState === "string" && fromState.trim()) return fromState.trim();
  try {
    const title = ctx.get("sessionTitle")?.get?.(agent?.session)?.title;
    if (typeof title === "string" && title.trim()) return title.trim();
  } catch {
    // 标题服务不可用时静默回退。
  }
  return "";
}

/** 为一次阻塞等待分配短 tag（Windows Toast tag 最长 16 字符）。 */
function assignPauseTag(state, pauseId) {
  if (!state) return;
  const tag = "p" + (++state.pauseSeq).toString(36);
  state.pauses.push({ id: pauseId, tag, used: false });
  if (state.pauses.length > 20) state.pauses.splice(0, state.pauses.length - 20);
}

/** 取最近一个尚未关联通知的暂停 tag。 */
function takePauseTag(state) {
  if (!state) return undefined;
  for (const pause of state.pauses) {
    if (!pause.used) {
      pause.used = true;
      return pause.tag;
    }
  }
  return undefined;
}

/** 暂停结束：找到对应 tag 并返回（同时从记录中移除）。 */
function releasePauseTag(state, pauseId) {
  if (!state) return undefined;
  const index = state.pauses.findIndex((pause) => pause.id === pauseId);
  if (index < 0) return undefined;
  const [pause] = state.pauses.splice(index, 1);
  return pause.used ? pause.tag : undefined;
}

// ---------------------------------------------------------------------------
// 通知发送
// ---------------------------------------------------------------------------

// Linux/macOS 主路径：node-notifier。从插件自身位置解析，避免依赖宿主模块图。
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
        "[dsh-notify] node-notifier 未安装（本地 link 安装时请在插件目录执行 npm install），回退到直接调用系统命令: " +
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

/** Linux/macOS 内置回退：直接调用系统命令。 */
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
    } else {
      console.log("[dsh-notify] 当前平台 " + process.platform + " 不支持桌面通知，仅记录日志");
    }
  } catch (error) {
    console.error("[dsh-notify] 发送通知失败: " + String(error));
  }
}

// ---------------------------------------------------------------------------
// Windows Toast（PowerShell 5.1 + WinRT）
// ---------------------------------------------------------------------------

function powershellPath() {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return root + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
}

/** 去掉 XML 1.0 不允许的控制字符，避免 LoadXml 抛 0xC00CE508。 */
function cleanXmlText(value, fallback) {
  const text = String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  return text || fallback;
}

/** XML 属性/文本转义。 */
function xmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === '"') return "&quot;";
    return "&apos;";
  });
}

/** 生成带按钮与点击跳转的 Toast XML。 */
function buildToastXml({ title, body, launch, actions }) {
  const attrs = launch ? ' launch="' + xmlEscape(launch) + '" activationType="protocol"' : "";
  let xml =
    "<toast" +
    attrs +
    '><visual><binding template="ToastGeneric"><text>' +
    xmlEscape(cleanXmlText(title, "DeepSeek Harness")) +
    "</text><text>" +
    xmlEscape(cleanXmlText(body, " ")) +
    "</text></binding></visual>";
  if (Array.isArray(actions) && actions.length > 0) {
    xml += "<actions>";
    for (const action of actions) {
      xml +=
        '<action content="' +
        xmlEscape(action.label) +
        '" arguments="' +
        xmlEscape(action.arguments) +
        '" activationType="' +
        xmlEscape(action.activationType) +
        '"/>';
    }
    xml += "</actions>";
  }
  return xml + "</toast>";
}

const WINDOWS_TOAST_SCRIPT_LINES = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "$appId = [string]$env:DSH_NOTIFY_APPID",
  "$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $appId",
  "if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null; New-ItemProperty -Path $key -Name DisplayName -Value ([string]$env:DSH_NOTIFY_APPNAME) -PropertyType String -Force | Out-Null; New-ItemProperty -Path $key -Name ShowInSettings -Value 1 -PropertyType DWord -Force | Out-Null }",
  "$xmlText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$env:DSH_NOTIFY_XML_B64))",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml($xmlText)",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "if ($env:DSH_NOTIFY_TAG) { $toast.Tag = [string]$env:DSH_NOTIFY_TAG }",
  "if ($env:DSH_NOTIFY_GROUP) { $toast.Group = [string]$env:DSH_NOTIFY_GROUP }",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  "Write-Output 'SHOW_OK'",
];
const WINDOWS_TOAST_SCRIPT = WINDOWS_TOAST_SCRIPT_LINES.join("; ");
const WINDOWS_TOAST_ENCODED = Buffer.from(WINDOWS_TOAST_SCRIPT, "utf16le").toString("base64");

const WINDOWS_REMOVE_SCRIPT_LINES = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[Windows.UI.Notifications.ToastNotificationManager]::History.Remove([string]$env:DSH_NOTIFY_TAG, [string]$env:DSH_NOTIFY_GROUP, [string]$env:DSH_NOTIFY_APPID)",
  "Write-Output 'REMOVED'",
];
const WINDOWS_REMOVE_SCRIPT = WINDOWS_REMOVE_SCRIPT_LINES.join("; ");
const WINDOWS_REMOVE_ENCODED = Buffer.from(WINDOWS_REMOVE_SCRIPT, "utf16le").toString("base64");

function safeAppId(value) {
  const appId = typeof value === "string" ? value.trim() : "";
  return appId && !/[\\!]/.test(appId) ? appId : "Dsh.Notify";
}

function safeActionProtocol(value) {
  const protocol = typeof value === "string" ? value.trim() : "";
  return /^[a-z][a-z0-9-]*$/.test(protocol) ? protocol : "dsh-notify";
}

function isSafeUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 生成「查看会话」的动作 URI：桌面协议 → helper → 宿主激活路由；无 webServer 时退化为 dsh://open。 */
function buildViewUri(runtime, sessionId) {
  const options = runtime.options;
  const protocol = safeActionProtocol(options.actionProtocol);
  if (runtime.origin && runtime.token && typeof sessionId === "string" && sessionId) {
    const params = new URLSearchParams({
      action: "view",
      session: sessionId,
      token: runtime.token,
      origin: runtime.origin,
    });
    return protocol + "://view?" + params.toString();
  }
  return "dsh://open";
}

/** 默认按钮：查看 + 忽略。 */
function defaultActions(runtime) {
  return [
    { label: runtime.options.viewLabel, action: "view" },
    { label: runtime.options.dismissLabel, action: "dismiss" },
  ];
}

/** 解析按钮配置为 Toast action 列表（最多 5 个）。 */
function resolveToastActions(runtime, sessionId, customActions) {
  const source = Array.isArray(customActions) && customActions.length > 0 ? customActions : defaultActions(runtime);
  const out = [];
  for (const item of source.slice(0, 5)) {
    if (item === null || typeof item !== "object") continue;
    const label = truncate(typeof item.label === "string" ? item.label : "", 30) || "按钮";
    const action = typeof item.action === "string" ? item.action : "view";
    if (action === "dismiss") {
      out.push({ label, arguments: "dismiss", activationType: "system" });
    } else if (action === "view" || action === "open_session") {
      out.push({ label, arguments: buildViewUri(runtime, sessionId), activationType: "protocol" });
    } else if (action === "open_url" && isSafeUrl(item.url)) {
      out.push({ label, arguments: String(item.url), activationType: "protocol" });
    }
  }
  if (out.length === 0) {
    // 自定义按钮全部非法时回退到默认按钮，保证用户仍可操作。
    return defaultActions(runtime).map((item) =>
      item.action === "dismiss"
        ? { label: item.label, arguments: "dismiss", activationType: "system" }
        : { label: item.label, arguments: buildViewUri(runtime, sessionId), activationType: "protocol" },
    );
  }
  return out;
}

function sendWindowsToast(runtime, { title, body, sessionId, actions, tag, group }) {
  const options = runtime.options;
  const appId = safeAppId(options.appId);
  // 点击通知正文始终走 DSH 自己的 dsh://open（只唤起/聚焦窗口），
  // 精确跳到会话由「查看」按钮的自定义协议完成，避免协议未注册时正文点击弹“找不到应用”。
  const launch = "dsh://open";
  const resolvedActions = resolveToastActions(runtime, sessionId, actions);
  const xml = buildToastXml({ title, body, launch, actions: resolvedActions });
  const env = {
    ...process.env,
    DSH_NOTIFY_APPID: appId,
    DSH_NOTIFY_APPNAME: cleanXmlText(options.appName, "DeepSeek Harness"),
    DSH_NOTIFY_XML_B64: Buffer.from(xml, "utf8").toString("base64"),
    ...(tag ? { DSH_NOTIFY_TAG: String(tag).slice(0, 16) } : {}),
    ...(group ? { DSH_NOTIFY_GROUP: String(group).slice(0, 64) } : {}),
  };
  return new Promise((resolve) => {
    try {
      execFile(
        powershellPath(),
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", WINDOWS_TOAST_ENCODED],
        { env, timeout: 8000, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            console.error(
              "[dsh-notify] Windows Toast 发送失败: " +
                (error.code ?? error.message) +
                " " +
                String(stderr || "").trim().slice(0, 300),
            );
            resolve(false);
            return;
          }
          if (!/SHOW_OK/.test(stdout)) {
            console.warn("[dsh-notify] Windows Toast 未确认送达: " + String(stdout || "").trim().slice(0, 300));
            resolve(false);
            return;
          }
          resolve(true);
        },
      );
    } catch (error) {
      console.error("[dsh-notify] Windows Toast 启动失败: " + String(error));
      resolve(false);
    }
  });
}

function removeWindowsToast(runtime, tag, group) {
  if (process.platform !== "win32" || !tag) return;
  const options = runtime.options;
  const env = {
    ...process.env,
    DSH_NOTIFY_APPID: safeAppId(options.appId),
    DSH_NOTIFY_TAG: String(tag).slice(0, 16),
    DSH_NOTIFY_GROUP: String(group || TOAST_GROUP).slice(0, 64),
  };
  try {
    execFile(
      powershellPath(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", WINDOWS_REMOVE_ENCODED],
      { env, timeout: 8000, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 },
      (error) => {
        if (error) console.error("[dsh-notify] 移除 Windows Toast 失败: " + (error.message ?? error));
      },
    );
  } catch (error) {
    console.error("[dsh-notify] 移除 Windows Toast 启动失败: " + String(error));
  }
}

/** 更新 AUMID 显示名与图标（Windows 通知头部显示 DeepSeek Harness）。 */
function ensureAumid(runtime) {
  if (process.platform !== "win32") return;
  const options = runtime.options;
  const appId = safeAppId(options.appId);
  const key = "HKCU\\Software\\Classes\\AppUserModelId\\" + appId;
  const reg = (args) => execFile("reg.exe", args, { windowsHide: true, timeout: 5000 }, () => {});
  reg(["add", key, "/v", "DisplayName", "/t", "REG_SZ", "/d", String(options.appName || "DeepSeek Harness"), "/f"]);
  reg(["add", key, "/v", "ShowInSettings", "/t", "REG_DWORD", "/d", "1", "/f"]);
  try {
    const icon = fileURLToPath(new URL("./assets/dsh.png", import.meta.url));
    if (existsSync(icon)) reg(["add", key, "/v", "IconUri", "/t", "REG_SZ", "/d", icon, "/f"]);
  } catch {
    // 图标可选，失败不影响通知。
  }
}

/** 注册 dsh-notify:// 协议：优先 wscript + VBS（零控制台窗口、直接 POST），缺失时回退 PowerShell helper。 */
function registerActionProtocol(runtime) {
  if (process.platform !== "win32") return;
  const protocol = safeActionProtocol(runtime.options.actionProtocol);
  const key = "HKCU\\Software\\Classes\\" + protocol;
  let command;
  let vbs;
  let script;
  try {
    vbs = fileURLToPath(new URL("./scripts/dsh-notify-action.vbs", import.meta.url));
    script = fileURLToPath(new URL("./scripts/dsh-notify-action.ps1", import.meta.url));
  } catch {
    vbs = undefined;
    script = undefined;
  }
  if (vbs && existsSync(vbs)) {
    const wscript = (process.env.SystemRoot || process.env.WINDIR || "C:\\Windows") + "\\System32\\wscript.exe";
    // wscript 是 GUI 子系统程序，不会创建控制台窗口；VBS 自己用 MSXML 直接 POST 并唤起 dsh://open。
    command = '"' + wscript + '" //B //NoLogo "' + vbs + '" "%1"';
  } else if (script && existsSync(script)) {
    command =
      '"' +
      powershellPath() +
      '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' +
      script +
      '" "%1"';
  } else {
    console.warn("[dsh-notify] 未找到 scripts/dsh-notify-action.vbs/.ps1，通知按钮将只唤起 DSH 而无法定位会话");
    return;
  }
  const reg = (args) => execFile("reg.exe", args, { windowsHide: true, timeout: 5000 }, () => {});
  reg(["add", key, "/ve", "/t", "REG_SZ", "/d", "URL:DSH Notify Action", "/f"]);
  reg(["add", key, "/v", "URL Protocol", "/t", "REG_SZ", "/d", "", "/f"]);
  reg(["add", key + "\\shell\\open\\command", "/ve", "/t", "REG_SZ", "/d", command, "/f"]);
}

// ---------------------------------------------------------------------------
// 宿主 Web 路由：点击回调 → 待办 → 客户端页面切换会话
// ---------------------------------------------------------------------------

function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function isLoopbackAddress(address) {
  const value = String(address || "");
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1" || value.startsWith("127.");
}

function installHostRoutes(runtime) {
  const ctx = runtime.ctx;
  ctx.inject(["webServer"], (scope) => {
    try {
      runtime.origin = scope.webServer.getOrigin();
    } catch (error) {
      console.warn("[dsh-notify] 无法读取 Web 服务地址，通知点击将只能唤起 DSH: " + (error?.message ?? error));
    }
    if (runtime.origin) registerActionProtocol(runtime);
    const pending = [];
    const waiters = new Set();
    const takePending = () => {
      const now = Date.now();
      const commands = pending.filter((item) => now - item.at < 15 * 60 * 1000);
      pending.length = 0;
      return commands;
    };
    const flushWaiter = () => {
      if (pending.length === 0) return;
      const waiter = waiters.values().next().value;
      if (!waiter) return;
      waiters.delete(waiter);
      waiter.finish(takePending());
    };
    scope.effect(
      () =>
        scope.webServer.register({
          kind: "exact",
          path: "/dsh-notify/activate",
          auth: "anonymous",
          handler: async (req, res) => {
            if (req.method !== "POST") {
              res.writeHead(405);
              res.end();
              return;
            }
            if (!isLoopbackAddress(req.socket?.remoteAddress)) {
              res.writeHead(403);
              res.end();
              return;
            }
            try {
              const body = await readJsonBody(req);
              if (
                body === null ||
                typeof body !== "object" ||
                body.token !== runtime.token ||
                typeof body.sessionId !== "string" ||
                body.sessionId.length === 0 ||
                body.sessionId.length > 200
              ) {
                res.writeHead(403);
                res.end();
                return;
              }
              pending.push({ action: "view", sessionId: body.sessionId, at: Date.now() });
              if (pending.length > 32) pending.splice(0, pending.length - 32);
              flushWaiter();
              writeJson(res, 200, { ok: true });
            } catch {
              res.writeHead(400);
              res.end();
            }
          },
        }),
      "dsh-notify activate route",
    );
    scope.effect(
      () =>
        scope.webServer.register({
          kind: "exact",
          path: "/dsh-notify/pending",
          auth: "required",
          handler: (req, res) => {
            if (req.method !== "GET") {
              res.writeHead(405);
              res.end();
              return;
            }
            let waitMs = 0;
            try {
              const url = new URL(req.url || "/", "http://localhost");
              waitMs = Number(url.searchParams.get("wait") || 0);
              if (!Number.isFinite(waitMs) || waitMs < 0) waitMs = 0;
              waitMs = Math.min(waitMs, 20000);
            } catch {
              waitMs = 0;
            }
            const commands = takePending();
            if (commands.length > 0 || waitMs <= 0) {
              writeJson(res, 200, { commands });
              return;
            }
            let done = false;
            let timer;
            const waiter = {
              finish: (cmds) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                waiters.delete(waiter);
                try {
                  writeJson(res, 200, { commands: cmds });
                } catch {
                  // 客户端可能已断开；忽略写回失败。
                }
              },
            };
            waiters.add(waiter);
            timer = setTimeout(() => waiter.finish([]), waitMs);
            req.on("close", () => {
              if (done) return;
              done = true;
              if (timer) clearTimeout(timer);
              waiters.delete(waiter);
            });
          },
        }),
      "dsh-notify pending route",
    );
  });
}

// ---------------------------------------------------------------------------
// 辅助模型摘要（长文本压缩，失败回退截断）
// ---------------------------------------------------------------------------

let auxModulesPromise;
async function loadAuxModules(runtime) {
  if (runtime?.auxModules) return runtime.auxModules;
  if (!auxModulesPromise) {
    auxModulesPromise = Promise.all([import("@deepseek-ai/dsh-llm"), import("@deepseek-ai/dsh-auxiliary-model")])
      .then(([llm, aux]) => ({ llm, aux }))
      .catch((error) => {
        auxModulesPromise = undefined;
        throw error;
      });
  }
  return auxModulesPromise;
}

function getAuxSlot(runtime) {
  if (runtime.auxSlotPromise) return runtime.auxSlotPromise;
  runtime.auxSlotPromise = (async () => {
    const mods = await loadAuxModules(runtime);
    const AuxiliaryModel = mods.aux?.AuxiliaryModel;
    if (!AuxiliaryModel || typeof AuxiliaryModel.bindSlot !== "function") return null;
    return AuxiliaryModel.bindSlot(
      runtime.ctx,
      {
        id: "notify-summary",
        defaultModel: "auxiliary",
        defaultEffort: "lowest",
        notice: "sessionLog",
        label: {
          en: "Notification summaries",
          zh: "通知摘要",
          ja: "通知の要約",
          de: "Benachrichtigungszusammenfassungen",
          es: "Resúmenes de notificaciones",
          fr: "Résumés de notifications",
          pt: "Resumos de notificações",
          ru: "Сводки уведомлений",
        },
      },
      "builtin",
    );
  })().catch((error) => {
    console.warn("[dsh-notify] 辅助模型摘要不可用，将使用截断回退: " + (error?.message ?? error));
    return null;
  });
  return runtime.auxSlotPromise;
}

async function summarizeText(runtime, rawText, { signal, agent } = {}) {
  const options = runtime.options;
  const mods = await loadAuxModules(runtime);
  const slot = await getAuxSlot(runtime);
  if (!slot) throw new Error("auxiliary model slot unavailable");
  const llm = runtime.ctx.get("llm");
  if (!llm || typeof llm.prepareCall !== "function") throw new Error("llm service unavailable");
  const createUserMessage = mods.llm?.createUserMessage;
  const BlockAssembler = mods.llm?.BlockAssembler;
  if (typeof createUserMessage !== "function" || typeof BlockAssembler !== "function") {
    throw new Error("dsh-llm exports unavailable");
  }
  let primary;
  try {
    const current = agent?.model?.current?.();
    if (current && typeof current.provider === "string" && typeof current.model === "string") {
      primary = { provider: current.provider, model: current.model };
    }
  } catch {
    primary = undefined;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("summary timeout")), options.summarizeTimeoutMs);
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  try {
    controller.signal.throwIfAborted();
    const { route, configure } = await slot.resolve(primary, controller.signal);
    const call = await llm.prepareCall({ ...route, maxTokens: options.summarizeMaxTokens }, controller.signal, configure);
    const input = rawText.length > 4000 ? rawText.slice(0, 4000) : rawText;
    const system =
      "你是桌面通知文案压缩助手。把用户给出的文本压缩成一条单行摘要，最多 " +
      options.bodyLimit +
      " 个字符。保留关键事实、数字和动作，不要添加引号、前缀或解释。";
    const messages = [
      createUserMessage({
        content: [{ type: "text", text: input }],
        source: { kind: "dsh-notify" },
      }),
    ];
    const generateOptions = {
      ...call.config,
      messages,
      system,
      ...(agent?.session?.id ? { sessionId: agent.session.id } : {}),
      purpose: "dsh-notify-summary",
      signal: controller.signal,
    };
    const assembler = new BlockAssembler();
    for await (const chunk of call.stream(generateOptions)) {
      controller.signal.throwIfAborted();
      assembler.push(chunk);
    }
    controller.signal.throwIfAborted();
    const finish = assembler.finish;
    if (!finish || finish.kind === "error" || finish.kind === "aborted") {
      throw new Error("summary finish: " + (finish?.kind ?? "unknown"));
    }
    const blocks = assembler.blocks();
    const text = blocks
      .filter((block) => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) throw new Error("empty summary");
    return text;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * 准备通知正文：短文本直接截断；长文本尝试辅助模型摘要；任何失败回退截断。
 */
async function prepareBody(runtime, { raw, fallback, sessionTitle, prefixTitle, signal, agent }) {
  const options = runtime.options;
  const cleaned = truncate(raw, 100000);
  let detail = "";
  if (cleaned) {
    if (options.summarizeLongText && cleaned.length > options.summarizeThreshold) {
      try {
        const summary = await summarizeText(runtime, cleaned, { signal, agent });
        detail = truncate(summary, options.bodyLimit);
      } catch (error) {
        if (!signal?.aborted) {
          console.warn("[dsh-notify] 长文本摘要失败，回退到截断: " + (error?.message ?? error));
        }
      }
    }
    if (!detail) detail = truncate(cleaned, options.bodyLimit);
  }
  if (!detail) detail = truncate(fallback, options.bodyLimit);
  return composeSessionBody(sessionTitle, detail, prefixTitle);
}

// ---------------------------------------------------------------------------
// 统一投递入口
// ---------------------------------------------------------------------------

async function deliverNotification(runtime, { title, body, urgency = "normal", sessionId, actions, tag, group }) {
  const options = runtime.options;
  console.log("[dsh-notify] " + title + ": " + body);
  if (process.platform === "win32") {
    return sendWindowsToast(runtime, { title, body, sessionId, actions, tag, group });
  }
  const lib = getNotifier();
  if (lib !== null) {
    try {
      lib.notify({ title, message: body, urgency, appName: options.appName }, (error) => {
        if (error) {
          console.error("[dsh-notify] node-notifier 发送失败，改用系统命令: " + (error.message ?? error));
          sendNative(options, title, body, urgency);
        }
      });
      return true;
    } catch (error) {
      console.error("[dsh-notify] node-notifier 发送异常，改用系统命令: " + String(error));
    }
  }
  sendNative(options, title, body, urgency);
  return true;
}

// ---------------------------------------------------------------------------
// Agent 自定义通知工具
// ---------------------------------------------------------------------------

function buildNotifyToolDefinition(runtime) {
  const options = runtime.options;
  return {
    name: typeof options.agentToolName === "string" && /^[a-z][a-z0-9_-]*$/.test(options.agentToolName) ? options.agentToolName : "notify_user",
    description:
      "Send a custom desktop notification to the user through the DSH system notification plugin. " +
      "Use it for milestones or results that deserve attention while the user is away. " +
      "The notification can include up to 5 custom buttons; button actions are 'view' (open this session in DSH), " +
      "'dismiss' (close the notification), or 'open_url' (open an http/https URL). " +
      "Long bodies may be summarized by the auxiliary model or truncated.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "Short notification title." },
        body: { type: "string", description: "Notification body text. Long text is summarized or truncated." },
        urgency: {
          type: "string",
          enum: ["low", "normal", "critical"],
          description: "Notification urgency (Linux/macOS); Windows ignores it.",
        },
        actions: {
          type: "array",
          description: "Optional custom buttons (max 5). Omit for the default [查看, 忽略]. Each button needs label and action.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              label: { type: "string", description: "Button label." },
              action: { type: "string", enum: ["view", "dismiss", "open_url"], description: "Button behavior." },
              url: { type: "string", description: "URL for action 'open_url' (http/https only)." },
            },
            required: ["label", "action"],
          },
        },
      },
      required: ["title", "body"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { sent: { type: "boolean" } },
        required: ["sent"],
      },
      render: (_args, value) => [
        { type: "text", text: value?.sent ? "已发送系统通知。" : "系统通知未能确认送达。" },
      ],
    },
    host: "independent",
    async execute(args, exec) {
      const title = truncate(typeof args?.title === "string" ? args.title : "", 80) || options.appName + " · 通知";
      const rawBody = typeof args?.body === "string" ? args.body : "";
      const urgency =
        args?.urgency === "low" || args?.urgency === "critical" || args?.urgency === "normal" ? args.urgency : "normal";
      const actions = Array.isArray(args?.actions) ? args.actions : undefined;
      const agent = exec?.agent;
      const sessionId = agent?.session?.id;
      const body = await prepareBody(runtime, {
        raw: rawBody,
        fallback: " ",
        sessionTitle: "",
        prefixTitle: false,
        signal: exec?.signal,
        agent,
      });
      const sent = await deliverNotification(runtime, { title, body, urgency, sessionId, actions });
      return { sent: Boolean(sent) };
    },
  };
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

  const runtime = {
    ctx,
    options,
    token: typeof options.actionToken === "string" && options.actionToken ? options.actionToken : randomBytes(16).toString("hex"),
    origin: null,
    auxSlotPromise: null,
  };

  if (process.platform === "win32") ensureAumid(runtime);
  installHostRoutes(runtime);
  if (options.summarizeLongText) void getAuxSlot(runtime);

  // 1) 增量记录每会话最近一轮的 turn/end 原因、用户消息与标题（0.4 无 session.events）。
  ctx.on("session/event", (session, event) => {
    try {
      observeSessionEvent(session, event);
    } catch (error) {
      console.error("[dsh-notify] session/event 处理失败: " + String(error));
    }
  });

  // 2) 记录阻塞等待的 pause id，用于通知 tag 与 agent/resumed 时移除通知。
  ctx.on("agent/paused", (payload) => {
    try {
      if (payload?.agent?.session) assignPauseTag(stateOf(payload.agent.session), payload.id);
    } catch (error) {
      console.error("[dsh-notify] agent/paused 处理失败: " + String(error));
    }
  });

  ctx.on("agent/resumed", (payload) => {
    try {
      const state = sessionStates.get(payload?.agent?.session);
      const tag = releasePauseTag(state, payload?.id);
      if (tag) removeWindowsToast(runtime, tag, TOAST_GROUP);
    } catch (error) {
      console.error("[dsh-notify] agent/resumed 处理失败: " + String(error));
    }
  });

  // 3) 任务完成 / 任务出错：agent 由 running 回到 idle（此刻 turn/end 已落盘）。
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
        const sessionTitle = sessionTitleOf(ctx, agent, state);
        const suffix = reason.kind === "max-tokens" ? "（达到输出上限）" : "";
        const noteTitle = options.appName + " · 任务完成" + suffix;
        void (async () => {
          try {
            const body = await prepareBody(runtime, {
              raw: state?.lastUserText ?? "",
              fallback: sessionTitle ? "" : "会话已完成",
              sessionTitle,
              prefixTitle: true,
              agent,
            });
            await deliverNotification(runtime, {
              title: noteTitle,
              body,
              urgency: options.completeUrgency,
              sessionId: agent.session?.id,
            });
          } catch (error) {
            console.error("[dsh-notify] 任务完成通知发送失败: " + String(error));
          }
        })();
      } else if (reason.kind === "error") {
        if (!options.notifyOnError) return;
        const sessionTitle = sessionTitleOf(ctx, agent, state);
        const noteTitle = options.appName + " · 任务出错";
        void (async () => {
          try {
            const body = await prepareBody(runtime, {
              raw: errorText(reason),
              fallback: "agent 运行出错",
              sessionTitle,
              prefixTitle: true,
              agent,
            });
            await deliverNotification(runtime, {
              title: noteTitle,
              body,
              urgency: options.errorUrgency,
              sessionId: agent.session?.id,
            });
          } catch (error) {
            console.error("[dsh-notify] 任务出错通知发送失败: " + String(error));
          }
        })();
      }
      // kind === "aborted"（用户取消）、"blocked"、"interrupted"、"forked" 不通知。
    } catch (error) {
      console.error("[dsh-notify] agent/status 处理失败: " + String(error));
    }
  });

  // 4) 阻塞提问：user-questions/request 在问题真正进入等待时触发（原生与 PTC 调用都会走这里）。
  //    prepend + global 确保先于 Web UI 的应答转发器执行；立即 next() 不阻塞提问 UI，再异步发送通知。
  ctx.on(
    "user-questions/request",
    (request, next) => {
      const result = next();
      try {
        if (options.notifyOnQuestion && isRootAgent(request?.agent, options)) {
          const agent = request.agent;
          const state = sessionStates.get(agent.session);
          const sessionId = agent.session?.id;
          const signal = request.signal;
          const tag = takePauseTag(state);
          const sessionTitle = sessionTitleOf(ctx, agent, state);
          const noteTitle = options.appName + " · 需要你回答";
          void (async () => {
            try {
              if (signal?.aborted) return;
              const body = await prepareBody(runtime, {
                raw: questionTextRaw(request),
                fallback: "agent 正在等待你的回答",
                sessionTitle,
                prefixTitle: true,
                signal,
                agent,
              });
              if (signal?.aborted) return;
              await deliverNotification(runtime, {
                title: noteTitle,
                body,
                urgency: options.blockingUrgency,
                sessionId,
                tag,
                group: tag ? TOAST_GROUP : undefined,
              });
            } catch (error) {
              console.error("[dsh-notify] 提问通知发送失败: " + String(error));
            }
          })();
        }
      } catch (error) {
        console.error("[dsh-notify] user-questions/request 处理失败: " + String(error));
      }
      return result;
    },
    { prepend: true, global: true },
  );

  // 5) 等待审批：工具派发被审批环节挂起。
  //    同样 prepend + global 先于 Web UI 的应答转发器执行；立即 next() 保持审批链，再异步发送通知。
  ctx.on(
    "approval/request",
    (req, next) => {
      const result = next();
      try {
        if (options.notifyOnApproval && isRootAgent(req?.agent, options)) {
          const agent = req.agent;
          const state = sessionStates.get(agent.session);
          const sessionId = agent.session?.id;
          const signal = req.signal;
          const tag = takePauseTag(state);
          const sessionTitle = sessionTitleOf(ctx, agent, state);
          const noteTitle = options.appName + " · 等待审批";
          void (async () => {
            try {
              if (signal?.aborted) return;
              const reasonText = approvalRaw(req);
              const body = await prepareBody(runtime, {
                raw: reasonText ? (req?.toolName ? "[" + req.toolName + "] " : "") + reasonText : "",
                fallback: approvalFallback(req),
                sessionTitle,
                prefixTitle: true,
                signal,
                agent,
              });
              if (signal?.aborted) return;
              await deliverNotification(runtime, {
                title: noteTitle,
                body,
                urgency: options.blockingUrgency,
                sessionId,
                tag,
                group: tag ? TOAST_GROUP : undefined,
              });
            } catch (error) {
              console.error("[dsh-notify] 审批通知发送失败: " + String(error));
            }
          })();
        }
      } catch (error) {
        console.error("[dsh-notify] approval/request 处理失败: " + String(error));
      }
      return result;
    },
    { prepend: true, global: true },
  );

  // 6) Agent 自定义通知工具：notify_user（可通过 config 改名/关闭）。
  if (options.enableAgentTool) {
    ctx.inject(["tools"], (toolsCtx) => {
      toolsCtx.effect(() => toolsCtx.tools.register(buildNotifyToolDefinition(runtime)), "dsh-notify agent tool");
    });
  }

  // 7) 测试命令：/dsh-notify-test —— 手动验证通知链路。
  //    用 ctx.inject 让命令注册成为可选：没有 commands 服务的 profile 仍能挂载通知。
  ctx.inject(["commands"], (cmdCtx) => {
    cmdCtx.effect(function* () {
      yield cmdCtx.commands.register({
        name: "dsh-notify-test",
        description: "发送一条 dsh-notify 测试系统通知",
        handler: (invocation) => {
          void deliverNotification(runtime, {
            title: options.appName + " · 测试通知",
            body: "dsh-notify 插件工作正常",
            urgency: "normal",
            sessionId: invocation?.agent?.session?.id,
          });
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
      ", summarizeLongText=" +
      options.summarizeLongText +
      ", agentTool=" +
      (options.enableAgentTool ? "on" : "off") +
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
  questionTextRaw,
  questionText,
  errorText,
  approvalRaw,
  approvalText,
  composeSessionBody,
  observeSessionEvent,
  isRootAgent,
  sessionStates,
  assignPauseTag,
  takePauseTag,
  releasePauseTag,
  cleanXmlText,
  xmlEscape,
  buildToastXml,
  resolveToastActions,
  buildViewUri,
  prepareBody,
  summarizeText,
  buildNotifyToolDefinition,
  sendWindowsToast,
  removeWindowsToast,
  WINDOWS_TOAST_SCRIPT: WINDOWS_TOAST_SCRIPT,
};
