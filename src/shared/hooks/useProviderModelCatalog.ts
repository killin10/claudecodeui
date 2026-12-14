import { useEffect, useState, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import { getActiveAuthUserKey, subscribeToAuthUserKey } from '@/shared/authToken';
import { isProjectScopedCatalog } from '@/shared/hooks/useProviderCapabilities';
import type { LLMProvider, ProviderCapabilitiesMap, ProviderModelsDefinition } from '@/shared/types';

type ProviderModelCatalogScope = 'providers' | 'roz';

type ProviderModelCatalogInvalidationEvent = {
  provider?: LLMProvider;
  source?: unknown;
  catalog?: ProviderModelsDefinition;
  renamed?: { from: string; to: string };
  reason: 'invalidation' | 'account-switch' | 'sign-out';
};

type ProviderModelCatalogInvalidationListener = (event: ProviderModelCatalogInvalidationEvent) => void;

type ProviderModelCatalogEntryState = {
  catalog: ProviderModelsDefinition | null;
  loading: boolean;
  error: string | null;
};

type AuthCatalogState = {
  userKey: string | null;
  signedOut: boolean;
};

type ProviderModelsEnvelope = {
  success?: boolean;
  data?: {
    models?: ProviderModelsDefinition;
  } | null;
  error?: unknown;
  details?: unknown;
  message?: unknown;
};

type RozModelsPayload = ProviderModelsDefinition & {
  success?: boolean;
  error?: unknown;
  details?: unknown;
  message?: unknown;
};

// Shared module-level cache keyed by `${scope}:${provider}:${scopedWorkspace}` so
// Chat, ScheduleForm, and ExecutionSelect share loaded catalogs and stay in sync on mutations.
const catalogCache = new Map<string, ProviderModelsDefinition>();
// Deduplicates concurrent identical fetches across mounted modules until the request settles.
const inFlightRequests = new Map<string, Promise<ProviderModelsDefinition | null>>();
// Subscribers notified whenever a provider's catalog is invalidated, signed out, or the active account changes.
const invalidationListeners = new Set<ProviderModelCatalogInvalidationListener>();
// Monotonic epochs prevent in-flight fetches started before an invalidation or account switch
// from populating the cache with stale data after they settle.
let globalCacheEpoch = 0;
const providerCacheEpochs = new Map<LLMProvider, number>();
// Tracks the last observed auth user key and explicit sign-out state atomically so `useSyncExternalStore`
// sees `{ userKey: null, signedOut: true }` on the exact render triggered by logout without firing `/models`.
let lastAuthUserKey: string | null = getActiveAuthUserKey();
let authCatalogState: AuthCatalogState = {
  userKey: lastAuthUserKey,
  signedOut: false,
};
const authCatalogListeners = new Set<() => void>();

const getAuthCatalogState = (): AuthCatalogState => authCatalogState;

const subscribeToAuthCatalogState = (listener: () => void): () => void => {
  authCatalogListeners.add(listener);
  return () => {
    authCatalogListeners.delete(listener);
  };
};

const notifyAuthCatalogListeners = (): void => {
  for (const listener of authCatalogListeners) {
    listener();
  }
};

const normalizeWorkspacePath = (workspacePath?: string | null): string => (
  workspacePath?.trim() || ''
);

const buildCatalogCacheKey = (
  scope: ProviderModelCatalogScope,
  provider: LLMProvider,
  workspacePath?: string | null,
  capabilities?: ProviderCapabilitiesMap | null,
): string => {
  const scopedWorkspace = isProjectScopedCatalog(provider, capabilities)
    ? normalizeWorkspacePath(workspacePath)
    : '';
  return `${scope}:${provider}:${scopedWorkspace}`;
};

const matchesProviderKey = (cacheKey: string, provider: LLMProvider): boolean => (
  cacheKey.startsWith(`providers:${provider}:`) || cacheKey.startsWith(`roz:${provider}:`)
);

const notifyInvalidationListeners = (event: ProviderModelCatalogInvalidationEvent): void => {
  for (const listener of invalidationListeners) {
    listener(event);
  }
};

const clearAllCatalogEntries = (): void => {
  globalCacheEpoch += 1;
  providerCacheEpochs.clear();
  catalogCache.clear();
  inFlightRequests.clear();
};

const clearProviderCatalogEntries = (provider: LLMProvider): void => {
  providerCacheEpochs.set(provider, (providerCacheEpochs.get(provider) ?? 0) + 1);
  for (const key of Array.from(catalogCache.keys())) {
    if (matchesProviderKey(key, provider)) {
      catalogCache.delete(key);
    }
  }
  for (const key of Array.from(inFlightRequests.keys())) {
    if (matchesProviderKey(key, provider)) {
      inFlightRequests.delete(key);
    }
  }
};

subscribeToAuthUserKey(() => {
  const previousKey = lastAuthUserKey;
  const nextKey = getActiveAuthUserKey();
  lastAuthUserKey = nextKey;
  const didSignOut = (previousKey !== null && nextKey === null) || nextKey === null;
  authCatalogState = {
    userKey: nextKey,
    signedOut: didSignOut,
  };
  clearAllCatalogEntries();
  notifyInvalidationListeners({ reason: didSignOut ? 'sign-out' : 'account-switch' });
  notifyAuthCatalogListeners();
});

const extractErrorMessage = (body: unknown, response: Response): string => {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const rawError = record.error ?? record.details;
    if (typeof rawError === 'string' && rawError.trim()) {
      return rawError;
    }
    if (rawError && typeof rawError === 'object' && !Array.isArray(rawError)) {
      const nestedMessage = (rawError as Record<string, unknown>).message;
      if (typeof nestedMessage === 'string' && nestedMessage.trim()) {
        return nestedMessage;
      }
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message;
    }
  }
  return response.statusText || `Request failed (${response.status ?? 0})`;
};

/**
 * Fetches a provider's model catalog through the shared cache with in-flight request deduplication.
 * Used by Chat (`useChatProviderState`), `ScheduleForm`, and `ExecutionSelect`.
 */
export function fetchSharedProviderModels(
  scope: ProviderModelCatalogScope,
  provider: LLMProvider,
  workspacePath?: string | null,
  capabilities?: ProviderCapabilitiesMap | null,
): Promise<ProviderModelsDefinition | null> {
  const normalizedWorkspace = normalizeWorkspacePath(workspacePath);
  const cacheKey = buildCatalogCacheKey(scope, provider, normalizedWorkspace, capabilities);

  const cached = catalogCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existingRequest = inFlightRequests.get(cacheKey);
  if (existingRequest) {
    return existingRequest;
  }

  const startGlobalEpoch = globalCacheEpoch;
  const startProviderEpoch = providerCacheEpochs.get(provider) ?? 0;

  const requestPromise = (async (): Promise<ProviderModelsDefinition | null> => {
    const response = scope === 'roz'
      ? await api.roz.models(
        provider,
        normalizedWorkspace ? { workspacePath: normalizedWorkspace } : undefined,
      )
      : await api.providers.models(provider, normalizedWorkspace || undefined);

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      if (response.ok === false) {
        throw new Error(extractErrorMessage(null, response));
      }
      throw new Error('Invalid JSON response');
    }

    if (scope === 'roz') {
      const payload = body as RozModelsPayload | null;
      if (response.ok === false || payload?.success === false) {
        throw new Error(extractErrorMessage(payload, response));
      }
      const catalog = payload && Array.isArray(payload.OPTIONS) ? payload : null;
      if (
        catalog
        && globalCacheEpoch === startGlobalEpoch
        && (providerCacheEpochs.get(provider) ?? 0) === startProviderEpoch
      ) {
        catalogCache.set(cacheKey, catalog);
      }
      return catalog;
    }

    const envelope = body as ProviderModelsEnvelope | null;
    if (response.ok === false || envelope?.success === false) {
      throw new Error(extractErrorMessage(envelope, response));
    }
    const catalog = envelope?.data?.models ?? null;
    if (
      catalog
      && globalCacheEpoch === startGlobalEpoch
      && (providerCacheEpochs.get(provider) ?? 0) === startProviderEpoch
    ) {
      catalogCache.set(cacheKey, catalog);
    }
    return catalog;
  })();

  inFlightRequests.set(cacheKey, requestPromise);
  const clearInFlight = () => {
    if (inFlightRequests.get(cacheKey) === requestPromise) {
      inFlightRequests.delete(cacheKey);
    }
  };
  requestPromise.then(clearInFlight, clearInFlight);

  return requestPromise;
}

/**
 * Evicts cached model catalogs across both `'providers'` and `'roz'` scopes
 * for one provider (or all providers when omitted) and notifies mounted subscribers to refresh.
 */
export function invalidateProviderModelCatalog(
  provider?: LLMProvider,
  options?: Pick<ProviderModelCatalogInvalidationEvent, 'source' | 'catalog' | 'renamed'> & { workspacePath?: string },
): void {
  if (provider) {
    clearProviderCatalogEntries(provider);
    if (options?.catalog) {
      catalogCache.set(buildCatalogCacheKey('providers', provider, options.workspacePath), options.catalog);
      // Roz may resolve an implicit workspace of its own; don't reuse a scoped provider response there.
      if (!isProjectScopedCatalog(provider)) catalogCache.set(buildCatalogCacheKey('roz', provider), options.catalog);
    }
    notifyInvalidationListeners({
      provider,
      ...options,
      reason: 'invalidation',
    });
    return;
  }

  clearAllCatalogEntries();
  notifyInvalidationListeners({
    source: options?.source,
    reason: 'invalidation',
  });
}

/**
 * Subscribes to shared model catalog invalidation and account-switch events.
 * Used by `useChatProviderState` and `useProviderModelCatalogEntry` to keep dropdowns synchronized.
 */
export function subscribeToProviderModelCatalogInvalidation(
  listener: ProviderModelCatalogInvalidationListener,
): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

/**
 * Subscribes a component to a single provider's cached model catalog entry and refreshes
 * automatically when that provider's catalog is invalidated or the signed-in account changes.
 * Used by `ExecutionSelect` and `ScheduleForm`.
 */
export function useProviderModelCatalogEntry(
  scope: ProviderModelCatalogScope,
  provider: LLMProvider | null | undefined,
  workspacePath?: string | null,
): ProviderModelCatalogEntryState {
  // Active account key and sign-out state published atomically so logout clears local state
  // on the same render without triggering unauthenticated `/models` fetches.
  const { userKey, signedOut } = useSyncExternalStore(
    subscribeToAuthCatalogState,
    getAuthCatalogState,
  );
  const normalizedWorkspace = normalizeWorkspacePath(workspacePath);
  const cacheKey = provider ? buildCatalogCacheKey(scope, provider, normalizedWorkspace) : null;

  // Stores the last resolved or failed catalog keyed by cacheKey + account so switching never flashes stale options.
  const [entryState, setEntryState] = useState<{
    key: string;
    userKey: string | null;
    catalog: ProviderModelsDefinition | null;
    loading: boolean;
    error: string | null;
  } | null>(() => {
    if (!cacheKey || signedOut) {
      return null;
    }
    const cached = catalogCache.get(cacheKey);
    return cached
      ? { key: cacheKey, userKey, catalog: cached, loading: false, error: null }
      : null;
  });

  // Incremented when a matching invalidation event arrives so the fetch effect re-runs cleanly.
  const [invalidationVersion, setInvalidationVersion] = useState(0);

  useEffect(() => subscribeToProviderModelCatalogInvalidation((event) => {
    if (event.reason === 'sign-out') {
      setEntryState(null);
      return;
    }
    if (event.reason === 'account-switch') {
      setEntryState(null);
      setInvalidationVersion((version) => version + 1);
      return;
    }
    if (!provider || (event.provider && event.provider !== provider)) {
      return;
    }
    setInvalidationVersion((version) => version + 1);
  }), [provider]);

  useEffect(() => {
    if (!provider || !cacheKey || signedOut || catalogCache.get(cacheKey)) {
      return undefined;
    }

    let cancelled = false;
    void fetchSharedProviderModels(scope, provider, normalizedWorkspace || undefined)
      .then((catalog) => {
        if (!cancelled) {
          setEntryState({
            key: cacheKey,
            userKey,
            catalog,
            loading: false,
            error: null,
          });
        }
      })
      .catch((caughtError: unknown) => {
        if (!cancelled) {
          setEntryState({
            key: cacheKey,
            userKey,
            catalog: null,
            loading: false,
            error: caughtError instanceof Error ? caughtError.message : 'Failed to load models',
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, invalidationVersion, normalizedWorkspace, provider, scope, signedOut, userKey]);

  if (!cacheKey || signedOut) {
    return { catalog: null, loading: false, error: null };
  }

  const cached = catalogCache.get(cacheKey);
  if (cached) {
    return { catalog: cached, loading: false, error: null };
  }

  if (entryState && entryState.key === cacheKey && entryState.userKey === userKey) {
    return {
      catalog: entryState.catalog,
      loading: entryState.loading,
      error: entryState.error,
    };
  }

  return { catalog: null, loading: true, error: null };
}

/** Clears the shared provider model catalog cache and in-flight map for deterministic test isolation. */
export function resetProviderModelCatalogCacheForTests(): void {
  lastAuthUserKey = getActiveAuthUserKey();
  authCatalogState = {
    userKey: lastAuthUserKey,
    signedOut: false,
  };
  clearAllCatalogEntries();
  notifyAuthCatalogListeners();
}
