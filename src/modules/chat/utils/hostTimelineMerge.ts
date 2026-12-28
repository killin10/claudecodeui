import type { ChatMessage } from '@/shared/types';
import { isChatTurnStart, readTimestampMs } from '@/shared/utils';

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
  /** Start of a turn clipped by the local display limit, if still cached. */
  firstTurnStart?: ChatMessage;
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

  let oldestVisibleTime = hasHiddenEarlierMessages ? readTimestampMs(input.firstTurnStart?.timestamp) : null;
  if (hasHiddenEarlierMessages && oldestVisibleTime === null) {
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
  // Look ahead past undated entries only once, even across many turns.
  let probe = 0;
  // Roz also interleaves archived conversation rows (null payload) with
  // cards in durable id order. Keep each archived reply together as well.
  function appendBefore(boundary: number) {
    let inArchive = false;
    const pending: ChatMessage[] = [];
    // An undated card follows the next dated entry's placement, or stays
    // at the tail. Never send a newly released card to the epoch.
    let end = index;
    for (; probe < eligibleEvents.length; probe++) {
      const time = readTimestampMs(eligibleEvents[probe].timestamp);
      if (time === null) continue;
      if (time >= boundary) break;
      end = probe + 1;
    }
    if (boundary === Infinity) end = eligibleEvents.length;
    while (index < end) {
      const row = eligibleEvents[index++];
      if (row.hostEvent?.data === null) {
        if (isChatTurnStart(row)) {
          for (const card of pending) rows.push(card);
          pending.length = 0;
        }
        inArchive = true;
      } else if (inArchive) {
        pending.push(row);
        continue;
      }
      rows.push(row);
    }
    for (const card of pending) rows.push(card);
  }

  // Only the next user can close a turn. A leading assistant segment is
  // one turn too. Equal timestamps belong to the turn starting there.
  for (const [i, message] of visibleMessages.entries()) {
    if (i === 0 || isChatTurnStart(message)) {
      const start = i === 0 ? input.firstTurnStart ?? message : message;
      appendBefore(readTimestampMs(start.timestamp) ?? -Infinity);
    }
    rows.push(message);
  }
  appendBefore(Infinity);
  return { timeline: rows, needsOlderHistoryForAnchor };
}
