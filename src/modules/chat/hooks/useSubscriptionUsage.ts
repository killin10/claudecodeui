import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { api, readApiJson } from '@/shared/api';
import type { SubscriptionUsage } from '@/shared/types';

/** Ordered list of subscription quota providers shown by `SubscriptionUsagePanel`. */
export const SUBSCRIPTION_PROVIDERS = ['antigravity', 'codex', 'zai'] as const;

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
  const generation = useRef(0);

  const request = useCallback(async (refresh: boolean) => {
    const id = ++generation.current;
    setLoading(true);
    setErrors({});
    if (!refresh) setValues((userKey ? snapshotsByUserId.get(userKey) : undefined) ?? {});
    function publish(usage: SubscriptionUsage) {
      if (id !== generation.current) return;
      if (userKey) {
        snapshotsByUserId.set(userKey, { ...snapshotsByUserId.get(userKey), [usage.provider]: usage });
      }
      setValues(previous => ({ ...previous, [usage.provider]: usage }));
    }
    await Promise.all(SUBSCRIPTION_PROVIDERS.map(async provider => {
      try {
        const usage = await load(provider, refresh);
        if (id !== generation.current) return;
        publish(usage);
      } catch {
        if (id === generation.current) setErrors(previous => ({ ...previous, [provider]: true }));
      }
    }));
    if (id === generation.current) setLoading(false);
  }, [userKey]);

  useEffect(() => {
    void request(false);
    return () => { generation.current++; };
  }, [request]);

  return { values, errors, isLoading, refresh: () => request(true) };
}
