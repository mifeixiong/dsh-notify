/**
 * dsh-notify client half: long-polls the host for notification-button commands
 * and opens the requested Session in the already-running DSH page.
 */
(function () {
  const loader = globalThis.window?.__ModuleLoader__ ?? globalThis.__ModuleLoader__;
  if (!loader || typeof loader.load !== 'function') return;

  const PENDING_URL = '/dsh-notify/pending';
  const LONG_POLL_MS = 15000;
  const RETRY_MS = 800;

  loader.load({
    id: 'dsh-notify',
    factory() {
      return {
        inject: ['uiWorkspace'],
        apply(ctx) {
          const state = {
            disposed: false,
            inflight: false,
            timer: null,
            controller: null,
            document: null,
            onVisibilityChange: null,
          };

          const handleCommands = (payload) => {
            if (!payload || !Array.isArray(payload.commands)) return;
            const workspace = ctx.uiWorkspace;
            for (const command of payload.commands) {
              if (!command || command.action !== 'view') continue;
              const sessionId = command.sessionId;
              if (typeof sessionId !== 'string' || sessionId.trim() === '') continue;
              try {
                workspace?.openSession?.(sessionId);
              } catch {
                // A rejected navigation must not stop later commands or polling.
              }
            }
          };

          const isOk = (response) => {
            if (!response) return false;
            if (typeof response.ok === 'boolean') return response.ok;
            if (typeof response.status === 'number') return response.status >= 200 && response.status < 300;
            return true;
          };

          const clearTimer = () => {
            if (state.timer !== null) {
              globalThis.clearTimeout(state.timer);
              state.timer = null;
            }
          };

          const schedule = (delay) => {
            if (state.disposed) return;
            clearTimer();
            state.timer = globalThis.setTimeout(() => {
              state.timer = null;
              poll();
            }, delay);
          };

          const poll = () => {
            if (state.disposed || state.inflight) return;
            const fetchFn = globalThis.fetch;
            if (typeof fetchFn !== 'function') return;
            state.inflight = true;
            const startedAt = Date.now();
            let controller = null;
            try {
              if (typeof globalThis.AbortController === 'function') {
                controller = new globalThis.AbortController();
                state.controller = controller;
              }
            } catch {
              controller = null;
            }
            let request;
            try {
              const init = { cache: 'no-store' };
              init.cache = 'no-store';
              if (controller) init.signal = controller.signal;
              request = fetchFn.call(globalThis, PENDING_URL + '?wait=' + LONG_POLL_MS, init);
            } catch {
              state.inflight = false;
              schedule(RETRY_MS);
              return;
            }
            Promise.resolve(request)
              .then((response) => (isOk(response) ? response.json() : undefined))
              .then((payload) => {
                if (state.disposed) return;
                const commands = payload && Array.isArray(payload.commands) ? payload.commands : null;
                if (!commands) {
                  schedule(RETRY_MS);
                  return;
                }
                handleCommands(payload);
                if (commands.length > 0) {
                  schedule(0);
                  return;
                }
                // A host without long-poll support answers immediately; keep the old polling cadence.
                const elapsed = Date.now() - startedAt;
                schedule(elapsed < 1000 ? RETRY_MS : 50);
              })
              .catch(() => {
                if (!state.disposed) schedule(RETRY_MS);
              })
              .finally(() => {
                state.inflight = false;
                if (state.controller === controller) state.controller = null;
              });
          };

          const start = () => {
            poll();
            const doc = globalThis.document;
            if (doc && typeof doc.addEventListener === 'function') {
              state.document = doc;
              state.onVisibilityChange = () => {
                if (state.disposed) return;
                if (doc.visibilityState === 'visible') poll();
              };
              doc.addEventListener('visibilitychange', state.onVisibilityChange);
            }
          };

          const cleanup = () => {
            if (state.disposed) return;
            state.disposed = true;
            clearTimer();
            if (state.controller) {
              try {
                state.controller.abort();
              } catch {
                // Ignore abort failures during disposal.
              }
              state.controller = null;
            }
            if (
              state.document
              && state.onVisibilityChange
              && typeof state.document.removeEventListener === 'function'
            ) {
              state.document.removeEventListener('visibilitychange', state.onVisibilityChange);
            }
            state.document = null;
            state.onVisibilityChange = null;
          };

          ctx.effect(() => {
            start();
            return cleanup;
          });
        },
      };
    },
  });
})();
