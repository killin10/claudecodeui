import { useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import { subscribeToAuthUserKey } from '@/shared/authToken';
import { ALL_PROVIDERS } from '@/shared/constants';
import type {
  LLMProvider,
  ProviderAuthStatus,
  ProviderAuthStatusMap,
  ProviderAuthSubscriptionOverride,
} from '@/shared/types';

const createInitialProviderAuthStatusMap = (loading = true): ProviderAuthStatusMap => ({
  antigravity: { authenticated: null, email: null, method: null, error: null, loading },
  pi: { authenticated: null, email: null, method: null, error: null, loading },
  claude: { authenticated: false, email: null, method: null, error: null, loading },
  cursor: { authenticated: false, email: null, method: null, error: null, loading },
  codex: { authenticated: false, email: null, method: null, error: null, loading },
  opencode: { authenticated: false, email: null, method: null, error: null, loading },
});

type ProviderAuthStatusPayload = {
  authenticated?: boolean | null;
  installed?: boolean;
  email?: string | null;
  method?: string | null;
  error?: string | null;
  subscriptionOverride?: ProviderAuthSubscriptionOverride | null;
  installedVersion?: string | null;
};

type ProviderAuthStatusApiResponse = {
  success: boolean;
  data: ProviderAuthStatusPayload;
};

const FALLBACK_STATUS_ERROR = 'Failed to check authentication status';
const FALLBACK_UNKNOWN_ERROR = 'Unknown error';

const toErrorMessage = (error: unknown): string => (
  error instanceof Error ? error.message : FALLBACK_UNKNOWN_ERROR
);

const toProviderAuthStatus = (
  payload: ProviderAuthStatusPayload,
  fallbackError: string | null = null,
): ProviderAuthStatus => ({
  authenticated: payload.authenticated === null ? null : Boolean(payload.authenticated),
  ...(typeof payload.installed === 'boolean' ? { installed: payload.installed } : {}),
  email: payload.email ?? null,
  method: payload.method ?? null,
  error: payload.error ?? fallbackError,
  loading: false,
  // Only the Claude provider ever sends this, and only while a key is bypassing
  // a valid subscription login; keep the key absent otherwise so the shape
  // matches the initial/error statuses above.
  ...(payload.subscriptionOverride ? { subscriptionOverride: payload.subscriptionOverride } : {}),
  // Servers older than this field leave it out; keep it absent rather than
  // claiming the version is unknown.
  ...(payload.installedVersion !== undefined ? { installedVersion: payload.installedVersion } : {}),
});

// Shared checked/loading provider statuses across all mounted hooks (Settings, Onboarding, ExecutionSelect).
let sharedAuthStatuses: Partial<Record<LLMProvider, ProviderAuthStatus>> = {};
// Per-provider sequence counter so a slower earlier auth probe (for example
// `agy usage`) cannot overwrite a newer post-login auth check result from any caller.
let providerRequestSeq: Partial<Record<LLMProvider, number>> = {};
// Monotonic epoch incremented on account switches and test resets to discard in-flight probes from prior sessions.
let storeEpoch = 0;
// Subscribers notified whenever any provider auth status transitions.
const subscribers = new Set<() => void>();
// Cached snapshots for `useSyncExternalStore`, preserving `initialLoading` for unchecked providers.
let snapshotWithInitialLoading: ProviderAuthStatusMap = createInitialProviderAuthStatusMap(true);
let snapshotWithoutInitialLoading: ProviderAuthStatusMap = createInitialProviderAuthStatusMap(false);

const rebuildSnapshots = (): void => {
  const loadingTrueMap = createInitialProviderAuthStatusMap(true);
  const loadingFalseMap = createInitialProviderAuthStatusMap(false);
  for (const provider of ALL_PROVIDERS) {
    const status = sharedAuthStatuses[provider];
    if (status) {
      loadingTrueMap[provider] = status;
      loadingFalseMap[provider] = status;
    }
  }
  snapshotWithInitialLoading = loadingTrueMap;
  snapshotWithoutInitialLoading = loadingFalseMap;
};

const notifySubscribers = (): void => {
  for (const subscriber of subscribers) {
    subscriber();
  }
};

const resetSharedAuthStore = (): void => {
  storeEpoch += 1;
  sharedAuthStatuses = {};
  providerRequestSeq = {};
  rebuildSnapshots();
  notifySubscribers();
};

subscribeToAuthUserKey(() => {
  resetSharedAuthStore();
});

const subscribeToProviderAuthStatus = (listener: () => void): () => void => {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
};

const getSnapshotWithInitialLoading = (): ProviderAuthStatusMap => snapshotWithInitialLoading;
const getSnapshotWithoutInitialLoading = (): ProviderAuthStatusMap => snapshotWithoutInitialLoading;

const setProviderLoading = (provider: LLMProvider): void => {
  const previous = sharedAuthStatuses[provider] ?? snapshotWithoutInitialLoading[provider];
  sharedAuthStatuses = {
    ...sharedAuthStatuses,
    [provider]: {
      ...previous,
      loading: true,
      error: null,
    },
  };
  rebuildSnapshots();
  notifySubscribers();
};

const setProviderStatus = (provider: LLMProvider, status: ProviderAuthStatus): void => {
  sharedAuthStatuses = {
    ...sharedAuthStatuses,
    [provider]: status,
  };
  rebuildSnapshots();
  notifySubscribers();
};

const checkProviderAuthStatus = async (provider: LLMProvider): Promise<ProviderAuthStatus> => {
  const startEpoch = storeEpoch;
  const requestSeq = (providerRequestSeq[provider] ?? 0) + 1;
  providerRequestSeq[provider] = requestSeq;
  setProviderLoading(provider);

  const isLatest = () => storeEpoch === startEpoch && providerRequestSeq[provider] === requestSeq;

  try {
    const response = await api.providers.authStatus(provider);

    if (!response.ok) {
      const status: ProviderAuthStatus = {
        authenticated: false,
        email: null,
        method: null,
        loading: false,
        error: FALLBACK_STATUS_ERROR,
      };
      if (isLatest()) {
        setProviderStatus(provider, status);
      }
      return status;
    }

    const payload = (await response.json()) as ProviderAuthStatusApiResponse;
    const status = toProviderAuthStatus(payload.data);
    if (isLatest()) {
      setProviderStatus(provider, status);
    }
    return status;
  } catch (caughtError) {
    console.error(`Error checking ${provider} auth status:`, caughtError);
    const status: ProviderAuthStatus = {
      authenticated: false,
      email: null,
      method: null,
      loading: false,
      error: toErrorMessage(caughtError),
    };
    if (isLatest()) {
      setProviderStatus(provider, status);
    }
    return status;
  }
};

const refreshProviderAuthStatuses = async (providers: readonly LLMProvider[] = ALL_PROVIDERS) => {
  await Promise.all(providers.map((provider) => checkProviderAuthStatus(provider)));
};

type UseProviderAuthStatusOptions = {
  initialLoading?: boolean;
};

/**
 * Subscribes a component to the shared CLI provider auth-status store.
 * Used by `Onboarding`, `useSettingsController`, and `ExecutionSelect` so login updates
 * propagate immediately across every mounted surface.
 */
export function useProviderAuthStatus(
  { initialLoading = true }: UseProviderAuthStatusOptions = {},
) {
  // Subscribes to the shared module store while preserving per-caller `initialLoading` for unchecked providers.
  const providerAuthStatus = useSyncExternalStore(
    subscribeToProviderAuthStatus,
    initialLoading ? getSnapshotWithInitialLoading : getSnapshotWithoutInitialLoading,
  );

  return {
    providerAuthStatus,
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  };
}

/** Clears the shared provider auth status store and sequence guards for deterministic test isolation. */
export function resetProviderAuthStatusStoreForTests(): void {
  resetSharedAuthStore();
}
