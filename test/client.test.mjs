import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.resolve(here, '..', 'client.js');
const source = readFileSync(clientPath, 'utf8');

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

function createDocument() {
  const listeners = new Map();
  return {
    visibilityState: 'visible',
    listeners,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
  };
}

function createSandbox(options = {}) {
  const timers = [];
  let nextTimerId = 1;
  const document = 'document' in options ? options.document : createDocument();
  const sandbox = {
    console,
    document,
    setTimeout(fn, ms) {
      const timer = { id: nextTimerId++, fn, ms, cleared: false, ran: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout(id) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
  };
  sandbox.AbortController = class {
    constructor() {
      this.signal = { aborted: false };
    }
    abort() {
      this.signal.aborted = true;
    }
  };
  if ('fetch' in options) sandbox.fetch = options.fetch;
  sandbox.window = {
    __ModuleLoader__: {
      load(definition) {
        sandbox.definition = definition;
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: clientPath });
  return { sandbox, timers, document };
}

function createContext() {
  const opened = [];
  let disposer = null;
  const ctx = {
    effect(fn) {
      const result = fn();
      if (typeof result === 'function') disposer = result;
      return () => result?.();
    },
    uiWorkspace: {
      openSession(sessionId) {
        opened.push(sessionId);
      },
    },
  };
  return { ctx, opened, dispose: () => disposer?.(), hasDisposer: () => typeof disposer === 'function' };
}

function jsonResponse(body, ok = true, status = ok ? 200 : 500) {
  return { ok, status, async json() { return body; } };
}

test('registers the dsh-notify client module with uiWorkspace injection', () => {
  const { sandbox } = createSandbox();
  assert.equal(sandbox.definition.id, 'dsh-notify');
  assert.equal(typeof sandbox.definition.factory, 'function');
  const plugin = sandbox.definition.factory(() => { throw new Error('no requires expected'); });
  assert.deepEqual(Array.from(plugin.inject), ['uiWorkspace']);
  assert.equal(typeof plugin.apply, 'function');
});

test('starts a long poll immediately and opens only valid view commands in order', async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({
      commands: [
        { action: 'view', sessionId: 'session-a', at: 1 },
        { action: 'dismiss', sessionId: 'session-unknown', at: 2 },
        { action: 'view', sessionId: '', at: 3 },
        { action: 'view', sessionId: '   ', at: 4 },
        { action: 'view', sessionId: 42, at: 5 },
        { action: 'view', sessionId: 'session-b', at: 6 },
        null,
      ],
    });
  };
  const { sandbox, timers } = createSandbox({ fetch });
  const { ctx, opened, hasDisposer, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  assert.equal(hasDisposer(), true);
  await flush();
  assert.deepEqual(opened, ['session-a', 'session-b']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/dsh-notify/pending?wait=15000');
  assert.equal(requests[0].init.cache, 'no-store');
  assert.ok(requests[0].init.signal);
  // After commands, the next long poll is scheduled immediately.
  const next = timers.find((timer) => !timer.cleared && !timer.ran);
  assert.ok(next);
  assert.equal(next.ms, 0);
  dispose();
});

test('empty response schedules a retry and next poll runs', async () => {
  let round = 0;
  const fetch = async () => {
    round += 1;
    return jsonResponse({ commands: round === 2 ? [{ action: 'view', sessionId: 'from-timer' }] : [] });
  };
  const { sandbox, timers } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  await flush();
  assert.equal(round, 1);
  const first = timers.find((timer) => !timer.cleared && !timer.ran);
  assert.ok(first);
  first.ran = true;
  first.fn();
  await flush();
  assert.equal(round, 2);
  assert.deepEqual(opened, ['from-timer']);
  dispose();
});

test('visibilitychange polls immediately only when the page becomes visible', async () => {
  const sessions = ['first', 'visible', 'hidden'];
  const fetch = async () => {
    const sessionId = sessions.shift();
    return jsonResponse({ commands: sessionId ? [{ action: 'view', sessionId }] : [] });
  };
  const { sandbox, document } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  await flush();
  assert.deepEqual(opened, ['first']);
  assert.equal(document.listeners.get('visibilitychange')?.size, 1);
  document.visibilityState = 'hidden';
  document.dispatch('visibilitychange');
  await flush();
  assert.deepEqual(opened, ['first']);
  document.visibilityState = 'visible';
  document.dispatch('visibilitychange');
  await flush();
  assert.deepEqual(opened, ['first', 'visible']);
  dispose();
});

test('dispose aborts an in-flight poll and removes the visibility listener', async () => {
  let lastInit = null;
  let resolveFetch;
  const fetch = (url, init) => {
    lastInit = init;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  const { sandbox, timers, document } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  assert.ok(lastInit);
  assert.equal(lastInit.signal.aborted, false);
  dispose();
  assert.equal(lastInit.signal.aborted, true);
  assert.equal(document.listeners.get('visibilitychange')?.size ?? 0, 0);
  assert.equal(timers.filter((item) => !item.cleared).length, 0);
  resolveFetch(jsonResponse({ commands: [{ action: 'view', sessionId: 'after-dispose' }] }));
  await flush();
  assert.deepEqual(opened, []);
  dispose();
});

test('dispose clears a scheduled timer', async () => {
  const fetch = async () => jsonResponse({ commands: [{ action: 'view', sessionId: 's-1' }] });
  const { sandbox, timers, document } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  await flush();
  const timer = timers.find((item) => !item.cleared);
  assert.ok(timer);
  dispose();
  assert.equal(timer.cleared, true);
  assert.equal(document.listeners.get('visibilitychange')?.size ?? 0, 0);
  assert.equal(timers.filter((item) => !item.cleared).length, 0);
  document.visibilityState = 'visible';
  document.dispatch('visibilitychange');
  for (const item of timers) {
    if (!item.ran) { item.ran = true; item.fn(); }
  }
  await flush();
  assert.deepEqual(opened, ['s-1']);
  dispose();
});

test('does not overlap requests and resumes after the in-flight request settles', async () => {
  const pending = [];
  const fetch = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    pending.push(resolve);
    return promise;
  };
  const { sandbox, document, timers } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  assert.equal(pending.length, 1);
  document.visibilityState = 'visible';
  document.dispatch('visibilitychange');
  assert.equal(pending.length, 1, 'visibility polls must skip while in flight');
  pending[0](jsonResponse({ commands: [{ action: 'view', sessionId: 'overlap' }] }));
  await flush();
  assert.deepEqual(opened, ['overlap']);
  const next = timers.find((item) => !item.cleared && !item.ran);
  assert.ok(next, 'a new timer is scheduled after the response');
  next.ran = true;
  next.fn();
  assert.equal(pending.length, 2, 'polling resumes once the in-flight request settles');
  pending[1](jsonResponse({ commands: [] }));
  await flush();
  dispose();
});

test('ignores fetch failures, non-2xx responses, and invalid JSON without stopping', async () => {
  const outcomes = [
    () => { throw new Error('sync fetch failure'); },
    () => Promise.reject(new Error('network down')),
    () => Promise.resolve(jsonResponse({ commands: [{ action: 'view', sessionId: 'ignored' }] }, false, 503)),
    () => Promise.resolve({ ok: true, status: 200, async json() { throw new SyntaxError('bad json'); } }),
    () => Promise.resolve({ ok: true, status: 200, async json() { return { commands: 'not-an-array' }; } }),
    () => Promise.resolve(jsonResponse({ commands: [{ action: 'view', sessionId: 'recovered' }] })),
  ];
  let calls = 0;
  const fetch = (...args) => {
    const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
    calls += 1;
    return outcome(...args);
  };
  const { sandbox, timers } = createSandbox({ fetch });
  const { ctx, opened, dispose } = createContext();
  sandbox.definition.factory(() => ({})).apply(ctx);
  for (let index = 1; index < outcomes.length; index += 1) {
    await flush();
    const timer = timers.find((item) => !item.cleared && !item.ran);
    assert.ok(timer, 'timer ' + index + ' should exist');
    timer.ran = true;
    timer.fn();
  }
  await flush();
  assert.equal(calls, outcomes.length);
  assert.deepEqual(opened, ['recovered']);
  assert.equal(timers.some((item) => !item.cleared && !item.ran), true);
  dispose();
});

test('openSession exceptions are contained and later commands still run', async () => {
  const opened = [];
  const fetch = async () => jsonResponse({
    commands: [
      { action: 'view', sessionId: 'boom' },
      { action: 'view', sessionId: 'after-boom' },
    ],
  });
  const { sandbox } = createSandbox({ fetch });
  let disposer = null;
  const ctx = {
    effect(fn) { disposer = fn(); },
    uiWorkspace: {
      openSession(sessionId) {
        if (sessionId === 'boom') throw new Error('cannot open');
        opened.push(sessionId);
      },
    },
  };
  sandbox.definition.factory(() => ({})).apply(ctx);
  await flush();
  assert.deepEqual(opened, ['after-boom']);
  disposer?.();
});

test('apply works without document or fetch and dispose is safe', async () => {
  const { sandbox } = createSandbox({ document: undefined });
  const { ctx, dispose, hasDisposer } = createContext();
  assert.doesNotThrow(() => sandbox.definition.factory(() => ({})).apply(ctx));
  assert.equal(hasDisposer(), true);
  await flush();
  assert.doesNotThrow(dispose);
  assert.doesNotThrow(dispose);
});