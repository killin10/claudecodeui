import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { api, readApiJson } from '@/shared/api';
import { SUBSCRIPTION_PROVIDERS } from '@/shared/constants';
import type { SubscriptionUsage } from '@/shared/types';

type Provider = SubscriptionUsage['provider'];
type Snapshot = Partial<Record<Provider, SubscriptionUsage>>;

const snapshotsByUserId = new Map<string, Snapshot>();

async function load(provider: Provider, refresh: boolean) {
  const response = await api.providers.subscriptionUsage(provider, refresh);
  return (await readApiJson<{ data: SubscriptionUsage }>(response)).data;
}

/**
 * Fetches and caches per-provider subscription quota snapshots for the signed-in
 * account. Used by `SubscriptionUsagePanel` to render quotas independently and
 * restore the last snapshot immediately on reopen.
 */
export function useSubscriptionUsage() {
  const { user } = useAuth();
  const userKey = user?.id != null ? String(user.id) : null;
  // Last known quota snapshot per provider for this account so reopening the modal renders immediately.
  const [values, setValues] = useState<Snapshot>(() => (userKey ? snapshotsByUserId.get(userKey) : undefined) ?? {});
  // Per-provider fetch failure flags so one broken provider never hides the others.
  const [errors, setErrors] = useState<Partial<Record<Provider, boolean>>>({});
  // Tracks whether any provider request in the current load or manual refresh is still in flight.
  const [isLoading, setLoading] = useState(true);
  // Tracks manual cache-bypass refresh triggers scoped to the active account so effects cancel cleanly.
  const [refreshRequest, setRefreshRequest] = useState<{ userKey: string | null; count: number }>({
    userKey,
    count: 0,
  });

  useEffect(() => {
    let cancelled = false;
    const forceRefresh = refreshRequest.userKey === userKey && refreshRequest.count > 0;
    if (!userKey) {
      snapshotsByUserId.clear();
    }
    const run = async () => {
      setLoading(true);
      setErrors({});
      if (!forceRefresh) setValues((userKey ? snapshotsByUserId.get(userKey) : undefined) ?? {});
      await Promise.all(SUBSCRIPTION_PROVIDERS.map(async provider => {
        try {
          const usage = await load(provider, forceRefresh);
          if (cancelled) return;
          if (userKey) {
            snapshotsByUserId.set(userKey, { ...snapshotsByUserId.get(userKey), [usage.provider]: usage });
          }
          setValues(previous => ({ ...previous, [usage.provider]: usage }));
        } catch {
          if (!cancelled) setErrors(previous => ({ ...previous, [provider]: true }));
        }
      }));
      if (!cancelled) setLoading(false);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [refreshRequest, userKey]);

  const refresh = useCallback(() => {
    setRefreshRequest((previous) => ({
      userKey,
      count: previous.userKey === userKey ? previous.count + 1 : 1,
    }));
  }, [userKey]);

  return { values, errors, isLoading, refresh };
}
