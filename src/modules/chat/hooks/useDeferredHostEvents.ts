import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ChatHostExtension, ChatHostNotification, ChatMessage } from '@/shared/types';
import { isChatTurnStart, readTimestampMs } from '@/shared/utils';

const PRIORITY: Record<ChatHostNotification, number> = {
  error: 4,
  question: 3,
  delivery: 2,
  progress: 1,
};

/** Keep the first complete replay and historical pages visible. Only subsequent
 * task arrivals can be held, never native turns or archive rows. */
export function useDeferredHostEvents(
  host: ChatHostExtension | undefined,
  sessionId: string | null,
  processing: boolean,
  messages: ChatMessage[],
  pane: RefObject<HTMLDivElement | null>,
) {
  const thread = host?.readingHistory?.key;
  const cursor = host?.timelineEventCursor;
  const events = host?.timelineEvents;
  const target = host?.activeTimelineAnchorId;
  // Remember ids, not rows: a replay may rename a task or resolve a question.
  const [feed, setFeed] = useState(() => ({ sessionId, thread, cursor, held: new Set<string>() }));
  const scroll = useRef<string>();

  // Reconcile before committing so a deferred card never mounts for a frame
  // (which would also trigger auto-follow and mark it read).
  if (feed.sessionId !== sessionId || feed.thread !== thread || feed.cursor !== cursor
    || (feed.held.size && (!processing || (target && feed.held.has(target))))) {
    const held = new Set<string>();
    if (processing && sessionId === feed.sessionId && thread === feed.thread
      && cursor !== undefined && feed.cursor !== undefined) {
      // A late poll for an earlier turn belongs in history, not in the pill.
      let start = -Infinity;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (isChatTurnStart(messages[i])) {
          start = readTimestampMs(messages[i].timestamp) ?? -Infinity;
          break;
        }
      }
      for (const row of events ?? []) {
        const event = row.hostEvent;
        if (!event?.notification || event.anchorId === target) continue;
        // Only a reliably older timestamp can disqualify a new arrival.
        if (feed.held.has(event.anchorId)
          || (Number(event.id) > feed.cursor && (readTimestampMs(row.timestamp) ?? Infinity) >= start)) {
          held.add(event.anchorId);
        }
      }
    }
    setFeed({ sessionId, thread, cursor, held });
  }

  const { visible, pending, anchorId } = useMemo(() => {
    if (!events || !feed.held.size) return { visible: events };
    const visible: ChatMessage[] = [];
    let count = 0;
    let mixed = false;
    let top: ChatHostNotification | undefined;
    let anchorId: string | undefined;
    for (const row of events) {
      const event = row.hostEvent;
      if (!event?.notification || !feed.held.has(event.anchorId)) {
        visible.push(row);
        continue;
      }
      count++;
      const kind = event.notification;
      if (top && kind !== top) mixed = true;
      // Keep the first card on ties and never reorder the timeline.
      if (!top || PRIORITY[kind] > PRIORITY[top]) {
        top = kind;
        anchorId = event.anchorId;
      }
    }
    return { visible, pending: top && { count, kind: top, mixed }, anchorId };
  }, [events, feed.held]);

  useLayoutEffect(() => {
    const id = scroll.current;
    if (!id) return;
    scroll.current = undefined;
    const row = pane.current?.querySelector<HTMLElement>(`[data-quote-host][id="${id}"]`);
    row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [pane, visible]);

  return {
    host: pending && host ? {
      ...host,
      timelineEvents: visible,
      readingHistory: host.readingHistory && { ...host.readingHistory, onBottom: undefined },
    } : host,
    pending,
    reveal() {
      scroll.current = anchorId;
      setFeed({ ...feed, held: new Set() });
    },
  };
}
