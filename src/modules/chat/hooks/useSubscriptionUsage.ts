import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { api, readApiJson } from '@/shared/api';
import { getActiveAuthUserKey, subscribeToAuthUserKey } from '@/shared/authToken';
import { SUBSCRIPTION_PROVIDERS } from '@/shared/constants';
import type { SubscriptionUsage, SubscriptionUsageProvider } from '@/shared/types';

type Snapshot = Partial<Record<SubscriptionUsageProvider, SubscriptionUsage>>;

let cachedSnapshot: { userKey: string; values: Snapshot } | null = null;

function readCachedSnapshot(userKey: string | null): Snapshot {
  return userKey && cachedSnapshot?.userKey === userKey ? cachedSnapshot.values : {};
}

async function load(provider: SubscriptionUsageProvider, refresh: boolean) {
  const response = await api.providers.subscriptionUsage(provider, refresh);
  return (await readApiJson<{ data: SubscriptionUsage }>(response)).data;
}

/**
 * Fetches and caches per-provider subscription quota snapshots for the signed-in
 * account. Used by `SubscriptionUsagePanel` to render quotas independently and
 * restore the last snapshot immediately on reopen.
 */
export function useSubscriptionUsage() {
  // Active account key published via shared auth state so caches isolate accounts without importing the auth module.
  const userKey = useSyncExternalStore(subscribeToAuthUserKey, getActiveAuthUserKey);
  // Last known quota snapshot for the active account so reopening the modal renders immediately.
  const [values, setValues] = useState<Snapshot>(() => readCachedSnapshot(userKey));
  // Per-provider fetch failure flags so one broken provider never hides the others.
  const [errors, setErrors] = useState<Partial<Record<SubscriptionUsageProvider, boolean>>>({});
  // Tracks whether any provider request in the current load or manual refresh is still in flight.
  const [isLoading, setLoading] = useState(true);
  // Incremented on manual refresh clicks to re-trigger the effect with cache bypass.
  const [refreshCount, setRefreshCount] = useState(0);
  const pendingForceRefreshRef = useRef(false);
  const lastUserKeyRef = useRef(userKey);

  useEffect(() => {
    let cancelled = false;
    const sameUser = lastUserKeyRef.current === userKey;
    const forceRefresh = sameUser && pendingForceRefreshRef.current;
    pendingForceRefreshRef.current = false;
    lastUserKeyRef.current = userKey;

    if (!userKey || cachedSnapshot?.userKey !== userKey) {
      cachedSnapshot = null;
    }

    const run = async () => {
      setLoading(true);
      setErrors({});
      if (!forceRefresh) {
        setValues(readCachedSnapshot(userKey));
      }
      await Promise.all(SUBSCRIPTION_PROVIDERS.map(async (provider) => {
        try {
          const usage = await load(provider, forceRefresh);
          if (cancelled) return;
          if (userKey) {
            cachedSnapshot = {
              userKey,
              values: { ...readCachedSnapshot(userKey), [usage.provider]: usage },
            };
          }
          setValues((previous) => ({ ...previous, [usage.provider]: usage }));
        } catch {
          if (!cancelled) setErrors((previous) => ({ ...previous, [provider]: true }));
        }
      }));
      if (!cancelled) setLoading(false);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [refreshCount, userKey]);

  const refresh = useCallback(() => {
    pendingForceRefreshRef.current = true;
    setRefreshCount((count) => count + 1);
  }, []);

  return { values, errors, isLoading, refresh };
}
