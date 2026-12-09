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

const DEFAULT_MODEL_OPTION: ProviderModelOption = {
  value: PI_DEFAULT_MODEL,
  label: 'Pi CLI default',
};

const CATALOG_CACHE_TTL_MS = 60_000;

type CatalogResult = {
  DEFAULT: string;
  OPTIONS: ProviderModelOption[];
};

let cachedCatalog: {
  fingerprint: string;
  expiresAt: number;
  result: CatalogResult;
} | null = null;
let inFlightCatalog: Promise<CatalogResult> | null = null;

/** Parses a `provider/model` identifier into Pi CLI `--provider` / `--model` arguments. Used by `list/pi/pi-runtime.ts` and `list/pi/pi.provider.ts`. */
export function formatPiModelArgs(model: string | undefined, defaultArgs: string[]): string[] {
  if (!model || model === PI_DEFAULT_MODEL) return defaultArgs;
  const slash = model.indexOf('/');
  if (slash < 1 || slash === model.length - 1) {
    throw new Error('Select a Pi model as provider/model.');
  }
  return ['--provider', model.slice(0, slash), '--model', model.slice(slash + 1)];
}

async function probeSupportedModels(): Promise<CatalogResult> {
  const options: ProviderModelOption[] = [DEFAULT_MODEL_OPTION];
  if (!probeCliVersion('pi').installed) {
    return { DEFAULT: PI_DEFAULT_MODEL, OPTIONS: options };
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
      options.push({ value, label: value });
    }
    return { DEFAULT: PI_DEFAULT_MODEL, OPTIONS: options };
  } finally {
    await rpc.close();
    await agent.cleanup();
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
    const fingerprint = await fingerprintPiConfigFiles();
    const now = Date.now();
    if (cachedCatalog && cachedCatalog.fingerprint === fingerprint && cachedCatalog.expiresAt > now) {
      return {
        DEFAULT: cachedCatalog.result.DEFAULT,
        OPTIONS: [...cachedCatalog.result.OPTIONS],
      };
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
    const result = await inFlightCatalog;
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
