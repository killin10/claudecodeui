import { setTimeout as delay } from 'node:timers/promises';

import type { ConfigEntry, ModelInfo, OpenCodeClient } from '@opencode/client';

import { withOpenCodeDb } from './opencode-db.provider.js';

function contextWindows(models: ModelInfo[], entries: ConfigEntry[]): Record<string, number> {
  const limits = new Map<string, { context?: number; input?: number }>();
  for (const model of models) {
    if (model.limit) limits.set(`${model.providerID}/${model.id}`, model.limit);
  }
  // On a fresh host model.list can return built-in limits before project overrides are applied.
  // OpenCode supplies the config documents in precedence order, including project-local ones.
  for (const entry of entries) {
    if (entry.type !== 'document') continue;
    for (const [provider, config] of Object.entries(entry.info.providers ?? {})) {
      for (const [id, model] of Object.entries(config.models ?? {})) {
        if (!model.limit) continue;
        const key = `${provider}/${id}`;
        limits.set(key, { ...limits.get(key), ...model.limit });
      }
    }
  }
  const windows: Record<string, number> = {};
  for (const [key, { input, context }] of limits) {
    const capacity = input && input > 0 ? input : context;
    if (capacity && Number.isSafeInteger(capacity) && capacity > 0) windows[key] = capacity;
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

/** Model limits and composer invocations depend on project plugins. A host with none must still return promptly. */
export async function waitForOpenCodePlugins(client: OpenCodeClient, directory: string, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(3000);
  const options = { signal: AbortSignal.any([signal, timeout]) };
  try {
    while (!(await client.plugin.list({ location: { directory } }, options)).data.length) {
      await delay(200, undefined, options);
    }
    return true;
  } catch (error) {
    if (!timeout.aborted || signal.aborted) throw error;
    return false;
  }
}

/** The picker and turn runtime share the same project-specific limits for usage reporting. */
export async function readOpenCodeCatalogWithWindows(client: OpenCodeClient, directory: string, signal: AbortSignal) {
  // A cold host can publish built-in limits before its provider plugins replace them.
  // Take the model snapshot after plugin discovery, even if model.list was already nonempty.
  const ready = await waitForOpenCodePlugins(client, directory, signal).catch(() => false);
  signal.throwIfAborted();
  const [models, entries] = await Promise.all([
    readOpenCodeModelCatalog(client, directory, signal),
    client.config.get({ location: { directory } }, { signal }).catch(() => null),
  ]);
  // Model selection can continue when config discovery fails. Leave limits unresolved for a retry.
  return { models, windows: ready && entries ? contextWindows(models, entries) : null };
}

/**
 * Used by the providers module's OpenCode auth and model facets to discover V2
 * integrations. Reads only identifiers of active credentials, never credential
 * values. An absent database or pre-migration store contributes no integrations.
 */
export function readOpenCodeConnectedIntegrations(): string[] {
  return withOpenCodeDb((db) => {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE name = 'credential'").get()) return [];
    const rows = db.prepare('SELECT DISTINCT integration_id FROM credential WHERE active = 1').all() as Array<{ integration_id: string }>;
    return rows.map((row) => row.integration_id);
  }) ?? [];
}
