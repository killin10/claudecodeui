import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import { flushSync } from 'react-dom';

/** How far beyond the viewport a transcript row keeps (or gains) its mounted content. */
const LAZY_ROW_VIEWPORT_MARGIN_PX = 1200;

export type LazyRowObserver = {
  /** Starts watching an element; returns the matching cleanup. */
  observe: (
    element: Element,
    onNearViewportChange: (isNearViewport: boolean) => void,
  ) => () => void;
};

/** Keep the row after the lowest expanding offscreen placeholder at its screen position. */
function updateRowsAtReadingPosition(
  container: HTMLDivElement | null,
  entries: IntersectionObserverEntry[],
  update: () => void,
) {
  if (!container || container.scrollTop <= 0) {
    update();
    return;
  }

  const viewport = container.getBoundingClientRect();
  const center = (viewport.top + viewport.bottom) / 2;
  let mountingAboveCenter = false;
  let lowestBottom = -Infinity;
  let anchor: Element | null = null;
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !container.contains(target)) continue;
    const { top, bottom } = target.getBoundingClientRect();
    if (top < center && bottom > viewport.top) mountingAboveCenter = true;
    if (bottom <= viewport.top && bottom >= lowestBottom) {
      lowestBottom = bottom;
      anchor = target.nextElementSibling;
    }
  }

  // Visible placeholders between the viewport edge and a just-centered hit can
  // shrink too. Preserve that hit only while it is still exactly at the center;
  // once the user scrolls, the ordinary offscreen anchor owns the viewport again.
  if (mountingAboveCenter) {
    for (const hit of container.querySelectorAll('[data-centered-card], .search-highlight-flash')) {
      const rect = hit.getBoundingClientRect();
      if (rect.height && Math.abs((rect.top + rect.bottom) / 2 - center) <= 1) {
        anchor = hit;
        break;
      }
    }
  }

  if (!anchor) {
    update();
    return;
  }

  // Keep measurement and commit in one observer callback so a later scroll
  // gesture cannot be mistaken for a layout shift. Native anchoring may have
  // already absorbed some or all of the difference.
  const previousTop = anchor.getBoundingClientRect().top;
  flushSync(update);
  if (!container.contains(anchor)) return;
  const shift = anchor.getBoundingClientRect().top - previousTop;
  if (shift) container.scrollTop += shift;
}

/**
 * One shared IntersectionObserver for every LazyMessageRow of a transcript,
 * rooted at its scroll container. Returns null where IntersectionObserver does
 * not exist (jsdom), which keeps every row permanently mounted — the
 * pre-existing behavior.
 */
export function useLazyRowObserver(
  scrollContainerRef: RefObject<HTMLDivElement>,
): LazyRowObserver | null {
  const observerRef = useRef<IntersectionObserver | null>(null);
  const callbacksRef = useRef(new Map<Element, (isNearViewport: boolean) => void>());
  const isSupported = typeof IntersectionObserver !== 'undefined';

  useEffect(() => () => {
    observerRef.current?.disconnect();
    observerRef.current = null;
  }, []);

  const notifyRows = useCallback((observerEntries: IntersectionObserverEntry[]) => {
    for (const entry of observerEntries) {
      // A zero-sized rect means the row is inside a display:none subtree
      // (the Chat tab is hidden), not that the user scrolled away — keep
      // the row's state, and its recorded height, intact.
      if (
        !entry.isIntersecting
        && entry.boundingClientRect.width === 0
        && entry.boundingClientRect.height === 0
      ) {
        continue;
      }
      callbacksRef.current.get(entry.target)?.(entry.isIntersecting);
    }
  }, []);

  const observe = useCallback<LazyRowObserver['observe']>((element, onNearViewportChange) => {
    if (!observerRef.current) {
      observerRef.current = new IntersectionObserver((observerEntries) => {
        updateRowsAtReadingPosition(scrollContainerRef.current, observerEntries, () => notifyRows(observerEntries));
      }, {
        root: scrollContainerRef.current,
        rootMargin: `${LAZY_ROW_VIEWPORT_MARGIN_PX}px 0px`,
      });
    }

    callbacksRef.current.set(element, onNearViewportChange);
    observerRef.current.observe(element);
    return () => {
      callbacksRef.current.delete(element);
      observerRef.current?.unobserve(element);
    };
  }, [notifyRows, scrollContainerRef]);

  // Identity-stable so each row's observe effect runs once, not per render.
  return useMemo(() => (isSupported ? { observe } : null), [isSupported, observe]);
}
