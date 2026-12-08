import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import TOML from '@iarna/toml';

import { sessionExtensionsDb } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import { resolveCodexCli } from './codex-cli.js';

const run = promisify(execFile);
let bundled: { binary: string; version: string; models: Promise<AnyRecord[]> } | undefined;

async function bundledCatalog() {
  const cli = resolveCodexCli();
  if (!cli) return [];
  const binary = cli.executablePath;
  const version = cli.probe.version ?? '';
  if (bundled?.binary === binary && bundled.version === version) return bundled.models;
  const models = run(binary, ['debug', 'models', '--bundled'], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => JSON.parse(stdout).models as AnyRecord[])
    .catch(() => { if (bundled?.models === models) bundled = undefined; return []; });
  bundled = { binary, version, models };
  return models;
}

/** Resolve the raw configured capacity once per turn or history read. The
 * token-count event's model_context_window has already had headroom deducted. */
export async function codexContextWindow(model: unknown, cwd?: string, nativeConfig?: AnyRecord): Promise<number | undefined> {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const configs = [path.join(home, 'config.toml')];
  if (cwd && path.isAbsolute(cwd)) configs.unshift(path.join(cwd, '.codex', 'config.toml'));
  if (nativeConfig && Number.isSafeInteger(nativeConfig.model_context_window) && nativeConfig.model_context_window > 0) {
    return nativeConfig.model_context_window;
  }
  for (const file of nativeConfig ? [] : configs) {
    try {
      const config = TOML.parse(await readFile(file, 'utf8'));
      const profile = typeof config.profile === 'string' ? readObjectRecord(config.profiles)?.[config.profile] : undefined;
      const limit = profile?.model_context_window ?? config.model_context_window;
      if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) return limit;
    } catch { /* A config file is optional. */ }
  }
  if (!model) return undefined;
  try {
    const file = nativeConfig?.model_catalog_json ?? path.join(home, 'models_cache.json');
    const catalog = JSON.parse(await readFile(file, 'utf8'));
    const limit = catalog.models.find((entry: AnyRecord) => entry.slug === model)?.context_window;
    if (Number.isSafeInteger(limit) && limit > 0) return limit;
  } catch { /* A signed-out CLI may only have its bundled catalog. */ }
  if (nativeConfig?.model_catalog_json) return undefined;
  const limit = (await bundledCatalog()).find(entry => entry.slug === model)?.context_window;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

/** The event window identifies the historical configuration when a thread has
 * used several. Its numeric value never serves as the displayed capacity. */
function snapshotField(model: string, info: AnyRecord): string {
  return JSON.stringify([model, info.model_context_window ?? info.modelContextWindow ?? null]);
}

/** Store a raw window on first observation, so changing config cannot rewrite history. */
export function rememberCodexWindow(
  thread: string,
  model: string,
  info: AnyRecord,
  window: number,
  appSessionId?: string | null,
): void {
  const field = snapshotField(model, info);
  try {
    const existing = sessionExtensionsDb.getContextWindowMeta(thread, { provider: 'codex', appSessionId });
    if (existing?.[field] !== window) {
      sessionExtensionsDb.setContextWindowMeta(
        thread,
        { [field]: window },
        { provider: 'codex', appSessionId, merge: true, latestWindow: window },
      );
    }
  } catch (error) {
    console.warn('[Codex] Could not save the session context window:', error);
  }
}

/** Historical reads first use the configuration observed during the turn. */
export function historicalCodexWindow(
  thread: string,
  model: string | undefined,
  cwd: string | undefined,
  info: AnyRecord,
  appSessionId?: string | null,
) {
  const saved = model
    ? sessionExtensionsDb.getContextWindowMeta(thread, { provider: 'codex', appSessionId })?.[snapshotField(model, info)]
    : undefined;
  return saved && saved > 0 ? saved : codexContextWindow(model, cwd);
}
