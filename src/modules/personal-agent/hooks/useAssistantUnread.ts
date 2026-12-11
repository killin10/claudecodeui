import { useCallback, useLayoutEffect, useRef, useState } from 'react';

function readCursor(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** The server's timeline IDs span executor generations. Only the read watermark needs persistence. */
export function useAssistantUnread(owner: string, chatOpen: boolean) {
  const key = 'assistant.lastRead:' + owner;
  const viewing = useRef(false);
  // Keep synchronous watermarks: socket frames, focus and navigation can precede the next render.
  const latest = useRef(0);
  const read = useRef<number | null>(null);
  // Expose only the membership change, not each incoming timeline ID, to the workspace.
  const [unread, setUnread] = useState(false);

  const observe = useCallback((id: number, live = false) => {
    if (!Number.isSafeInteger(id) || id < 0) return;
    latest.current = Math.max(latest.current, id);
    const stored = readCursor(key);
    const previous = Math.max(read.current ?? -1, stored ?? -1);
    const visible = viewing.current && document.visibilityState === 'visible';
    // First install takes existing history as its baseline, never a genuinely live message.
    const next = visible || (previous < 0 && !live) ? Math.max(previous, latest.current) : Math.max(0, previous);
    read.current = next;
    if (stored !== next) {
      try { localStorage.setItem(key, String(next)); } catch { /* in-memory cursor still works */ }
    }
    setUnread(latest.current > next);
  }, [key]);

  useLayoutEffect(() => {
    viewing.current = chatOpen;
    const reconcile = () => {
      // Do not initialize a zero baseline before the first snapshot arrives.
      if (latest.current || read.current !== null) observe(latest.current);
    };
    reconcile();
    const onStorage = (event: StorageEvent) => { if (event.key === key) reconcile(); };
    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('focus', reconcile);
    window.addEventListener('storage', onStorage);
    return () => {
      document.removeEventListener('visibilitychange', reconcile);
      window.removeEventListener('focus', reconcile);
      window.removeEventListener('storage', onStorage);
    };
  }, [chatOpen, key, observe]);
  return { unread, observe };
}
