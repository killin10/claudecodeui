import type { OpenCodeClient } from '@opencode/client';
import type Database from 'better-sqlite3';

import type { AnyRecord } from '@/shared/types.js';
import { readJsonRecord } from '@/shared/utils.js';

import { openCodeContextWindows } from './opencode-catalog.provider.js';
import { openCodeModels } from './opencode-models.provider.js';

const usageOf = (tokens: AnyRecord) => {
  const inputTokens = Number(tokens.input ?? 0) + Number(tokens.cache?.read ?? 0) + Number(tokens.cache?.write ?? 0);
  const outputTokens = Number(tokens.output ?? 0) + Number(tokens.reasoning ?? 0);
  return { used: inputTokens + outputTokens, inputTokens, outputTokens, breakdown: { input: inputTokens, output: outputTokens } };
};

/** Used by OpenCode live events, history and the token endpoint; one request is not the cumulative bill. */
function readUsageSnapshot(db: Database.Database, sessionId: string) {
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
  const limits = readJsonRecord(row.metadata)?.cloudcliModelInputWindows;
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
export function readOpenCodeUsage(db: Database.Database, sessionId: string, forHistory = false) {
  const snapshot = readUsageSnapshot(db, sessionId);
  if (!forHistory || !snapshot || snapshot.usage.total || !snapshot.modelKey || !snapshot.directory) return snapshot?.usage;
  const window = openCodeModels.getCachedContextWindow(snapshot.directory, snapshot.modelKey);
  // The separate token-usage request resolves a cold catalog. Omit partial
  // history metadata so a later page cannot overwrite that request's result.
  return window ? { ...snapshot.usage, total: window } : undefined;
}

/** Runtime records the native model catalog's windows so history remains accurate after a CloudCLI restart. */
export async function recordOpenCodeContextWindows(client: OpenCodeClient, sessionID: string, directory: string, signal: AbortSignal): Promise<void> {
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) };
  const catalog = await client.model.list({ location: { directory } }, options);
  const windows = openCodeContextWindows(catalog.data);
  if (Object.keys(windows).length === 0) return;
  const session = await client.session.get({ sessionID }, options);
  await client.session.update({ sessionID, metadata: { ...session.metadata, cloudcliModelInputWindows: windows } }, options);
}

/** Older sessions stored only the combined limit. Resolve their actual model
 * from the same project catalog as the picker without modifying the transcript. */
export async function readOpenCodeHistoryUsage(db: Database.Database, sessionId: string) {
  const snapshot = readUsageSnapshot(db, sessionId);
  if (!snapshot || snapshot.usage.total || !snapshot.modelKey || !snapshot.directory) return snapshot?.usage;
  await openCodeModels.getSupportedModels(snapshot.directory).catch(() => undefined);
  const window = openCodeModels.getCachedContextWindow(snapshot.directory, snapshot.modelKey);
  return window ? { ...snapshot.usage, total: window } : snapshot.usage;
}
