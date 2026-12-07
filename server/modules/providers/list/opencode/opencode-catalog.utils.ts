import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeClient } from '@opencode/client';
import Database from 'better-sqlite3';

import { getOpenCodeDatabasePath } from '@/shared/utils.js';

/**
 * Builds the model-to-window lookup used by OpenCode live sessions and history.
 * A model's input cap takes precedence over its combined context capacity.
 */
export function openCodeContextWindows(models: ReadonlyArray<{
  id: string; providerID: string; limit?: { input?: number; context: number };
}>): Record<string, number> {
  const windows: Record<string, number> = {};
  for (const { providerID, id, limit } of models) {
    const capacity = limit?.input && limit.input > 0 ? limit.input : limit?.context;
    if (capacity && Number.isSafeInteger(capacity) && capacity > 0) windows[`${providerID}/${id}`] = capacity;
  }
  return windows;
}

/**
 * The OpenCode picker and turn runtime can reach a new server before its project
 * catalog is populated. Poll only empty results on the same client, respecting
 * the caller's deadline and cancellation. Return the final list even if empty.
 */
export async function readOpenCodeModelCatalog(client: OpenCodeClient, directory: string, signal: AbortSignal) {
  const location = { directory };
  let catalog = await client.model.list({ location }, { signal });
  for (const waitMs of [100, 250, 500, 1000, 2000]) {
    if (catalog.data.length > 0) break;
    await delay(waitMs, undefined, { signal });
    catalog = await client.model.list({ location }, { signal });
  }
  return catalog.data;
}

/**
 * Used by the providers module's OpenCode auth and model facets to discover V2
 * integrations. Reads only identifiers of active credentials, never credential
 * values. An absent database or pre-migration store contributes no integrations.
 */
export function readOpenCodeConnectedIntegrations(): string[] {
  const databasePath = getOpenCodeDatabasePath();
  if (!fs.existsSync(databasePath)) return [];
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE name = 'credential'").get()) return [];
    const rows = db.prepare('SELECT DISTINCT integration_id FROM credential WHERE active = 1').all() as Array<{ integration_id: string }>;
    return rows.map((row) => row.integration_id);
  } finally {
    db.close();
  }
}
