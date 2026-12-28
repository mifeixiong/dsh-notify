/**
 * dsh-notify client half: polls the host for notification-button commands and
 * opens the requested Session in the already-running DSH page.
 */
(function () {
  const loader = globalThis.window?.__ModuleLoader__ ?? globalThis.__ModuleLoader__;
  if (!loader || typeof loader.load !== 'function') return;

  const PENDING_URL = '/dsh-notify/pending';
  const POLL_INTERVAL_MS = 800;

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

          const poll = () => {
            if (state.disposed || state.inflight) return;
            const fetchFn = globalThis.fetch;
            if (typeof fetchFn !== 'function') return;
            state.inflight = true;
            let request;
            try {
              request = fetchFn.call(globalThis, PENDING_URL, { cache: 'no-store' });
            } catch {
              state.inflight = false;
              return;
            }
            Promise.resolve(request)
              .then((response) => (isOk(response) ? response.json() : undefined))
              .then((payload) => {
                if (state.disposed) return;
                handleCommands(payload);
              })
              .catch(() => {
                // Network, HTTP, and JSON failures are retried on the next poll.
              })
              .finally(() => {
                state.inflight = false;
              });
          };

          const clearTimer = () => {
            if (state.timer !== null) {
              globalThis.clearTimeout(state.timer);
              state.timer = null;
            }
          };

          const schedule = () => {
            if (state.disposed) return;
            clearTimer();
            state.timer = globalThis.setTimeout(() => {
              state.timer = null;
              poll();
              schedule();
            }, POLL_INTERVAL_MS);
          };

          const start = () => {
            poll();
            schedule();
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
