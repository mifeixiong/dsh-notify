import test from "node:test";
import assert from "node:assert/strict";
import { apply, __testing } from "../index.js";

const {
  truncate,
  contentText,
  questionText,
  errorText,
  approvalText,
  observeSessionEvent,
  isRootAgent,
  sessionStates,
} = __testing;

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
});

test("errorText reads structured LlmFailure", () => {
  assert.equal(errorText({ error: { message: "rate limited", code: "RATE_LIMIT" } }), "rate limited");
  assert.equal(errorText({ error: { code: "UNKNOWN" } }), "UNKNOWN");
  assert.equal(errorText({ error: "plain" }), "plain");
  assert.equal(errorText({}), "");
});

test("approvalText prefers reason, then localized displayReason, then tool name", () => {
  assert.equal(approvalText({ reason: "需要写入文件", toolName: "write" }, 100), "需要写入文件");
  assert.equal(
    approvalText({ displayReason: { en: "write file", zh: "写入文件" }, toolName: "write" }, 100),
    "写入文件",
  );
  assert.equal(approvalText({ toolName: "bash" }, 100), "工具 bash 需要审批");
});

test("observeSessionEvent tracks turn/end and human user messages only", () => {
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
    type: "turn/end",
    data: { turn: 1, reason: { kind: "completed" } },
  });
  assert.equal(sessionStates.get(session).lastUserText, "第一句");
  assert.deepEqual(sessionStates.get(session).lastTurnReason, { kind: "completed" });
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

test("apply wires listeners and notifies on completed turn, error, question and approval", () => {
  const handlers = new Map();
  const listenerOptions = new Map();
  const registeredCommands = [];
  const ctx = {
    on(name, fn, options) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      listenerOptions.set(name, options);
    },
    inject(deps, cb) {
      assert.deepEqual(deps, ["commands"]);
      cb({
        effect(fn) {
          const gen = fn();
          gen.next();
        },
        commands: {
          register(def) {
            registeredCommands.push(def);
            return () => {};
          },
        },
      });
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
      bodyLimit: 50,
    });
    const root = { id: "root-1", session: { header: {} } };
    const sub = { id: "sub-1", session: { header: { origin: "subagent", delegationDepth: 1 } } };
    const emit = (name, ...args) => {
      for (const fn of handlers.get(name) ?? []) fn(...args);
    };

    // completed
    emit("session/event", root.session, {
      type: "user/message",
      data: { content: [{ type: "text", text: "帮我检查构建" }], source: { kind: "user" } },
    });
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    });
    emit("agent/status", { agent: root, status: "running" });
    emit("agent/status", { agent: root, status: "idle" });
    assert.ok(logs.some((l) => l.includes("任务完成") && l.includes("帮我检查构建")));

    // error
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 2, reason: { kind: "error", error: { message: "boom", code: "UNKNOWN" } } },
    });
    emit("agent/status", { agent: root, status: "idle" });
    assert.ok(logs.some((l) => l.includes("任务出错") && l.includes("boom")));

    // subagent stays silent
    emit("session/event", sub.session, {
      type: "turn/end",
      data: { turn: 1, reason: { kind: "completed" } },
    });
    const before = logs.length;
    emit("agent/status", { agent: sub, status: "idle" });
    assert.equal(logs.length, before);

    // aborted stays silent
    emit("session/event", root.session, {
      type: "turn/end",
      data: { turn: 3, reason: { kind: "aborted", reason: { kind: "user" } } },
    });
    const beforeAbort = logs.length;
    emit("agent/status", { agent: root, status: "idle" });
    assert.equal(logs.length, beforeAbort);

    // question: user-questions/request waterfall passes through next()
    let nextCalled = 0;
    const questionRequest = {
      agent: root,
      questions: [{ question: "要继续吗？" }],
    };
    emit("user-questions/request", questionRequest, () => {
      nextCalled++;
      return Promise.resolve();
    });
    assert.equal(nextCalled, 1);
    assert.deepEqual(listenerOptions.get("user-questions/request"), { prepend: true, global: true });
    assert.ok(logs.some((l) => l.includes("需要你回答") && l.includes("要继续吗？")));

    // approval: waterfall passes through next()
    let approvalNext = 0;
    emit("approval/request", { agent: root, toolName: "write", reason: "写入文件" }, () => {
      approvalNext++;
      return Promise.resolve();
    });
    assert.equal(approvalNext, 1);
    assert.deepEqual(listenerOptions.get("approval/request"), { prepend: true, global: true });
    assert.ok(logs.some((l) => l.includes("等待审批") && l.includes("写入文件")));

    // test command registered
    assert.equal(registeredCommands.length, 1);
    assert.equal(registeredCommands[0].name, "dsh-notify-test");
    const result = registeredCommands[0].handler({});
    assert.equal(result.kind, "success");
  } finally {
    console.log = originalLog;
  }
});
