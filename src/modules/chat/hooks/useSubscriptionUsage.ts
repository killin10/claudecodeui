import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { api, readApiJson } from '@/shared/api';
import type { SubscriptionUsage } from '@/shared/types';

export const subscriptionProviders = ['antigravity', 'codex', 'zai'] as const;
type Provider = SubscriptionUsage['provider'];
type Snapshot = Partial<Record<Provider, SubscriptionUsage>>;
const snapshots = new WeakMap<object, Snapshot>();

async function load(provider: Provider, refresh: boolean, tier = false) {
  const response = await api.providers.subscriptionUsage(provider, refresh, tier);
  return (await readApiJson<{ data: SubscriptionUsage }>(response)).data;
}

export function useSubscriptionUsage() {
  const { user } = useAuth();
  const [values, setValues] = useState<Snapshot>(() => (user ? snapshots.get(user) : undefined) ?? {});
  const [errors, setErrors] = useState<Partial<Record<Provider, boolean>>>({});
  const [isLoading, setLoading] = useState(true);
  const generation = useRef(0);

  const request = useCallback(async (refresh: boolean) => {
    const id = ++generation.current;
    setLoading(true);
    setErrors({});
    if (!refresh) setValues((user ? snapshots.get(user) : undefined) ?? {});
    function publish(usage: SubscriptionUsage) {
      if (id !== generation.current) return;
      if (user) snapshots.set(user, { ...snapshots.get(user), [usage.provider]: usage });
      setValues(previous => ({ ...previous, [usage.provider]: usage }));
    }
    await Promise.all(subscriptionProviders.map(async provider => {
      try {
        const usage = await load(provider, refresh);
        if (id !== generation.current) return;
        publish(usage);
        if (provider === 'antigravity' && usage.status === 'ok' && !usage.plan) {
          // Metadata must never keep the quota refresh spinner running.
          void load(provider, false, true).then(result => {
            if (result.plan && result.observedAt === usage.observedAt) publish({ ...usage, plan: result.plan });
          }).catch(() => {});
        }
      } catch {
        if (id === generation.current) setErrors(previous => ({ ...previous, [provider]: true }));
      }
    }));
    if (id === generation.current) setLoading(false);
  }, [user]);

  useEffect(() => {
    void request(false);
    return () => { generation.current++; };
  }, [request]);

  return { values, errors, isLoading, refresh: () => request(true) };
}
