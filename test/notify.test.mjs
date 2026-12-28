import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { apply, __testing } from "../index.js";

const {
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
  buildToastXml,
  resolveToastActions,
  buildViewUri,
  prepareBody,
  summarizeText,
  buildNotifyToolDefinition,
  WINDOWS_TOAST_SCRIPT,
} = __testing;

function makeRuntime(overrides = {}) {
  const options = {
    appName: "DeepSeek Harness",
    bodyLimit: 50,
    summarizeLongText: false,
    summarizeThreshold: 180,
    summarizeTimeoutMs: 100,
    summarizeMaxTokens: 32,
    viewLabel: "查看",
    dismissLabel: "忽略",
    actionProtocol: "dsh-notify",
    ...overrides,
  };
  const ctx = {
    get() {
      return undefined;
    },
  };
  return { ctx, options, token: "tok", origin: "http://127.0.0.1:65222", auxSlotPromise: null };
}

test("truncate compresses whitespace and cuts with ellipsis", () => {
  assert.equal(truncate("  a\n\tb  ", 10), "a b");
  assert.equal(truncate("abcdefghij", 5), "abcd…");
  assert.equal(truncate(undefined, 5), "");
});

test("contentText extracts text blocks only", () => {
  assert.equal(contentText("hello"), "hello");
  assert.equal(
    contentText([
      { type: "text", text: "line 1" },
      { type: "image", attachment: {} },
      { type: "text", text: "line 2" },
    ]),
    "line 1 line 2",
  );
  assert.equal(contentText(null), "");
});

test("questionText joins question or header texts", () => {
  assert.equal(
    questionText({ questions: [{ question: "选哪个？", header: "选择" }, { header: "继续吗" }] }),
    "选哪个？ / 继续吗",
  );
  assert.equal(questionText({ questions: [] }), "");
  assert.equal(questionText(null), "");
  assert.equal(questionTextRaw({ questions: [{ question: "a".repeat(200) }] }).length, 200);
  assert.equal(questionText({ questions: [{ question: "a".repeat(200) }] }).length, 120);
  assert.equal(
    questionTextRaw({ questions: [{ question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }] }),
    "选哪个？（选项：A / B）",
  );
});

test("errorText reads structured LlmFailure", () => {
  assert.equal(errorText({ error: { message: "rate limited", code: "RATE_LIMIT" } }), "rate limited");
  assert.equal(errorText({ error: { code: "UNKNOWN" } }), "UNKNOWN");
  assert.equal(errorText({ error: "plain" }), "plain");
  assert.equal(errorText({}), "");
});

test("approvalRaw prefers reason, then localized displayReason", () => {
  assert.equal(approvalRaw({ reason: "需要写入文件", toolName: "write" }), "需要写入文件");
  assert.equal(
    approvalRaw({ displayReason: { en: "write file", zh: "写入文件" }, toolName: "write" }),
    "写入文件",
  );
  assert.equal(approvalRaw({ toolName: "bash" }), "");
  assert.equal(approvalText({ toolName: "bash" }, 100), "工具 bash 需要审批");
});

test("composeSessionBody shows session title and never session id", () => {
  assert.equal(composeSessionBody("修复构建", "检查测试", true), "「修复构建」检查测试");
  assert.equal(composeSessionBody("修复构建", "", true), "修复构建");
  assert.equal(composeSessionBody("", "检查测试", true), "检查测试");
  assert.equal(composeSessionBody("修复构建", "检查测试", false), "检查测试");
  assert.equal(composeSessionBody("", "会话已完成", true), "会话已完成");
});

test("observeSessionEvent tracks turn/end, human user messages and session title", () => {
  const session = {};
  observeSessionEvent(session, {
    type: "user/message",
    data: { content: [{ type: "text", text: "第一句" }], source: { kind: "user" } },
  });
  observeSessionEvent(session, {
    type: "user/message",
    data: { content: [{ type: "text", text: "注入的上下文" }], source: { kind: "skill" } },
  });
  observeSessionEvent(session, {
    type: "session/title",
    data: { title: "修复构建" },
  });
  observeSessionEvent(session, {
    type: "turn/end",
    data: { turn: 1, reason: { kind: "completed" } },
  });
  const state = sessionStates.get(session);
  assert.equal(state.lastUserText, "第一句");
  assert.equal(state.sessionTitle, "修复构建");
  assert.deepEqual(state.lastTurnReason, { kind: "completed" });
});

test("pause tags are assigned, consumed once, and released by pause id", () => {
  const state = { pauses: [], pauseSeq: 0 };
  assignPauseTag(state, "pause-1");
  assignPauseTag(state, "pause-2");
  const first = takePauseTag(state);
  const second = takePauseTag(state);
  assert.equal(first, "p1");
  assert.equal(second, "p2");
  assert.equal(takePauseTag(state), undefined);
  assert.equal(releasePauseTag(state, "pause-1"), "p1");
  assert.equal(releasePauseTag(state, "pause-2"), "p2");
  assert.equal(releasePauseTag(state, "missing"), undefined);
});

test("isRootAgent detects subagent sessions without agents.roots()", () => {
  const root = { session: { header: {} } };
  const subByOrigin = { session: { header: { origin: "subagent", delegationDepth: 1 } } };
  const subByDepth = { session: { header: { delegationDepth: 2 } } };
  const side = { session: { header: { origin: "side" } } };
  const options = { rootsOnly: true };
  assert.equal(isRootAgent(root, options), true);
  assert.equal(isRootAgent(subByOrigin, options), false);
  assert.equal(isRootAgent(subByDepth, options), false);
  assert.equal(isRootAgent(side, options), true);
  assert.equal(isRootAgent(undefined, options), false);
  assert.equal(isRootAgent(subByOrigin, { rootsOnly: false }), true);
  assert.equal(isRootAgent(undefined, { rootsOnly: false }), true);
});

test("Windows toast XML includes launch, buttons and escaped content", () => {
  const runtime = makeRuntime();
  const view = buildViewUri(runtime, "session-1");
  assert.match(view, /^dsh-notify:\/\/view\?/);
  assert.match(view, /session=session-1/);
  assert.match(view, /token=tok/);
  assert.match(view, /origin=http%3A%2F%2F127\.0\.0\.1%3A65222/);

  const actions = resolveToastActions(runtime, "session-1", [
    { label: "重试", action: "view" },
    { label: "文档", action: "open_url", url: "https://example.com/doc" },
    { label: "忽略", action: "dismiss" },
  ]);
  assert.equal(actions.length, 3);
  assert.equal(actions[0].activationType, "protocol");
  assert.equal(actions[1].arguments, "https://example.com/doc");
  assert.equal(actions[2].activationType, "system");
  assert.equal(actions[2].arguments, "dismiss");

  const xml = buildToastXml({
    title: "DeepSeek Harness · 任务完成",
    body: "「修复 <构建>」检查 & 测试",
    launch: view,
    actions,
  });
  assert.match(xml, /<toast launch="dsh-notify:\/\/view\?/);
  assert.match(xml, /activationType="protocol"/);
  assert.match(xml, /<action content="忽略" arguments="dismiss" activationType="system"\/>/);
  assert.match(xml, /修复 &lt;构建&gt;/);
  assert.match(xml, /检查 &amp; 测试/);
  assert.equal(cleanXmlText("a\u0001b", "x"), "ab");
  assert.ok(WINDOWS_TOAST_SCRIPT.includes("DSH_NOTIFY_XML_B64"));
});

test("default actions are 查看 and 忽略; invalid custom actions fall back", () => {
  const runtime = makeRuntime();
  const defaults = resolveToastActions(runtime, "s1", undefined);
  assert.deepEqual(defaults.map((a) => a.label), ["查看", "忽略"]);
  assert.equal(defaults[0].activationType, "protocol");
  assert.equal(defaults[1].activationType, "system");
  const fallback = resolveToastActions(runtime, "s1", [{ label: "坏", action: "open_url", url: "javascript:alert(1)" }]);
  assert.deepEqual(fallback.map((a) => a.label), ["查看", "忽略"]);
});

test("buildViewUri falls back to dsh://open without a host origin", () => {
  const runtime = makeRuntime();
  runtime.origin = null;
  assert.equal(buildViewUri(runtime, "s1"), "dsh://open");
});

test("prepareBody truncates short text and falls back when the auxiliary model is unavailable", async () => {
  const runtime = makeRuntime({ bodyLimit: 20, summarizeThreshold: 10, summarizeLongText: true });
  const shortBody = await prepareBody(runtime, {
    raw: "短文本",
    fallback: "x",
    sessionTitle: "标题",
    prefixTitle: true,
  });
  assert.equal(shortBody, "「标题」短文本");

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const longBody = await prepareBody(runtime, {
      raw: "a".repeat(100),
      fallback: "x",
      sessionTitle: "",
      prefixTitle: true,
    });
    assert.ok(longBody.length <= 20);
    assert.ok(longBody.endsWith("…"));
    assert.ok(warnings.some((line) => line.includes("回退到截断")));
  } finally {
    console.warn = originalWarn;
  }
});

test("notify_user tool definition exposes title, body, urgency and custom actions", () => {
  const runtime = makeRuntime();
  const tool = buildNotifyToolDefinition(runtime);
  assert.equal(tool.name, "notify_user");
  assert.equal(tool.host, "independent");
  assert.deepEqual(tool.parameters.required, ["title", "body"]);
  assert.deepEqual(tool.parameters.properties.actions.items.properties.action.enum, ["view", "dismiss", "open_url"]);
  assert.ok(tool.description.includes("custom buttons"));
  const rendered = tool.output.render({}, { sent: true });
  assert.equal(rendered[0].text, "已发送系统通知。");
});

test("apply wires listeners, host routes, agent tool and command", async () => {
  const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };
  const handlers = new Map();
  const listenerOptions = new Map();
  const registeredCommands = [];
  const registeredTools = [];
  const routes = [];
  const fakeWebServer = {
    getOrigin: () => "http://127.0.0.1:65222",
    register(route) {
      routes.push(route);
      return () => {};
    },
  };
  const fakeScope = {
    effect(fn) {
      const gen = fn();
      if (gen && typeof gen.next === "function") gen.next();
      return () => {};
    },
    webServer: fakeWebServer,
    commands: {
      register(def) {
        registeredCommands.push(def);
        return () => {};
      },
    },
    tools: {
      register(def) {
        registeredTools.push(def);
        return () => {};
      },
    },
  };
  const ctx = {
    on(name, fn, options) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      listenerOptions.set(name, options);
    },
    inject(deps, cb) {
      cb(fakeScope);
    },
    get() {
      return undefined;
    },
  };
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    apply(ctx, {
      notifyOnComplete: true,
      notifyOnError: true,
      notifyOnQuestion: true,
      notifyOnApproval: true,
      summarizeLongText: false,
      bodyLimit: 50,
      actionToken: "tok",
    });
    const root = { id: "root-1", session: { id: "root-1", header: {} } };
    const sub = { id: "sub-1", session: { id: "sub-1", header: { origin: "subagent", delegationDepth: 1 } } };
    const emit = (name, ...args) => {
      for (const fn of handlers.get(name) ?? []) fn(...args);
    };

    // completed
    emit("session/event", root.session, {
      type: "user/message",
      data: { content: [{ type: "text", text: "帮我检查构建" }], source: { kind: "user" } },
    });
    emit("session/event", root.session, { type: "session/title", data: { title: "构建检查" } });
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    });
    emit("agent/status", { agent: root, status: "running" });
    emit("agent/status", { agent: root, status: "idle" });
    await flush();
    assert.ok(logs.some((l) => l.includes("任务完成") && l.includes("「构建检查」帮我检查构建")));
    assert.ok(!logs.some((l) => l.includes("root-1")));

    // error
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 2, reason: { kind: "error", error: { message: "boom", code: "UNKNOWN" } } },
    });
    emit("agent/status", { agent: root, status: "idle" });
    await flush();
    assert.ok(logs.some((l) => l.includes("任务出错") && l.includes("boom")));

    // subagent stays silent
    emit("session/event", sub.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    });
    const before = logs.length;
    emit("agent/status", { agent: sub, status: "idle" });
    await flush();
    assert.equal(logs.length, before);

    // aborted stays silent
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 3, reason: { kind: "aborted", reason: { kind: "user" } } },
    });
    const beforeAbort = logs.length;
    emit("agent/status", { agent: root, status: "idle" });
    await flush();
    assert.equal(logs.length, beforeAbort);

    // question: waterfall passes through next() immediately and uses prepend+global
    let nextCalled = 0;
    const questionRequest = {
      agent: root,
      questions: [{ question: "要继续吗？" }],
    };
    emit("user-questions/request", questionRequest, () => {
      nextCalled++;
      return Promise.resolve({ answers: [] });
    });
    assert.equal(nextCalled, 1);
    await flush();
    assert.deepEqual(listenerOptions.get("user-questions/request"), { prepend: true, global: true });

    // approval: waterfall passes through next() immediately and uses prepend+global
    let approvalNext = 0;
    emit("approval/request", { agent: root, toolName: "write", reason: "写入文件" }, () => {
      approvalNext++;
      return Promise.resolve("unavailable");
    });
    assert.equal(approvalNext, 1);
    await flush();
    assert.deepEqual(listenerOptions.get("approval/request"), { prepend: true, global: true });

    // host routes, agent tool and test command registered
    assert.ok(routes.some((r) => r.path === "/dsh-notify/activate" && r.auth === "anonymous"));
    assert.ok(routes.some((r) => r.path === "/dsh-notify/pending" && r.auth === "required"));
    assert.equal(registeredTools.length, 1);
    assert.equal(registeredTools[0].name, "notify_user");
    assert.equal(registeredCommands.length, 1);
    assert.equal(registeredCommands[0].name, "dsh-notify-test");
    const result = registeredCommands[0].handler({});
    assert.equal(result.kind, "success");
    await flush();
    assert.ok(logs.some((l) => l.includes("需要你回答") && l.includes("要继续吗？")));
    assert.ok(logs.some((l) => l.includes("等待审批") && l.includes("写入文件")));

    // host activation route records a pending view command; pending route consumes it once
    const makeReq = (method, body, remoteAddress = "127.0.0.1") => {
      const req = Readable.from(body ? [Buffer.from(body)] : []);
      req.method = method;
      req.socket = { remoteAddress };
      return req;
    };
    const makeRes = () => ({ status: 0, body: "", writeHead(status) { this.status = status; }, end(body) { this.body = body || ""; } });
    const activate = routes.find((r) => r.path === "/dsh-notify/activate").handler;
    const pendingRoute = routes.find((r) => r.path === "/dsh-notify/pending").handler;
    const activateRes = makeRes();
    await activate(makeReq("POST", JSON.stringify({ token: "tok", sessionId: "session-9" })), activateRes);
    assert.equal(activateRes.status, 200);
    const pendingRes = makeRes();
    pendingRoute(makeReq("GET"), pendingRes);
    assert.deepEqual(JSON.parse(pendingRes.body).commands.map((c) => c.sessionId), ["session-9"]);
    const pendingRes2 = makeRes();
    pendingRoute(makeReq("GET"), pendingRes2);
    assert.deepEqual(JSON.parse(pendingRes2.body).commands, []);
    const badTokenRes = makeRes();
    await activate(makeReq("POST", JSON.stringify({ token: "wrong", sessionId: "session-9" })), badTokenRes);
    assert.equal(badTokenRes.status, 403);

    // long-poll: an empty pending request waits until activation resolves it
    const longReq = makeReq("GET");
    longReq.url = "/dsh-notify/pending?wait=5000";
    const longRes = makeRes();
    pendingRoute(longReq, longRes);
    assert.equal(longRes.status, 0);
    const activateRes2 = makeRes();
    await activate(makeReq("POST", JSON.stringify({ token: "tok", sessionId: "session-10" })), activateRes2);
    assert.equal(activateRes2.status, 200);
    assert.deepEqual(JSON.parse(longRes.body).commands.map((c) => c.sessionId), ["session-10"]);
  } finally {
    console.log = originalLog;
  }
});
test("prepareBody uses auxiliary model summary for long text", async () => {
  const runtime = makeRuntime({ bodyLimit: 30, summarizeThreshold: 10, summarizeLongText: true });
  const fakeSlot = {
    resolve: async () => ({ route: { provider: "p", model: "m" }, configure: (controls) => controls }),
  };
  runtime.auxSlotPromise = Promise.resolve(fakeSlot);
  runtime.auxModules = {
    aux: { AuxiliaryModel: { bindSlot: () => fakeSlot } },
    llm: {
      createUserMessage: (value) => value,
      BlockAssembler: class {
        constructor() {
          this._blocks = [];
          this.finish = { kind: "stop" };
        }
        push(chunk) {
          this._blocks.push({ type: "text", text: chunk });
        }
        blocks() {
          return this._blocks;
        }
      },
    },
  };
  runtime.ctx.get = (serviceName) => {
    if (serviceName !== "llm") return undefined;
    return {
      prepareCall: async (route) => ({
        config: { provider: route.provider, model: route.model },
        stream: async function* () {
          yield "摘要结果";
        },
      }),
    };
  };
  const body = await prepareBody(runtime, {
    raw: "a".repeat(100),
    fallback: "x",
    sessionTitle: "标题",
    prefixTitle: true,
    agent: { model: { current: () => ({ provider: "p", model: "m" }) }, session: { id: "s1" } },
  });
  assert.equal(body, "「标题」摘要结果");
});

test("summarizeText rejects on error finish and prepareBody falls back", async () => {
  const runtime = makeRuntime({ bodyLimit: 20, summarizeThreshold: 10, summarizeLongText: true });
  const fakeSlot = {
    resolve: async () => ({ route: { provider: "p", model: "m" }, configure: (controls) => controls }),
  };
  runtime.auxSlotPromise = Promise.resolve(fakeSlot);
  runtime.auxModules = {
    aux: { AuxiliaryModel: { bindSlot: () => fakeSlot } },
    llm: {
      createUserMessage: (value) => value,
      BlockAssembler: class {
        constructor() {
          this.finish = { kind: "error", failure: { message: "boom", code: "X" } };
        }
        push() {}
        blocks() {
          return [];
        }
      },
    },
  };
  runtime.ctx.get = (serviceName) =>
    serviceName === "llm"
      ? {
          prepareCall: async (route) => ({
            config: { provider: route.provider, model: route.model },
            stream: async function* () {
              yield "ignored";
            },
          }),
        }
      : undefined;
  await assert.rejects(() => summarizeText(runtime, "a".repeat(100), {}), /summary finish: error/);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const body = await prepareBody(runtime, { raw: "a".repeat(100), fallback: "x", sessionTitle: "", prefixTitle: true });
    assert.ok(body.length <= 20);
    assert.ok(body.endsWith("…"));
  } finally {
    console.warn = originalWarn;
  }
});

