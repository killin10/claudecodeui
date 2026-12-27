import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useThreadReadOnly } from '@/modules/roz/context/RozPresenceContext';
import type { RozDetail, RozTask } from '@shared/roz';

/** Session contexts lack origin. A historical task may be outside the live overview page. */
export function useTaskOrigin(id?: string, known?: RozTask) {
  // Refuse replies until the immutable task origin is resolved for this exact id.
  const [resolved, setResolved] = useState<RozTask>();
  const origin = known ?? (resolved?.id === id ? resolved : undefined);
  useEffect(() => {
    if (!id || origin) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const { task } = await readApiJson<RozDetail>(await api.roz.taskDetail(id!, { signal }));
      if (!signal.aborted) setResolved(task);
    }
    void load().catch(() => { /* Remain read-only when offline. */ });
    return () => controller.abort();
  }, [id, origin]);
  const archived = useThreadReadOnly(origin?.originThreadId);
  return { origin, readOnly: !origin || archived };
}
