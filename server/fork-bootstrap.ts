import type { Express, RequestHandler } from 'express';

import {
  agentMcpRouter,
  agentRouter,
  agentWorker,
  ASSISTANT_MCP_ENDPOINT_PATH,
  registerPersonalAgentRuntime,
} from '@/modules/personal-agent/index.js';
import {
  closeScheduleDispatcher,
  createSchedulesRouter,
  startScheduleDispatcher,
} from '@/modules/schedules/index.js';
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
  // Session automation authenticates a per-user UI API key, independently of the legacy API_KEY gate.
  app.use('/api/session-control/v1/schedules', createSchedulesRouter());
  registerPersonalAgentRuntime();
  app.use(ASSISTANT_MCP_ENDPOINT_PATH, parsePublicBody, agentMcpRouter());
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
  app.use('/api/schedules', authenticateToken, parseAuthenticatedBody, createSchedulesRouter(true));
  app.use('/api/personal-agent', authenticateToken, parseAuthenticatedBody, agentRouter());
}

/**
 * Runs pre-listen fork initialization: reconciles managed browser MCP entries
 * and keeps live chat execution closed until restart recovery finishes.
 * Consumed by `server/index.ts`.
 */
export async function prepareForkServices(reconcileBrowserMcp: () => Promise<void>): Promise<void> {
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
  startScheduleDispatcher();
  agentWorker.start();
  return true;
}

type ForkShutdownHooks = {
  setAcceptingRuns: (accepting: boolean) => void;
  closeSubmissionDispatcher: () => void;
  closeScheduleDispatcher: () => void;
  stopAgentWorkerScheduling: () => void;
  stopSessionsForRestart: (runtime: ProviderRuntimeGateway) => Promise<void>;
  closeAgentWorker: () => Promise<void>;
  agentWorkerCloseTimeoutMs?: number;
};

/**
 * Stops fork background dispatchers, snapshots and aborts active provider runs
 * for restart recovery, and drains the Personal Agent worker under a bounded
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
    closeScheduleDispatcher,
    stopAgentWorkerScheduling: () => agentWorker.stopScheduling(),
    stopSessionsForRestart,
    closeAgentWorker: () => agentWorker.close(),
    agentWorkerCloseTimeoutMs: DEFAULT_AGENT_WORKER_CLOSE_TIMEOUT_MS,
    ...overrides,
  };

  hooks.setAcceptingRuns(false);
  hooks.closeSubmissionDispatcher();
  hooks.closeScheduleDispatcher();
  hooks.stopAgentWorkerScheduling();

  // Snapshot restart candidates and abort active provider turns BEFORE waiting
  // on agentWorker.close(), whose in-flight runs only settle once aborted.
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
          console.warn(`[Assistant] Worker close timed out after ${timeoutMs}ms; continuing shutdown`);
          resolve();
        }, timeoutMs);
        timeout.unref();
      }),
    ]);
  } catch (error) {
    console.error('[Assistant] Worker close failed during shutdown', error);
  } finally {
    clearTimeout(timeout);
  }
}
