import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

import { ROZ_THREAD_ID } from '@/shared/constants';

function valid(value: string | null) {
  return value && ROZ_THREAD_ID.test(value) ? value : 'main';
}

/** AccountPresence remounts on account changes, including when storage is unavailable. */
export function useLastConversation(owner: string) {
  const key = 'roz.lastConversation:v1:' + encodeURIComponent(owner);
  const { key: visit } = useLocation();
  // Store only a conversation id; this is also the fallback in private browsing.
  const [last, setLast] = useState(() => {
    try { return valid(localStorage.getItem(key)); } catch { return 'main'; }
  });
  // Tasks and Settings return to this workspace, even after another tab changes the account target.
  const [workspace, setWorkspace] = useState<string>();
  const superseded = useRef<string>();
  useLayoutEffect(() => {
    superseded.current = undefined;
    function sync(event: StorageEvent) {
      if (event.key !== key && event.key !== null) return;
      superseded.current = visit;
      setLast(valid(event.newValue));
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key, visit]);

  const remember = useCallback((id?: string) => {
    if (id && !ROZ_THREAD_ID.test(id)) return;
    const target = id || 'main';
    setWorkspace(target);
    if (superseded.current === visit) return;
    setLast(target);
    try { localStorage.setItem(key, target); } catch { /* Keep the in-memory target. */ }
  }, [key, visit]);

  const forget = useCallback((id: string) => {
    setWorkspace(previous => previous === id ? undefined : previous);
    setLast(previous => previous === id ? 'main' : previous);
    try {
      if (localStorage.getItem(key) === id) localStorage.removeItem(key);
    } catch { /* Storage is optional. */ }
  }, [key]);

  return useMemo(() => ({
    last, workspace, remember, forget,
    entry: {
      to: last === 'main' ? '/roz' : '/roz?thread=' + last,
      state: { rozChat: true, rozRestore: { owner, target: last } },
    },
  }), [forget, last, workspace, owner, remember]);
}
