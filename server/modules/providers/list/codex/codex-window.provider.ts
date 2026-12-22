import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import TOML from '@iarna/toml';

import { sessionExtensionsDb } from '@/modules/database/index.js';
import type {
  AnyRecord,
  ProviderTokenUsageLookupArgs,
  ProviderTokenUsageResult,
} from '@/shared/types.js';
import { codexRolloutPaths, isCodexRollout, readJsonlLines } from '@/shared/index.js';
import { readCodexContextUsage, readObjectRecord } from '@/shared/utils.js';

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

async function findCodexSessionFile(
  directoryPath: string,
  providerSessionId: string,
  readDirectory: (directoryPath: string) => Promise<Dirent[]>,
): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await readDirectory(directoryPath);
  } catch {
    // Codex session folders are date-partitioned and can disappear while a
    // cleanup is running. An unreadable branch is simply not a match.
    return null;
  }

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      const nestedMatch = await findCodexSessionFile(entryPath, providerSessionId, readDirectory);
      if (nestedMatch) {
        return nestedMatch;
      }
      continue;
    }

    if (entry.name.includes(providerSessionId) && isCodexRollout(entry.name)) {
      return entryPath;
    }
  }

  return null;
}

/** Newest `token_count` snapshot in the given JSONL text, or null when it has none. */
async function findCodexTokenUsage(
  fileContent: string,
  thread: string,
  complete: boolean,
  appSessionId?: string | null,
): Promise<ProviderTokenUsageResult | null> {
  const lines = fileContent.trim().split('\n');

  let info: AnyRecord | undefined;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]) as AnyRecord;
      if (!info && entry.type === 'event_msg' && entry.payload?.type === 'token_count') {
        info = entry.payload.info ?? undefined;
      }
      if (info && entry.type === 'turn_context') {
        return readCodexContextUsage(
          info,
          await historicalCodexWindow(thread, entry.payload.model, entry.payload.cwd, info, appSessionId),
        );
      }
      if (info && entry.type === 'event_msg' && entry.payload?.type === 'task_started') break;
    } catch { /* Skip partial JSONL rows. */ }
  }
  if (info && complete) return readCodexContextUsage(info);
  return null;
}

function emptyCodexTokenUsage(): ProviderTokenUsageResult {
  return {
    contextUnavailable: true,
    used: 0,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Resolves the latest Codex `token_count` snapshot for a session from its
 * rollout JSONL file (tail-first, falling back to full read).
 * Used by `list/codex/codex.provider.ts` (`usage.getSessionTokenUsage`).
 */
export async function getCodexSessionTokenUsage(
  args: ProviderTokenUsageLookupArgs,
): Promise<ProviderTokenUsageResult> {
  const { session, providerSessionId } = args;
  const indexedFilePath = session.jsonl_path ? codexRolloutPaths(session.jsonl_path).find(args.fileExists) : null;
  const sessionFilePath = indexedFilePath ?? await findCodexSessionFile(
    path.join(args.getHomeDirectory(), '.codex', 'sessions'),
    providerSessionId,
    args.readDirectory,
  );

  if (!sessionFilePath) {
    return args.onMissingNativeSession('CODEX_SESSION_FILE_NOT_FOUND', `Codex session file for "${session.session_id}" was not found.`);
  }

  if (sessionFilePath.endsWith('.jsonl.zst')) {
    // Zstd has no random access. Retain only the latest usage and the
    // context that preceded it; a new turn may not have reported usage yet.
    let context = '';
    let snapshot = '';
    try {
      for await (const line of readJsonlLines(sessionFilePath)) {
        if (!/"(turn_context|task_started|token_count)"/.test(line)) continue;
        let row: AnyRecord;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.type === 'turn_context') context = line;
        if (row?.type !== 'event_msg') continue;
        if (row.payload?.type === 'task_started') context = '';
        if (row.payload?.type === 'token_count' && row.payload.info) snapshot = context + '\n' + line;
      }
    } catch {
      return emptyCodexTokenUsage();
    }
    return await findCodexTokenUsage(snapshot, providerSessionId, true, session.session_id) ?? emptyCodexTokenUsage();
  }

  const tail = await args.readTextFileTail(sessionFilePath, args.tailBytes);
  const tailUsage = await findCodexTokenUsage(tail.content, providerSessionId, tail.isComplete, session.session_id);
  if (tailUsage || tail.isComplete) {
    return tailUsage ?? emptyCodexTokenUsage();
  }

  // A tail this large with no token_count row is pathological, but the
  // whole file is still authoritative when it happens.
  return await findCodexTokenUsage(
    await args.readTextFile(sessionFilePath),
    providerSessionId,
    true,
    session.session_id,
  ) ?? emptyCodexTokenUsage();
}
