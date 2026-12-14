import type { OpenCodeClient } from '@opencode/client';
import type Database from 'better-sqlite3';

import { sessionExtensionsDb } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';
import { readJsonRecord } from '@/shared/utils.js';

import { readOpenCodeCatalogWithWindows } from './opencode-catalog.provider.js';
import { openCodeModels } from './opencode-models.provider.js';

const usageOf = (tokens: AnyRecord) => {
  const inputTokens = Number(tokens.input ?? 0) + Number(tokens.cache?.read ?? 0) + Number(tokens.cache?.write ?? 0);
  const outputTokens = Number(tokens.output ?? 0) + Number(tokens.reasoning ?? 0);
  return { used: inputTokens + outputTokens, inputTokens, outputTokens, breakdown: { input: inputTokens, output: outputTokens } };
};

/** Used by OpenCode live events, history and the token endpoint; one request is not the cumulative bill. */
function readUsageSnapshot(db: Database.Database, sessionId: string, appSessionId?: string | null) {
  const row = db.prepare('SELECT * FROM session_v2 WHERE id = ?').get(sessionId) as AnyRecord | undefined;
  if (!row) return undefined;
  const latest = db.prepare(`
    SELECT type, data FROM session_message WHERE session_id = ?
      AND ((type = 'assistant' AND json_type(data, '$.tokens') = 'object')
        OR (type = 'compaction' AND json_extract(data, '$.status') = 'completed'))
    ORDER BY seq DESC LIMIT 1
  `).get(sessionId) as { type: string; data: string } | undefined;
  const message = readJsonRecord(latest?.data);
  // Compaction's tokens describe the summarization request, not its new context.
  // Until the next model request measures it, explicitly report unavailable.
  const contextUnavailable = !message || latest?.type === 'compaction';
  const model = message?.model ?? readJsonRecord(row.model);
  // Prefer CloudCLI's own session_extensions; fall back read-only to legacy OpenCode metadata for older sessions.
  const limits =
    sessionExtensionsDb.getContextWindowMeta(sessionId, { provider: 'opencode', appSessionId })
    ?? readJsonRecord(row.metadata)?.cloudcliModelInputWindows;
  const modelKey = model?.providerID && model?.id ? `${model.providerID}/${model.id}` : undefined;
  const total = modelKey ? limits?.[modelKey] : undefined;
  const cumulative = usageOf({
    input: row.tokens_input, output: row.tokens_output, reasoning: row.tokens_reasoning,
    cache: { read: row.tokens_cache_read, write: row.tokens_cache_write },
  });
  const usage = {
    ...usageOf(contextUnavailable ? {} : message.tokens),
    ...(Number.isFinite(total) && total > 0 ? { total } : {}),
    contextUnavailable,
    cumulative: { ...cumulative, ...(typeof row.cost === 'number' ? { cost: row.cost } : {}) },
  };
  return { usage, modelKey, directory: row.directory as string | undefined };
}

/** Read usage for live events or message pages without delaying chat for model discovery. */
export function readOpenCodeUsage(
  db: Database.Database,
  sessionId: string,
  forHistory = false,
  appSessionId?: string | null,
) {
  const snapshot = readUsageSnapshot(db, sessionId, appSessionId);
  if (!forHistory || !snapshot?.modelKey || !snapshot.directory) return snapshot?.usage;
  const window = openCodeModels.getCachedContextWindow(snapshot.directory, snapshot.modelKey);
  // The separate token-usage request resolves a cold catalog. Omit partial
  // history metadata so a later page cannot overwrite that request's result.
  return window ? { ...snapshot.usage, total: window } : undefined;
}

/** The turn runtime records configured windows in CloudCLI's session_extensions for live events and offline history. */
export async function recordOpenCodeContextWindows(
  client: OpenCodeClient,
  sessionID: string,
  directory: string,
  signal: AbortSignal,
  appSessionId?: string | null,
  useProjectCache = true,
): Promise<void> {
  let windows = useProjectCache ? openCodeModels.getCachedContextWindows(directory) : undefined;
  if (!windows) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const catalog = await readOpenCodeCatalogWithWindows(client, directory, deadline);
    if (deadline.aborted || !catalog.windows || !Object.keys(catalog.windows).length) return;
    windows = catalog.windows;
  }
  sessionExtensionsDb.setContextWindowMeta(sessionID, windows, {
    provider: 'opencode',
    appSessionId,
  });
}

/** The token endpoint prefers current project limits over possibly stale saved windows. */
export async function readOpenCodeHistoryUsage(
  db: Database.Database,
  sessionId: string,
  appSessionId?: string | null,
) {
  const snapshot = readUsageSnapshot(db, sessionId, appSessionId);
  if (!snapshot?.modelKey || !snapshot.directory) return snapshot?.usage;
  await openCodeModels.getSupportedModels(snapshot.directory).catch(() => undefined);
  const window = openCodeModels.getCachedContextWindow(snapshot.directory, snapshot.modelKey);
  return window ? { ...snapshot.usage, total: window } : snapshot.usage;
}
