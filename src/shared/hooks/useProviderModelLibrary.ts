import { useMemo } from 'react';

import { api } from '@/shared/api';
import { getActiveAuthUserKey } from '@/shared/authToken';
import { invalidateProviderModelCatalog, useProviderModelCatalogEntry } from '@/shared/hooks/useProviderModelCatalog';
import type { LLMProvider, ProviderModelActions, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types';

/** Chat and settings publish successful library changes through the same workspace-aware cache. */
export function useProviderModelActions(workspacePath?: string): ProviderModelActions {
  return useMemo(() => {
    async function apply(provider: LLMProvider, request: Promise<Response>, previous?: ProviderModelOption) {
      const account = getActiveAuthUserKey();
      const response = await request;
      const body = await response.json() as { success?: boolean; data?: { models?: ProviderModelsDefinition; model?: ProviderModelOption }; error?: { message?: string } };
      if (!response.ok || !body.success || !body.data?.models) throw new Error(body.error?.message || 'Unable to update the model library.');
      if (getActiveAuthUserKey() !== account) return;
      const to = body.data.model?.value;
      invalidateProviderModelCatalog(provider, {
        workspacePath, catalog: body.data.models,
        renamed: previous && to && to !== previous.value ? { from: previous.value, to } : undefined,
      });
    }
    return {
      create: (p, input) => apply(p, api.providers.createModel(p, input, workspacePath)),
      update: async (p, existing, input) => {
        if (!existing.recordId) throw new Error('This model cannot be edited.');
        await apply(p, api.providers.updateModel(p, existing.recordId, input, workspacePath), existing);
      },
      remove: async (p, existing) => {
        if (!existing.recordId) throw new Error('This model cannot be deleted.');
        await apply(p, api.providers.deleteModel(p, existing.recordId, workspacePath));
      },
      setCustomModelsOnly: (p, enabled) => apply(p, api.providers.setCustomModelsOnly(p, enabled, workspacePath)),
      setVisibleBuiltinModels: (p, ids) => apply(p, api.providers.setVisibleBuiltinModels(p, ids, workspacePath)),
      refresh: p => apply(p, api.providers.refreshModels(p, workspacePath)),
    } satisfies ProviderModelActions;
  }, [workspacePath]);
}

/** Loads just the selected agent's catalog for the settings library. */
export function useProviderModelLibrary(provider: LLMProvider, workspacePath?: string) {
  const entry = useProviderModelCatalogEntry('providers', provider, workspacePath);
  const actions = useProviderModelActions(workspacePath);
  return { ...entry, actions, providerModelCatalog: { [provider]: entry.catalog ?? undefined } };
}
