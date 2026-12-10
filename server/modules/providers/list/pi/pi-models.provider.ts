import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderModelOption } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

import {
  findPiSessionFileByNativeId,
  fingerprintPiConfigFiles,
  PI_ISOLATED_FLAGS,
  readPiDefaultModel,
  resolvePiAgentConfig,
  resolvePiSessionFile,
} from './pi-environment.js';
import { PiRpc } from './pi-rpc.js';
import { extractPiActiveBranch, parsePiSessionFile } from './pi-session-file.js';

/** Sentinel value representing Pi CLI's configured default provider/model. Used by `list/pi/*`. */
export const PI_DEFAULT_MODEL = 'pi-default';

/** Native `--thinking` levels supported by Pi 1.7.0 and exposed in CloudCLI's effort selector. Used by `list/pi/*` and `provider-capabilities.service.ts`. */
export const PI_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const PI_EFFORT_OPTIONS = PI_EFFORT_LEVELS.map((value) => ({ value }));

const DEFAULT_MODEL_OPTION: ProviderModelOption = {
  value: PI_DEFAULT_MODEL,
  label: 'Pi CLI default',
  isCliDefault: true,
  effort: { values: PI_EFFORT_OPTIONS },
};

const CATALOG_CACHE_TTL_MS = 60_000;

type CatalogResult = {
  DEFAULT: string;
  OPTIONS: ProviderModelOption[];
  contextWindows: Record<string, number>;
};

let cachedCatalog: {
  fingerprint: string;
  expiresAt: number;
  result: CatalogResult;
} | null = null;
let inFlightCatalog: Promise<CatalogResult> | null = null;

/** Parses a `provider/model` identifier into Pi CLI `--provider` / `--model` arguments. Used by `list/pi/*`. */
export function formatPiModelArgs(model: string | undefined, defaultArgs: string[]): string[] {
  if (!model || model === PI_DEFAULT_MODEL) return defaultArgs;
  const slash = model.indexOf('/');
  if (slash < 1 || slash === model.length - 1) {
    throw new Error('Select a Pi model as provider/model.');
  }
  return ['--provider', model.slice(0, slash), '--model', model.slice(slash + 1)];
}

/** Validates and converts a CloudCLI effort level into Pi CLI `--thinking` arguments. Used by `list/pi/*`. */
export function formatPiEffortArgs(
  effort: string | null | undefined,
  defaultThinkingLevel?: string | null,
  options?: { isResuming?: boolean },
): string[] {
  if (!effort || typeof effort !== 'string') return [];
  const normalized = effort.trim().toLowerCase();
  if (!normalized) return [];
  if (normalized === 'default') {
    const fallback = typeof defaultThinkingLevel === 'string' ? defaultThinkingLevel.trim().toLowerCase() : '';
    if (fallback && (fallback === 'off' || (PI_EFFORT_LEVELS as readonly string[]).includes(fallback))) {
      return ['--thinking', fallback];
    }
    // Resuming an existing Pi session retains its prior JSONL thinking_level_change unless reset explicitly.
    if (options?.isResuming) {
      return ['--thinking', 'medium'];
    }
    return [];
  }
  if (normalized === 'off' || (PI_EFFORT_LEVELS as readonly string[]).includes(normalized)) {
    return ['--thinking', normalized];
  }
  return [];
}

async function probeSupportedModels(): Promise<CatalogResult> {
  const options: ProviderModelOption[] = [DEFAULT_MODEL_OPTION];
  const contextWindows: Record<string, number> = {};
  if (!probeCliVersion('pi').installed) {
    return { DEFAULT: PI_DEFAULT_MODEL, OPTIONS: options, contextWindows };
  }
  const agent = await resolvePiAgentConfig();
  const rpc = new PiRpc(
    [...PI_ISOLATED_FLAGS, '--agent-dir', agent.agentDir, '--no-session', '--no-mcp', '--no-tools'],
    tmpdir(),
    process.env,
    () => {},
  );
  try {
    const data = await rpc.request('get_available_models');
    for (const model of data.models) {
      if (typeof model.provider !== 'string' || typeof model.id !== 'string') {
        throw new Error('Invalid Pi model catalog.');
      }
      const value = `${model.provider}/${model.id}`;
      if (typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0) {
        contextWindows[value] = model.contextWindow;
      }
      options.push({
        value,
        label: value,
        ...(model.reasoning === true ? { effort: { default: 'medium', values: PI_EFFORT_OPTIONS } } : {}),
      });
    }
    return { DEFAULT: PI_DEFAULT_MODEL, OPTIONS: options, contextWindows };
  } finally {
    await rpc.close();
  }
}

async function loadCachedPiCatalog(): Promise<CatalogResult> {
  const fingerprint = await fingerprintPiConfigFiles();
  const now = Date.now();
  if (cachedCatalog && cachedCatalog.fingerprint === fingerprint && cachedCatalog.expiresAt > now) {
    return cachedCatalog.result;
  }
  if (!inFlightCatalog) {
    inFlightCatalog = probeSupportedModels()
      .then((result) => {
        cachedCatalog = { fingerprint, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, result };
        return result;
      })
      .finally(() => {
        inFlightCatalog = null;
      });
  }
  return inFlightCatalog;
}

/** Looks up the context window size for a Pi `provider/model` from the cached Pi model catalog. Used by `provider-token-usage.service.ts` and `list/pi/pi-sessions.provider.ts`. */
export async function lookupPiModelContextWindow(modelId: string | undefined): Promise<number | undefined> {
  if (!modelId || modelId === PI_DEFAULT_MODEL) return undefined;
  try {
    const catalog = await loadCachedPiCatalog();
    return catalog.contextWindows[modelId];
  } catch {
    return undefined;
  }
}

/** Clears the in-memory Pi model catalog cache. Used by Pi unit tests. */
export function resetPiModelCatalogCache(): void {
  cachedCatalog = null;
  inFlightCatalog = null;
}

async function readPiSessionNativeSelection(sessionId: string): Promise<{ model: string; effort?: string } | null> {
  const normalizedId = sessionId.trim();
  if (!normalizedId) return null;

  let row: ReturnType<typeof sessionsDb.getSessionById> = null;
  try {
    row = sessionsDb.getSessionById(normalizedId);
  } catch {
    row = null;
  }

  if (row?.model?.trim()) {
    return {
      model: row.model.trim(),
      ...(row.effort?.trim() ? { effort: row.effort.trim() } : {}),
    };
  }

  let filePath: string | null = null;
  if (row?.jsonl_path && existsSync(row.jsonl_path)) {
    filePath = row.jsonl_path;
  } else if (row?.provider_session_id) {
    filePath = await resolvePiSessionFile(
      normalizedId,
      row.provider_session_id,
      row.jsonl_path,
      row.project_path,
    ).catch(() => null);
  } else {
    filePath = await findPiSessionFileByNativeId(normalizedId).catch(() => null);
  }

  if (!filePath || !existsSync(filePath)) return null;

  try {
    const parsed = await parsePiSessionFile(filePath);
    const branch = extractPiActiveBranch(parsed.entries, parsed.leafId);
    let model: string | undefined;
    let effort: string | undefined;
    for (const entry of branch) {
      if (entry.type === 'model_change') {
        const provider = typeof entry.provider === 'string' ? entry.provider.trim() : '';
        const modelId = typeof entry.modelId === 'string' ? entry.modelId.trim() : '';
        if (provider && modelId) model = `${provider}/${modelId}`;
      } else if (entry.type === 'thinking_level_change') {
        const level = typeof entry.thinkingLevel === 'string' ? entry.thinkingLevel.trim() : '';
        if (level) effort = level;
      } else if (entry.type === 'message' && entry.message?.role === 'assistant') {
        const provider = typeof entry.message.provider === 'string' ? entry.message.provider.trim() : '';
        const modelId = typeof entry.message.model === 'string' ? entry.message.model.trim() : '';
        if (provider && modelId) model = `${provider}/${modelId}`;
        else if (modelId) model = modelId;
      }
    }
    return model ? { model, ...(effort ? { effort } : {}) } : null;
  } catch {
    return null;
  }
}

/**
 * Pi model catalog and active default resolver with config-mtime + TTL caching and in-flight deduplication.
 * Used by `list/pi/pi.provider.ts`.
 */
export const piModels: IProviderModels = {
  catalogPolicy: { usesNativeOptions: true, nativeAliasOnly: true, allowsCliDefault: true },

  async getSupportedModels() {
    const result = await loadCachedPiCatalog();
    return { DEFAULT: result.DEFAULT, OPTIONS: [...result.OPTIONS] };
  },

  async getCurrentActiveModel(sessionId?: string) {
    if (sessionId?.trim()) {
      const sessionSelection = await readPiSessionNativeSelection(sessionId);
      if (sessionSelection) {
        return {
          model: sessionSelection.model,
          ...(sessionSelection.effort ? { effort: sessionSelection.effort } : {}),
          isFallback: false,
          source: 'session',
        };
      }
    }
    const configured = await readPiDefaultModel();
    return {
      model: configured ?? PI_DEFAULT_MODEL,
      isFallback: true,
      source: 'default',
    };
  },
};
