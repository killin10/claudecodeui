import type { Express, RequestHandler } from 'express';

import {
  rozMcpRouter,
  rozReadRouter,
  rozRouter,
  rozWorker,
  ROZ_MCP_ENDPOINT_PATH,
  registerRozRuntime,
  prepareRozTools,
} from '@/modules/roz/index.js';
import {
  createSessionControlRouter,
  resumeSessionsAfterRestart,
  stopSessionsForRestart,
  submissionDispatcher,
} from '@/modules/session-control/index.js';
import { chatRunRegistry, type ProviderRuntimeGateway } from '@/modules/websocket/index.js';

const DEFAULT_AGENT_WORKER_CLOSE_TIMEOUT_MS = 5000;

/**
 * Mounts fork-only routes that authenticate via per-user API key or local MCP
 * token rather than the legacy global `API_KEY` middleware.
 * Consumed by `server/index.ts`.
 */
export function mountForkPublicRoutes(app: Express, parsePublicBody: RequestHandler[]): void {
  registerRozRuntime();
  app.use(ROZ_MCP_ENDPOINT_PATH, parsePublicBody, rozMcpRouter());
  // Session automation uses a per-user API key, independently of the legacy API_KEY gate.
  app.use('/api/roz-read/v1', rozReadRouter());
  app.use('/api/session-control/v1', createSessionControlRouter(submissionDispatcher));
}

/**
 * Mounts fork-only routes protected by browser JWT authentication.
 * Consumed by `server/index.ts`.
 */
export function mountForkAuthenticatedRoutes(
  app: Express,
  authenticateToken: RequestHandler,
  parseAuthenticatedBody: RequestHandler[],
): void {
  app.use('/api/roz', authenticateToken, parseAuthenticatedBody, rozRouter());
}

/**
 * Runs pre-listen fork initialization: reconciles managed browser MCP entries
 * and keeps live chat execution closed until restart recovery finishes.
 * Consumed by `server/index.ts`.
 */
export async function prepareForkServices(reconcileBrowserMcp: () => Promise<void>): Promise<void> {
  await prepareRozTools();
  await reconcileBrowserMcp().catch((error) => {
    console.error('[Browser] Could not refresh managed MCP registrations:', error);
  });
  chatRunRegistry.setAcceptingRuns(false);
}

/**
 * Completes restart recovery, opens chat run admission, and starts fork
 * background dispatchers. Returns `false` if shutdown began mid-startup.
 * Consumed by `server/index.ts`.
 */
export async function startForkServices(isShuttingDown: () => boolean): Promise<boolean> {
  if (isShuttingDown()) return false;
  await resumeSessionsAfterRestart();
  if (isShuttingDown()) return false;
  chatRunRegistry.setAcceptingRuns(true);
  submissionDispatcher.start();
  rozWorker.start();
  return true;
}

type ForkShutdownHooks = {
  setAcceptingRuns: (accepting: boolean) => void;
  closeSubmissionDispatcher: () => void;
  stopAgentWorkerScheduling: () => void;
  stopSessionsForRestart: (runtime: ProviderRuntimeGateway) => Promise<void>;
  closeAgentWorker: () => Promise<void>;
  agentWorkerCloseTimeoutMs?: number;
};

/**
 * Stops fork background dispatchers, snapshots and aborts active provider runs
 * for restart recovery, and drains the Roz worker under a bounded
 * timeout so a stuck or throwing worker can never block process shutdown.
 * Consumed by `server/index.ts` and shutdown unit tests.
 */
export async function shutdownForkServices(
  runtime: ProviderRuntimeGateway,
  overrides: Partial<ForkShutdownHooks> = {},
): Promise<void> {
  const hooks: ForkShutdownHooks = {
    setAcceptingRuns: (accepting) => chatRunRegistry.setAcceptingRuns(accepting),
    closeSubmissionDispatcher: () => submissionDispatcher.close(),
    stopAgentWorkerScheduling: () => rozWorker.stopScheduling(),
    stopSessionsForRestart,
    closeAgentWorker: () => rozWorker.close(),
    agentWorkerCloseTimeoutMs: DEFAULT_AGENT_WORKER_CLOSE_TIMEOUT_MS,
    ...overrides,
  };

  hooks.setAcceptingRuns(false);
  hooks.closeSubmissionDispatcher();
  hooks.stopAgentWorkerScheduling();

  // Snapshot restart candidates and abort active provider turns BEFORE waiting
  // on rozWorker.close(), whose in-flight runs only settle once aborted.
  try {
    await hooks.stopSessionsForRestart(runtime);
  } catch (error) {
    console.error('[SessionRestart] Could not prepare recovery', error);
  }

  const timeoutMs = hooks.agentWorkerCloseTimeoutMs ?? DEFAULT_AGENT_WORKER_CLOSE_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => hooks.closeAgentWorker()),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          console.warn(`[Roz] Worker close timed out after ${timeoutMs}ms; continuing shutdown`);
          resolve();
        }, timeoutMs);
        timeout.unref();
      }),
    ]);
  } catch (error) {
    console.error('[Roz] Worker close failed during shutdown', error);
  } finally {
    clearTimeout(timeout);
  }
}
