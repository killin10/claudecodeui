import { useLayoutEffect, useRef } from 'react';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';

/** The URL selects the document or patch. Only its pixel offset belongs to this particular tab. */
export function useReviewScroll<T extends HTMLElement>(position?: string[]) {
  const { owner } = useMainPresence();
  const ref = useRef<T>(null);
  const key = position && 'roz:scroll:' + JSON.stringify([owner, ...position]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !key) return;
    const patch = root.querySelector<HTMLElement>('.roz-diff-patch');
    const pane = () => patch && getComputedStyle(patch).overflowY === 'auto' ? patch : root;
    try { pane().scrollTop = Number(sessionStorage.getItem(key)) || 0; } catch { /* Optional position. */ }
    const save = () => {
      try { sessionStorage.setItem(key, String(pane().scrollTop)); } catch { /* Storage unavailable. */ }
    };
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [key]);
  return ref;
}
