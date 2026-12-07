import { useCallback } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { Schedule } from '@/shared/types';
import { useScheduleFeed } from '@/modules/schedules/hooks/useScheduleFeed';

/**
 * Schedules page keeps loaded pages current via the shared live schedule feed.
 */
export function useSchedules() {
  const fetchPage = useCallback(
    async (token?: string) => readApiJson<{ items: Schedule[]; nextToken: string | null }>(await api.schedules.list(token)),
    [],
  );
  const { items, nextToken, error, loading, refresh, more } = useScheduleFeed(fetchPage);
  return { items, nextToken, error, loading, refresh, more };
}
