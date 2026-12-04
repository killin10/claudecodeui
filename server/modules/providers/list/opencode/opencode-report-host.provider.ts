import { startOpenCodeServer } from './opencode-server.provider.js';

let host: AbortController | undefined;
let lastNeeded = 0;
let retryAt = 0;

/** Keep native automations dispatchable after the last foreground host exits, including after service recovery. */
export function maintainOpenCodeBackgroundHost(needed: boolean, shutdown = false) {
  const now = Date.now();
  if (!needed) {
    // A tool receipt can close the last task while its native turn is still unwinding.
    if (shutdown || now - lastNeeded > 60000) host?.abort();
    return;
  }
  lastNeeded = now;
  if (host || now < retryAt) return;
  const controller = new AbortController();
  host = controller;
  void startOpenCodeServer(controller.signal)
    .then(({ server }) => server.closed)
    .catch(error => {
      if (!controller.signal.aborted) console.error('[OpenCode] Could not start background host', error);
    })
    .finally(() => {
      host = undefined;
      retryAt = Date.now() + 3000;
    });
}
