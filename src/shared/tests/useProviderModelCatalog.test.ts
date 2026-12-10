import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveAuthUserKey } from '@/shared/authToken';
import {
  fetchSharedProviderModels,
  invalidateProviderModelCatalog,
  resetProviderModelCatalogCacheForTests,
  useProviderModelCatalogEntry,
} from '@/shared/hooks/useProviderModelCatalog';
import type { ProviderModelsDefinition } from '@/shared/types';

const providerModelsMock = vi.hoisted(() => vi.fn());
const personalAgentModelsMock = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      models: providerModelsMock,
    },
    personalAgent: {
      models: personalAgentModelsMock,
    },
  },
}));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const makeCatalog = (id: string, label: string): ProviderModelsDefinition => ({
  DEFAULT: id,
  OPTIONS: [{ value: id, label }],
});

beforeEach(() => {
  providerModelsMock.mockReset();
  personalAgentModelsMock.mockReset();
  setActiveAuthUserKey(null);
  resetProviderModelCatalogCacheForTests();
});

afterEach(() => {
  setActiveAuthUserKey(null);
  resetProviderModelCatalogCacheForTests();
});

describe('useProviderModelCatalog', () => {
  it('deduplicates concurrent in-flight fetches and caches per scope/provider/workspace', async () => {
    let resolveProviders!: (response: Response) => void;
    providerModelsMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProviders = resolve; }),
    );
    personalAgentModelsMock.mockResolvedValueOnce(
      jsonResponse(makeCatalog('pa-claude', 'PA Claude')),
    );

    const first = fetchSharedProviderModels('providers', 'claude', '/repo-a');
    const second = fetchSharedProviderModels('providers', 'claude', '/repo-a');
    const personalAgentPromise = fetchSharedProviderModels('personal-agent', 'claude', '/repo-a');

    expect(providerModelsMock).toHaveBeenCalledTimes(1);
    expect(personalAgentModelsMock).toHaveBeenCalledTimes(1);

    resolveProviders(jsonResponse({
      success: true,
      data: { models: makeCatalog('chat-claude', 'Chat Claude') },
    }));

    const [a, b, pa] = await Promise.all([first, second, personalAgentPromise]);
    expect(a?.DEFAULT).toBe('chat-claude');
    expect(b?.DEFAULT).toBe('chat-claude');
    expect(pa?.DEFAULT).toBe('pa-claude');

    // Subsequent fetch hits the cache without calling the API again.
    const cached = await fetchSharedProviderModels('providers', 'claude', '/repo-a');
    expect(cached?.DEFAULT).toBe('chat-claude');
    expect(providerModelsMock).toHaveBeenCalledTimes(1);
  });

  it('invalidates both providers and personal-agent scopes and notifies mounted subscribers to refresh', async () => {
    let version = 1;
    providerModelsMock.mockImplementation(async () => jsonResponse({
      success: true,
      data: {
        models: version === 1
          ? makeCatalog('claude-base', 'Base')
          : makeCatalog('claude-custom', 'Custom'),
      },
    }));
    personalAgentModelsMock.mockImplementation(async () => jsonResponse(
      version === 1
        ? makeCatalog('claude-base', 'Base')
        : makeCatalog('claude-custom', 'Custom'),
    ));

    const providersHook = renderHook(() => useProviderModelCatalogEntry('providers', 'claude', '/repo'));
    const personalAgentHook = renderHook(() => useProviderModelCatalogEntry('personal-agent', 'claude', '/repo'));

    await waitFor(() => {
      expect(providersHook.result.current.catalog?.DEFAULT).toBe('claude-base');
      expect(personalAgentHook.result.current.catalog?.DEFAULT).toBe('claude-base');
    });

    // Invalidating another provider leaves Claude untouched.
    act(() => {
      invalidateProviderModelCatalog('codex');
    });
    expect(providerModelsMock).toHaveBeenCalledTimes(1);
    expect(personalAgentModelsMock).toHaveBeenCalledTimes(1);

    // Invalidating Claude evicts both scopes and triggers fresh loads across both mounted hooks.
    version = 2;
    act(() => {
      invalidateProviderModelCatalog('claude');
    });

    await waitFor(() => {
      expect(providersHook.result.current.catalog?.DEFAULT).toBe('claude-custom');
      expect(personalAgentHook.result.current.catalog?.DEFAULT).toBe('claude-custom');
    });
    expect(providerModelsMock).toHaveBeenCalledTimes(2);
    expect(personalAgentModelsMock).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight pre-invalidation response from polluting the cache', async () => {
    let resolveStale!: (response: Response) => void;
    providerModelsMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: { models: makeCatalog('fresh-model', 'Fresh Model') },
      }));

    const staleRequest = fetchSharedProviderModels('providers', 'claude', '/repo');
    invalidateProviderModelCatalog('claude');

    resolveStale(jsonResponse({
      success: true,
      data: { models: makeCatalog('stale-model', 'Stale Model') },
    }));
    await staleRequest;

    // Stale response must NOT have been cached, so the next fetch reads the fresh catalog.
    const next = await fetchSharedProviderModels('providers', 'claude', '/repo');
    expect(next?.DEFAULT).toBe('fresh-model');
    expect(providerModelsMock).toHaveBeenCalledTimes(2);
  });

  it('clears cached catalogs and reloads mounted hooks when the active account switches', async () => {
    setActiveAuthUserKey('user-a');
    let currentAccount = 'user-a';

    personalAgentModelsMock.mockImplementation(async () => jsonResponse(
      currentAccount === 'user-a'
        ? makeCatalog('user-a-model', 'User A Model')
        : makeCatalog('user-b-model', 'User B Model'),
    ));

    const { result } = renderHook(() => useProviderModelCatalogEntry('personal-agent', 'claude'));
    await waitFor(() => {
      expect(result.current.catalog?.DEFAULT).toBe('user-a-model');
    });

    currentAccount = 'user-b';
    act(() => {
      setActiveAuthUserKey('user-b');
    });

    await waitFor(() => {
      expect(result.current.catalog?.DEFAULT).toBe('user-b-model');
    });
    expect(personalAgentModelsMock).toHaveBeenCalledTimes(2);
  });
});
