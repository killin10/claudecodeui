import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { createClientToken, extendedWaitDeadline } from '@/shared/utils';
import type { RozTaskListItem } from '@shared/roz';

type Action = 'reschedule' | 'run_now' | 'rotate_session' | 'pause' | 'resume' | 'stop' | 'delete';

/** Keep the operation alive across filter changes, but never refresh a subsequent detail route. */
export function useTaskListCommand(refresh: () => Promise<void>) {
  // Serialize quick actions through their final list refresh.
  const [busy, setBusy] = useState(false);
  // A row may move to a collapsed group while the request is in flight.
  const [error, setError] = useState('');
  const pending = useRef<{ key: string; token: string }>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const send = useCallback(async (task: RozTaskListItem, action: Action, archivePrevious = true) => {
    if (busy || task.deletion || task.worktree?.state === 'removing') return;
    setBusy(true);
    setError('');
    const payload = { action, revision: task.revision, ...(action === 'rotate_session' && { archivePrevious }),
      ...(action === 'reschedule' && { timezone: task.trackingZone,
        deadline: extendedWaitDeadline(task.deadline) }) };
    // Reuse the idempotency key if a transport error hides the command receipt.
    const key = JSON.stringify([task.id, payload]);
    if (pending.current?.key !== key) pending.current = { key, token: createClientToken() };
    try {
      await readApiJson(await api.roz.taskCommand(task.id, { ...payload, requestId: pending.current.token }));
      pending.current = undefined;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      if (mounted.current) await refresh();
      setBusy(false);
    }
  }, [busy, refresh]);

  // Hover changes only affect related rows; keep menu props stable for the others.
  return useMemo(() => ({ send, busy, error, clearError: () => setError('') }), [send, busy, error]);
}
