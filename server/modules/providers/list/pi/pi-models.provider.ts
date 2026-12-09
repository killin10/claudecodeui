import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderModelOption } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

import {
  fingerprintPiConfigFiles,
  PI_ISOLATED_FLAGS,
  preparePiAgent,
  readPiDefaultModel,
} from './pi-environment.js';
import { PiRpc } from './pi-rpc.js';

/** Sentinel value representing Pi CLI's configured default provider/model. Used by `list/pi/*`. */
export const PI_DEFAULT_MODEL = 'pi-default';

/** Native `--thinking` levels supported by Pi 1.7.0 and exposed in CloudCLI's effort selector. Used by `list/pi/*` and `provider-capabilities.service.ts`. */
export const PI_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const PI_EFFORT_OPTIONS = PI_EFFORT_LEVELS.map((value) => ({ value }));

const DEFAULT_MODEL_OPTION: ProviderModelOption = {
  value: PI_DEFAULT_MODEL,
  label: 'Pi CLI default',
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
export function formatPiEffortArgs(effort: string | null | undefined): string[] {
  if (!effort || typeof effort !== 'string') return [];
  const normalized = effort.trim().toLowerCase();
  if (!normalized) return [];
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
  const agent = await preparePiAgent();
  const rpc = new PiRpc(
    [...PI_ISOLATED_FLAGS, '--agent-dir', agent.directory, '--no-session', '--no-mcp', '--no-tools'],
    agent.directory,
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
    await agent.cleanup();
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

/** Looks up the context window size for a Pi `provider/model` from the cached Pi model catalog. Used by `provider-token-usage.service.ts`. */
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

/**
 * Pi model catalog and active default resolver with config-mtime + TTL caching and in-flight deduplication.
 * Used by `list/pi/pi.provider.ts`.
 */
export const piModels: IProviderModels = {
  catalogPolicy: { usesNativeOptions: true, nativeAliasOnly: true },

  async getSupportedModels() {
    const result = await loadCachedPiCatalog();
    return { DEFAULT: result.DEFAULT, OPTIONS: [...result.OPTIONS] };
  },

  async getCurrentActiveModel() {
    const configured = await readPiDefaultModel();
    if (configured) {
      return { model: configured, isFallback: false };
    }
    return { model: PI_DEFAULT_MODEL, isFallback: true };
  },
};
