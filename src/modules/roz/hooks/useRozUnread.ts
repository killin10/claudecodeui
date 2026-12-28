import { useCallback, useLayoutEffect, useMemo, useState } from 'react';

import type { RozPresence } from '@shared/roz';

function stored(key: string) {
  try {
    const value = Number(localStorage.getItem(key));
    if (Number.isSafeInteger(value) && value > 0) return value;
  } catch { /* Storage may be unavailable in private browsing. */ }
  return 0;
}

/** Mounted under the account key. Presence never acknowledges a message or changes the model cursor. */
export function useRozUnread(owner: string) {
  const prefix = 'roz.lastRead:' + owner;
  const key = useCallback((id: string) => prefix + (id ? ':' + id : ''), [prefix]);
  // Retain per-conversation high water marks even if another tab writes an older acknowledgement.
  const [cursors, setCursors] = useState(new Map<string, { latest: number; read: number }>());
  const observe = useCallback((snapshot: RozPresence) => {
    setCursors(previous => {
      // A legacy Main-only response has no authority over Side Chat watermarks.
      const next = new Map<string, { latest: number; read: number }>(snapshot.threads ? undefined : previous);
      for (const { threadId, latestId } of [{ threadId: '', latestId: snapshot.latestId }, ...(snapshot.threads ?? [])]) {
        const current = previous.get(threadId);
        next.set(threadId, {
          latest: Math.max(current?.latest ?? 0, latestId),
          read: Math.max(current?.read ?? 0, stored(key(threadId))),
        });
      }
      return next;
    });
  }, [key]);
  const acknowledge = useCallback((id: string, through: number) => {
    if (document.visibilityState !== 'visible' || !Number.isSafeInteger(through) || through <= 0) return;
    const name = key(id);
    const next = Math.max(through, stored(name));
    try { localStorage.setItem(name, String(next)); } catch { /* Keep the in-memory watermark. */ }
    setCursors(previous => {
      const row = previous.get(id);
      if (!row || row.read >= next) return previous;
      return new Map(previous).set(id, { ...row, read: next });
    });
  }, [key]);
  useLayoutEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== prefix && !event.key?.startsWith(prefix + ':')) return;
      const id = event.key.slice(prefix.length + 1);
      const value = stored(key(id));
      setCursors(previous => {
        const row = previous.get(id);
        if (!row || row.read >= value) return previous;
        return new Map(previous).set(id, { ...row, read: value });
      });
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key, prefix]);
  const unreadIds = useMemo(() => new Set([...cursors].filter(([, row]) => row.latest > row.read).map(([id]) => id)), [cursors]);
  return { unreadIds, observe, acknowledge, cursors };
}
