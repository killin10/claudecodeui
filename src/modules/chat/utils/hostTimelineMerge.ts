import type { ChatMessage } from '@/shared/types';

function readTimestampMs(value: unknown): number | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Interleaves host-supplied timeline events (e.g. Roz task cards)
 * with the currently loaded chat window.
 *
 * When earlier chat pages remain unloaded, host events older than the oldest
 * loaded chat message are withheld so historical task cards never pile up
 * above the loaded tail without their surrounding user/assistant turns.
 * Used by `ChatInterface`.
 */
export function mergeHostTimelineEvents(input: {
  visibleMessages: ChatMessage[];
  hostTimelineEvents?: ChatMessage[];
  hasHiddenEarlierMessages: boolean;
  targetAnchorId?: string | null;
}): {
  timeline: ChatMessage[];
  needsOlderHistoryForAnchor: boolean;
} {
  const { visibleMessages, hostTimelineEvents, hasHiddenEarlierMessages, targetAnchorId } = input;
  if (!hostTimelineEvents?.length) {
    return { timeline: visibleMessages, needsOlderHistoryForAnchor: false };
  }

  let oldestVisibleTime: number | null = null;
  if (hasHiddenEarlierMessages && visibleMessages.length > 0) {
    for (const message of visibleMessages) {
      const time = readTimestampMs(message.timestamp);
      if (time !== null) {
        oldestVisibleTime = time;
        break;
      }
    }
  }

  let needsOlderHistoryForAnchor = false;
  const eligibleEvents = oldestVisibleTime === null
    ? hostTimelineEvents
    : hostTimelineEvents.filter((event) => {
      const eventTime = readTimestampMs(event.timestamp);
      if (event.hostEvent?.revealed || eventTime === null || eventTime >= oldestVisibleTime) {
        return true;
      }
      if (targetAnchorId && event.hostEvent?.anchorId === targetAnchorId) {
        needsOlderHistoryForAnchor = true;
      }
      return false;
    });

  if (eligibleEvents.length === 0) {
    return { timeline: visibleMessages, needsOlderHistoryForAnchor };
  }

  const rows: ChatMessage[] = [];
  let index = 0;
  for (const message of visibleMessages) {
    const messageTime = readTimestampMs(message.timestamp) ?? Number.POSITIVE_INFINITY;
    while (index < eligibleEvents.length && (readTimestampMs(eligibleEvents[index].timestamp) ?? 0) <= messageTime) {
      rows.push(eligibleEvents[index++]);
    }
    rows.push(message);
  }
  while (index < eligibleEvents.length) {
    rows.push(eligibleEvents[index++]);
  }
  return { timeline: rows, needsOlderHistoryForAnchor };
}
