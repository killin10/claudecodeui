import os from 'node:os';
import path from 'node:path';

import type { ModelInfo } from '@opencode/client';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
  withOpenCodeStage,
} from '@/shared/utils.js';

import { readOpenCodeCatalogWithWindows } from './opencode-catalog.provider.js';
import { withOpenCodeDb } from './opencode-db.provider.js';
import { acquireSharedOpenCodeServer } from './opencode-server.provider.js';

/** Only native catalog fields used by the model picker; credentials remain in OpenCode. */
type NativeCatalog = {
  models: Pick<ModelInfo, 'id' | 'providerID' | 'name' | 'variants' | 'enabled'>[];
  windows?: Record<string, number> | null;
  defaultId?: string;
};

async function readNativeCatalog(directory: string): Promise<NativeCatalog> {
  const signal = AbortSignal.timeout(60_000);
  const { client, server } = await withOpenCodeStage('startup', () => acquireSharedOpenCodeServer(signal));
  try {
    return await withOpenCodeStage('model catalog', async () => {
      const catalog = await readOpenCodeCatalogWithWindows(client, directory, signal);
      const selected = await client.model.default({ location: { directory } }, { signal });
      return {
        ...catalog,
        defaultId: selected.data ? `${selected.data.providerID}/${selected.data.id}` : undefined,
      };
    });
  } finally {
    server.close();
  }
}

function projectNativeCatalog(catalog: NativeCatalog): ProviderModelsDefinition {
  const options = catalog.models.filter((model) => model.enabled).map((model) => ({
    value: `${model.providerID}/${model.id}`,
    label: model.name || model.id,
    description: model.providerID,
    ...(model.variants.length ? { effort: { values: model.variants.map(({ id }) => ({ value: id })) } } : {}),
  }));
  return {
    OPTIONS: options,
    DEFAULT: options.find((model) => model.value === catalog.defaultId)?.value ?? options[0]?.value ?? '',
  };
}

const parseOpenCodeSessionModelValue = (rawModel: unknown): ProviderCurrentActiveModel | null => {
  if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    if (!trimmed) {
      return null;
    }

    try {
      return parseOpenCodeSessionModelValue(JSON.parse(trimmed));
    } catch {
      return { model: trimmed, effort: 'default', source: 'session' };
    }
  }

  const record = readObjectRecord(rawModel);
  if (!record) {
    return null;
  }

  const modelId = readOptionalString(record.id)
    ?? readOptionalString(record.model)
    ?? readOptionalString(record.name)
    ?? readOptionalString(record.value);
  if (!modelId) {
    return null;
  }

  // OpenCode persists the provider and model id in separate fields (for
  // example {"id":"z-ai/glm-5.3-flash","providerID":"openrouter"}), and its
  // CLI's `--model` flag only accepts the composed `<providerID>/<modelID>`
  // form. Compose it here so a resumed session resolves the same model
  // instead of failing with an unknown-model error.
  const providerId = readOptionalString(record.providerID)
    ?? readOptionalString(record.providerId);
  return {
    model: providerId && !modelId.startsWith(`${providerId}/`) ? `${providerId}/${modelId}` : modelId,
    effort: readOptionalString(record.variant) ?? 'default',
    source: 'session',
  };
};

/** Provider registry model adapter for OpenCode native project models and session metadata. */
export class OpenCodeProviderModels implements IProviderModels {
  readonly catalogPolicy = {
    usesNativeOptions: true,
    directoryScopedFallback: true,
    readNativeEffort: true,
    projectScopedCatalog: true,
  } as const;
  // Successful catalogs are bounded and isolated by project; failed refreshes propagate.
  private readonly catalogs = new Map<string, { value: ProviderModelsDefinition; windows: Record<string, number>; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<ProviderModelsDefinition>>();

  constructor(
    private readonly readModels = readNativeCatalog,
    private readonly now: () => number = Date.now,
  ) {}

  private cached(directory: string) {
    const catalog = this.catalogs.get(path.resolve(directory));
    return catalog && catalog.expiresAt > this.now() ? catalog : undefined;
  }

  /** The turn runtime may trust a positive variant match, never a cached absence. */
  getCachedModels(directory: string) {
    const value = this.cached(directory)?.value;
    return value && structuredClone(value);
  }

  /** Live usage records a snapshot, independent of later catalog invalidation. */
  getCachedContextWindows(directory: string) {
    const windows = this.cached(directory)?.windows;
    return windows && Object.keys(windows).length ? { ...windows } : undefined;
  }

  invalidateCatalogs(): void {
    this.catalogs.clear();
    this.pending.clear();
  }

  refreshSupportedModels(workspacePath?: string) {
    this.invalidateCatalogs();
    return this.getSupportedModels(workspacePath);
  }

  /** History pages can reuse a resolved window without starting or waiting for a model server. */
  getCachedContextWindow(directory: string, model: string): number | undefined {
    return this.cached(directory)?.windows[model];
  }

  async getSupportedModels(workspacePath?: string): Promise<ProviderModelsDefinition> {
    const directory = path.resolve(workspacePath || os.homedir());
    const cached = this.cached(directory);
    if (cached) return cached.value;
    const existing = this.pending.get(directory);
    if (existing) return existing;
    const request = this.readModels(directory).then((native) => {
      const value = projectNativeCatalog(native);
      // A still-empty native response cannot distinguish slow startup from a genuinely empty project.
      if (native.models.length === 0 || native.windows === null || this.pending.get(directory) !== request) return value;
      this.catalogs.delete(directory);
      this.catalogs.set(directory, { value, windows: native.windows ?? {}, expiresAt: this.now() + 5 * 60_000 });
      if (this.catalogs.size > 64) this.catalogs.delete(this.catalogs.keys().next().value!);
      return value;
    }).finally(() => {
      if (this.pending.get(directory) === request) this.pending.delete(directory);
    });
    this.pending.set(directory, request);
    return request;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return { ...buildDefaultProviderCurrentActiveModel(await this.getSupportedModels()), source: 'default' };
    }

    // OpenCode's `session` table is keyed by its own session id, so the stable
    // app id has to be translated first; sessions discovered on disk store the
    // provider id in both columns and resolve to themselves.
    const appSession = sessionsDb.getSessionById(sessionId);
    const providerSessionId = appSession?.provider_session_id ?? sessionId;

    try {
      const selection = withOpenCodeDb((db) => {
        const row = db.prepare(`
          SELECT
            s.id AS sessionId,
            s.model AS model,
            s.agent AS agent,
            s.directory AS directory,
            s.time_updated AS timeUpdated,
            s.time_created AS timeCreated
          FROM session_v2 s
          WHERE s.id = ?
          ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC
          LIMIT 1
        `).get(providerSessionId) as {
          sessionId?: string;
          model?: unknown;
          agent?: string | null;
          directory?: string | null;
          timeUpdated?: number | null;
          timeCreated?: number | null;
        } | undefined;
        return parseOpenCodeSessionModelValue(row?.model);
      });
      if (selection) return selection;
    } catch {
      // Fall through to the project's native default when session lookup fails.
    }

    return {
      ...buildDefaultProviderCurrentActiveModel(await this.getSupportedModels(appSession?.project_path ?? undefined)),
      source: 'default',
    };
  }
}

/** Shared project-scoped native catalog for the picker, settings, turn validation and usage. */
export const openCodeModels = new OpenCodeProviderModels();
