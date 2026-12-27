import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { transcriptReadingCache } from '@/modules/chat/utils/transcriptReadingCache';
import { MAX_OLDER_PAGES } from '@/shared/constants';
import type { ChatHostExtension, ChatMessage, TranscriptReadingPosition } from '@/shared/types';
import { transcriptRowKeys } from '@/shared/utils';

const ROWS = '[data-message-key], [data-quote-host][id]';

type Restore = {
  position: TranscriptReadingPosition;
  pages: number;
  fetching: boolean;
  frame?: number;
};

type ReadingOptions = {
  sessionId?: string;
  observer?: boolean;
  active: boolean;
  ready: boolean;
  host?: ChatHostExtension;
  containerRef: RefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  visibleCount: number;
  setVisibleCount: Dispatch<SetStateAction<number>>;
  setScrolledUp: (up: boolean) => void;
  hasMore: boolean;
  fetchPage: (current: () => boolean) => Promise<boolean>;
};

function firstVisibleRow(container: HTMLElement) {
  const top = container.getBoundingClientRect().top;
  const rows = container.querySelectorAll<HTMLElement>(ROWS);
  // A fully expanded transcript can contain thousands of lazy wrappers.
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < rows.length; i++) {
    const row = rows[i];
    const rect = row.getBoundingClientRect();
    if (rect.top >= top + container.clientHeight) break;
    if (rect.height > 0) return { row, offset: rect.top - top };
  }
}

function locate(container: HTMLElement, position: TranscriptReadingPosition) {
  const { anchor, timestamp } = position;
  let fallback: HTMLElement | undefined;
  for (const row of container.querySelectorAll<HTMLElement>(ROWS)) {
    if (row.id ? 'host:' + row.id === anchor : row.dataset.messageKey?.split(' ').includes(anchor)) return row;
    // Some provider history readers regenerate ids. Match the timestamp on
    // the outer wrapper, not a nested tool or quote with the same time.
    if (!timestamp) continue;
    if (!row.id && row.dataset.messageTimestamp === timestamp) fallback ??= row;
    // A native Roz turn can become a read-only archive row after rotation.
    if (row.dataset.archiveTime && Number(row.dataset.archiveTime) === Date.parse(timestamp)) fallback ??= row;
  }
  return fallback;
}

/** Restore one visit only. Input, explicit navigation and a new visit invalidate all asynchronous work. */
export function useTranscriptReadingPosition({
  sessionId, observer, active, ready, host, containerRef, messages, visibleCount,
  setVisibleCount, setScrolledUp, hasMore, fetchPage,
}: ReadingOptions) {
  const history = host?.readingHistory;
  const key = sessionId ? (history ? 'host:' + history.key : 'session:' + sessionId) : null;
  const pending = useRef<Restore | null>(null);
  const userInput = useRef(false);
  // A wheel/key press alone may belong to an inner tool card. Require actual pane movement.
  const upwardFrom = useRef<number | null>(null);
  const boundSession = useRef(sessionId);
  const cancel = useCallback(() => {
    const frame = pending.current?.frame;
    if (frame !== undefined) cancelAnimationFrame(frame);
    pending.current = null;
    userInput.current = false;
    upwardFrom.current = null;
  }, []);

  useLayoutEffect(() => {
    boundSession.current = sessionId;
    const position = active && key && transcriptReadingCache.get(key);
    if (position) {
      pending.current = { position, pages: 0, fetching: false };
      setScrolledUp(true);
    }
    return cancel;
  }, [active, cancel, key, sessionId, setScrolledUp]);

  const jump = useCallback(() => {
    cancel();
    if (key) transcriptReadingCache.delete(key);
    setScrolledUp(true);
  }, [cancel, key, setScrolledUp]);

  useLayoutEffect(() => {
    if (active && host?.activeTimelineAnchorId) jump();
  }, [active, host?.activeTimelineAnchorId, jump, sessionId]);

  const reset = useCallback(() => {
    if (key) transcriptReadingCache.delete(key);
    // An upload started in a different transcript may finish after navigation.
    if (boundSession.current !== sessionId) return;
    cancel();
    setScrolledUp(false);
  }, [cancel, key, sessionId, setScrolledUp]);

  // scroll fires for layout corrections, initial scroll, and clamping when a
  // session is replaced. None of those is evidence of a reader moving away.
  useLayoutEffect(() => {
    const pane = containerRef.current;
    // Observers have no cache key, but live rows can arrive before the first page settles.
    if (!active || !pane || (!observer && (!ready || !key))) return;
    // A passive wheel/touch listener can run *after* compositor scrolling in Chromium.
    let lastTop = pane.scrollTop;
    const rememberTop = () => { lastTop = pane.scrollTop; };
    let touchY = 0;
    let expiry: number | undefined;
    const release = () => {
      window.clearTimeout(expiry);
      userInput.current = false;
      upwardFrom.current = null;
    };
    const takeControl = (event: Event) => {
      let up = false;
      if (event instanceof KeyboardEvent) {
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
        up = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey);
      } else if (event.type === 'pointerdown') {
        if (event.target !== pane) return;
        const pointer = event as PointerEvent;
        const rect = pane.getBoundingClientRect();
        // Overlay scrollbars need not reserve client width; ignore clicks in the body.
        const gutter = Math.max(16, pane.offsetWidth - pane.clientWidth);
        if (observer && pointer.clientX > rect.left + gutter && pointer.clientX < rect.right - gutter) return;
        up = true;
      } else if (event.type === 'wheel') {
        up = (event as WheelEvent).deltaY < 0;
      } else if (observer) {
        const y = (event as TouchEvent).touches[0]?.clientY;
        if (y === undefined) return;
        up = y > touchY;
        touchY = y;
        if (event.type === 'touchstart') return;
      }
      cancel();
      userInput.current = true;
      if (observer) {
        upwardFrom.current = up ? Math.max(lastTop, pane.scrollTop) : null;
        // Nested scrolls and keys at a boundary need not generate a pane scrollend.
        window.clearTimeout(expiry);
        if (event.type !== 'pointerdown') expiry = window.setTimeout(release, 500);
      }
    };
    pane.addEventListener('scrollend', release);
    const events = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
    if (observer) {
      events.push('touchstart');
      pane.addEventListener('scroll', rememberTop);
      window.addEventListener('pointerup', release);
      window.addEventListener('pointercancel', release);
    }
    for (const event of events) pane.addEventListener(event, takeControl, { passive: true });
    return () => {
      release();
      pane.removeEventListener('scrollend', release);
      pane.removeEventListener('scroll', rememberTop);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      for (const event of events) pane.removeEventListener(event, takeControl);
    };
  }, [active, cancel, containerRef, key, observer, ready]);

  const record = useCallback((container: HTMLDivElement, nearBottom: boolean) => {
    if (!key || !ready || !userInput.current || !container.clientHeight || history?.loading) return;
    if (nearBottom) {
      transcriptReadingCache.delete(key);
      return;
    }
    const visible = firstVisibleRow(container);
    if (!visible) return;
    const { row, offset } = visible;
    transcriptReadingCache.set(key, {
      anchor: row.id ? 'host:' + row.id : row.dataset.messageKey?.split(' ')[0] ?? '',
      timestamp: row.dataset.messageTimestamp ?? '',
      anchorOffset: offset,
      scrollTop: Math.max(0, container.scrollTop),
      visibleMessageCount: Number.isFinite(visibleCount) ? visibleCount : messages.length,
    });
  }, [history?.loading, key, messages.length, ready, visibleCount]);

  // Recheck the committed DOM after each page/window expansion. Store updates
  // may render before fetchPage resolves, so only one request owns this visit.
  useEffect(() => {
    const restore = pending.current;
    const pane = containerRef.current;
    if (!restore || !active || !ready || !pane || history?.loading || restore.fetching || restore.frame !== undefined) return;
    const { position } = restore;
    const current = () => pending.current === restore;
    if (visibleCount < position.visibleMessageCount) {
      setVisibleCount(count => Math.max(count, position.visibleMessageCount));
      return;
    }
    const row = locate(pane, position);
    const index = row ? -1 : transcriptRowKeys(messages).indexOf(position.anchor);
    const needed = index < 0 ? messages.length : messages.length - index;
    if (!row && needed > visibleCount) {
      setVisibleCount(count => Math.max(count, needed));
      return;
    }
    // A row already in the window may be hidden (e.g. thinking disabled).
    // Neither shrinking the window nor fetching older pages can reveal it.
    if (!row && index < 0 && restore.pages < MAX_OLDER_PAGES) {
      if (hasMore) {
        restore.pages++;
        restore.fetching = true;
        void fetchPage(current).then((progress) => {
          if (!current()) return;
          restore.fetching = false;
          if (!progress) restore.pages = MAX_OLDER_PAGES;
          // Live appends can widen the window while this request is in flight.
          // Grow from the committed count so the DOM is checked again even then.
          setVisibleCount(count => count + SESSION_MESSAGES_PAGE_SIZE);
        });
        return;
      }
      if (history?.loadOlder) {
        restore.pages++;
        history.loadOlder();
        return;
      }
    }

    // Put the shell in the observer band first. A tall message's saved offset
    // could otherwise place the entire estimated placeholder above that band.
    let frames = 0;
    let stable = 0;
    const align = () => {
      if (!current()) return;
      const target = row && pane.contains(row) ? row : locate(pane, position);
      const placeholder = target?.dataset.placeholder;
      const delta = target
        ? target.getBoundingClientRect().top - pane.getBoundingClientRect().top - (placeholder ? 0 : position.anchorOffset)
        : position.scrollTop - pane.scrollTop;
      if (Math.abs(delta) >= 1) pane.scrollTop += delta;
      stable = !placeholder && Math.abs(delta) < 1 ? stable + 1 : 0;
      if (++frames < 60 && stable < 4) restore.frame = requestAnimationFrame(align);
      else pending.current = null;
    };
    align();
  });

  // A host may acknowledge a specific snapshot only after native history, host
  // replay and any saved reading anchor have settled in a visible pane.
  const onBottom = history?.onBottom;
  useEffect(() => {
    const pane = containerRef.current;
    if (!onBottom || !active || !ready || history?.loading || !pane) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (pending.current) return schedule();
      if (document.visibilityState === 'visible' && pane.clientHeight > 0 &&
          pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 2) onBottom();
    };
    function schedule() {
      if (!frame) frame = requestAnimationFrame(check);
    }
    schedule();
    pane.addEventListener('scroll', schedule);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      cancelAnimationFrame(frame);
      pane.removeEventListener('scroll', schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [active, containerRef, history?.loading, messages, onBottom, ready]);

  return { pending, userInput, upwardFrom, record, reset, jump };
}
