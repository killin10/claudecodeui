import assert from 'node:assert/strict';

import { describe, it } from 'vitest';

import { mergeHostTimelineEvents } from '@/modules/chat/utils/hostTimelineMerge';
import type { ChatMessage } from '@/shared/types';

function makeChatRow(id: string, type: 'user' | 'assistant', timestamp: string): ChatMessage {
  return {
    id,
    type,
    content: id,
    timestamp,
  };
}

function makeHostEvent(id: number, timestamp: number): ChatMessage {
  return {
    type: 'assistant',
    content: `event-${id}`,
    timestamp,
    hostEvent: {
      id: String(id),
      anchorId: `assistant-event-${id}`,
      authorLabel: 'Personal Assistant',
      data: { id },
    },
  };
}

describe('mergeHostTimelineEvents', () => {
  it('withholds host events older than the loaded chat window while earlier pages remain unloaded', () => {
    const visibleMessages = [
      makeChatRow('u2', 'user', '2026-12-09T10:00:00.000Z'),
      makeChatRow('a2', 'assistant', '2026-12-09T10:02:00.000Z'),
    ];
    const hostTimelineEvents = [
      makeHostEvent(1, Date.parse('2026-12-04T10:00:00.000Z')),
      makeHostEvent(2, Date.parse('2026-12-09T09:59:59.000Z')),
      makeHostEvent(3, Date.parse('2026-12-09T10:01:00.000Z')),
      makeHostEvent(4, Date.parse('2026-12-09T10:05:00.000Z')),
    ];

    const result = mergeHostTimelineEvents({
      visibleMessages,
      hostTimelineEvents,
      hasHiddenEarlierMessages: true,
    });

    assert.equal(result.needsOlderHistoryForAnchor, false);
    assert.deepEqual(
      result.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['u2', 'assistant-event-3', 'a2', 'assistant-event-4'],
    );
  });

  it('requests loading older history when a deep-linked anchor targets a withheld host event', () => {
    const visibleMessages = [
      makeChatRow('u2', 'user', '2026-12-09T10:00:00.000Z'),
    ];
    const hostTimelineEvents = [
      makeHostEvent(184, Date.parse('2026-12-09T07:39:00.000Z')),
      makeHostEvent(218, Date.parse('2026-12-09T10:01:00.000Z')),
    ];

    const clipped = mergeHostTimelineEvents({
      visibleMessages,
      hostTimelineEvents,
      hasHiddenEarlierMessages: true,
      targetAnchorId: 'assistant-event-184',
    });
    assert.equal(clipped.needsOlderHistoryForAnchor, true);
    assert.deepEqual(
      clipped.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['u2', 'assistant-event-218'],
    );

    // Once earlier pages are loaded, the anchor event appears in chronological order with surrounding messages.
    const expanded = mergeHostTimelineEvents({
      visibleMessages: [
        makeChatRow('u1', 'user', '2026-12-09T07:30:00.000Z'),
        makeChatRow('a1', 'assistant', '2026-12-09T07:45:00.000Z'),
        ...visibleMessages,
      ],
      hostTimelineEvents,
      hasHiddenEarlierMessages: false,
      targetAnchorId: 'assistant-event-184',
    });
    assert.equal(expanded.needsOlderHistoryForAnchor, false);
    assert.deepEqual(
      expanded.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['u1', 'assistant-event-184', 'a1', 'u2', 'assistant-event-218'],
    );
  });

  it('renders all host events when all history is loaded or the chat transcript is empty', () => {
    const hostTimelineEvents = [
      makeHostEvent(1, Date.parse('2026-12-04T10:00:00.000Z')),
    ];

    const emptyChat = mergeHostTimelineEvents({
      visibleMessages: [],
      hostTimelineEvents,
      hasHiddenEarlierMessages: true,
    });
    assert.deepEqual(
      emptyChat.timeline.map((row) => row.hostEvent?.anchorId),
      ['assistant-event-1'],
    );

    const fullChat = mergeHostTimelineEvents({
      visibleMessages: [makeChatRow('u1', 'user', '2026-12-05T10:00:00.000Z')],
      hostTimelineEvents,
      hasHiddenEarlierMessages: false,
    });
    assert.deepEqual(
      fullChat.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['assistant-event-1', 'u1'],
    );
  });
});
