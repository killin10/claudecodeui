import { useEffect, useRef, useState } from 'react';
import type { RozDigestExclusion } from '@shared/roz';
import { api, readApiJson } from '@/shared/api';

/** SessionOptions reads the current owner's effective rules only when its menu opens. */
export function useDigestExclusion(sessionId: string) {
  // Only display a confirmed server state for this menu opening.
  const [state,setState] = useState<RozDigestExclusion>();
  // Suppress duplicate mutations and allow retrying a failed update in-place.
  const [busy,setBusy] = useState(false);
  // Keep mutation errors next to the action rather than claiming success.
  const [error,setError] = useState('');
  const version = useRef(0);
  useEffect(() => () => { ++version.current; }, [sessionId]);
  async function open(show: boolean) {
    const request = ++version.current;
    setState(undefined); setBusy(false); setError('');
    if (!show) return;
    try {
      const data = await readApiJson<RozDigestExclusion>(await api.roz.digestExclusion(sessionId));
      if (request === version.current) setState(data);
    } catch { /* Not every sidebar row is an ordinary, digest-visible session. */ }
  }
  async function toggle() {
    if (!state || busy) return;
    const request = version.current;
    setBusy(true); setError('');
    try {
      const data = await readApiJson<RozDigestExclusion>(await api.roz.digestExclude(sessionId,!state.excluded));
      if (request === version.current) setState(data);
    } catch (err) { if (request === version.current) setError((err as Error).message); }
    finally { if (request === version.current) setBusy(false); }
  }
  return { state, open, toggle, busy, error };
}
