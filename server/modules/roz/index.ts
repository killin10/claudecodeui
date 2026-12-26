import { rozDb } from '@/modules/database/index.js';
import { registerRozNotificationTitleResolver, registerRozTaskSessionResolver } from '@/modules/notifications/index.js';
import { registerRozProviderHooks } from '@/modules/providers/index.js';
import { registerRozRestartResumer } from '@/modules/session-control/index.js';

import { rozStrings } from './roz-i18n.js';
import { handleRozMcpJsonRpc, requiredRozTools, syncCodexToolVersions } from './roz-mcp.js';
import { rozInstructions, backgroundReportInstructions, upgradeReportClient } from './roz-report.js';
import { rozNotificationTitle, resumeRozRun, runRozChat } from './roz-session.js';
import {
  getRozMcpEndpointUrl,
  registerRozRuntimeInterceptor,
  resolveRozActiveContext,
} from './roz-runtime-interceptor.js';

// rozRouter, rozMcpRouter, rozWorker, ROZ_MCP_ENDPOINT_PATH: used by `server/fork-bootstrap.ts` to mount routes and run the background worker.
export { rozRouter } from './roz.routes.js';
// fork-bootstrap mounts scoped API key reads separately from the JWT-only Web router.
export { rozReadRouter } from './roz-read.routes.js';
export { rozMcpRouter } from './roz-mcp.routes.js';
export { rozWorker } from './roz-worker.js';
export { ROZ_MCP_ENDPOINT_PATH } from './roz-runtime-interceptor.js';

/** Called by fork-bootstrap after SQLite initialization, before admission and restart recovery. */
export async function prepareRozTools() {
  syncCodexToolVersions();
  await upgradeReportClient();
}

/**
 * Registers all roz runtime interceptors, provider hooks, and restart hooks in one call.
 * Used by `server/fork-bootstrap.ts` and integration tests to keep composition-root wiring concise.
 */
export function registerRozRuntime(): void {
  registerRozRuntimeInterceptor(runRozChat);
  registerRozProviderHooks({
    handleMcp: handleRozMcpJsonRpc,
    getMcpEndpointUrl: getRozMcpEndpointUrl,
    resolveActiveContext: resolveRozActiveContext,
    instructions: rozInstructions,
    backgroundReportInstructions,
    strings: rozStrings,
    requiredTools: requiredRozTools,
  });
  registerRozRestartResumer(resumeRozRun);
  registerRozNotificationTitleResolver(rozNotificationTitle);
  registerRozTaskSessionResolver(rozDb.isTaskSession);
}
