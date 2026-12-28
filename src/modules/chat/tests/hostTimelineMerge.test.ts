import assert from 'node:assert/strict';

import { describe, it } from 'vitest';

import { mergeHostTimelineEvents } from '@/modules/chat/utils/hostTimelineMerge';
import { mergeSideQuestions } from '@/modules/chat/utils/sideQuestions';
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
      anchorId: `roz-event-${id}`,
      authorLabel: 'Personal Assistant',
      data: { id },
    },
  };
}

describe('mergeHostTimelineEvents', () => {
  it('keeps a /btw pair inside the main reply rather than flushing cards before the aside', () => {
    const rows = mergeSideQuestions([
      makeChatRow('u1', 'user', '2026-12-10T10:00:00Z'),
      makeChatRow('a1', 'assistant', '2026-12-10T10:01:00Z'),
      makeChatRow('a2', 'assistant', '2026-12-10T10:04:00Z'),
      makeChatRow('u2', 'user', '2026-12-10T10:05:00Z'),
    ], [{
      id: 'aside', sessionId: 's', question: 'Aside?', answer: 'Yes', status: 'done',
      error: null, model: null, createdAt: '2026-12-10T10:03:00Z', finishedAt: '2026-12-10T10:03:30Z',
    }]);
    const event = makeHostEvent(1, Date.parse('2026-12-10T10:02:00Z'));
    const { timeline } = mergeHostTimelineEvents({
      visibleMessages: rows, hostTimelineEvents: [event], hasHiddenEarlierMessages: false,
    });
    assert.deepEqual(timeline.map(row => row.hostEvent?.anchorId ?? row.id),
      ['u1', 'a1', 'side-question-q-aside', 'side-question-a-aside', 'a2', 'roz-event-1', 'u2']);
  });

  it('keeps undated cards in feed order without making later dated cards miss their turn', () => {
    const rows = [10, 20].map(timestamp => ({ type: 'user', timestamp }));
    const events = [NaN, 15, Infinity].map((time, id) => makeHostEvent(id, time));
    const { timeline } = mergeHostTimelineEvents({
      visibleMessages: rows, hostTimelineEvents: events, hasHiddenEarlierMessages: false,
    });
    assert.deepEqual(timeline, [rows[0], events[0], events[1], rows[1], events[2]]);
  });

  it('keeps equal-time, thinking, tool and streaming rows together across turns and refresh', () => {
    const user = { ...makeChatRow('u', 'user', ''), timestamp: 10 };
    const first = { ...user, type: 'assistant', id: 'thinking', timestamp: 12, isThinking: true };
    const tool = { ...first, id: 'tool', isThinking: false, isToolUse: true, timestamp: 14 };
    const tail = { ...tool, id: 'reply', isToolUse: false, isStreaming: true, timestamp: 18 };
    const events = [9, 10, 13, 18, 19, 20].map(time => makeHostEvent(time, time));
    function merge(visibleMessages: ChatMessage[]) {
      return mergeHostTimelineEvents({ visibleMessages, hostTimelineEvents: events, hasHiddenEarlierMessages: false })
        .timeline.map(row => row.hostEvent?.id ?? row.id);
    }
    assert.deepEqual(merge([user, first, tool, tail]), ['9', 'u', 'thinking', 'tool', 'reply', '10', '13', '18', '19', '20']);
    assert.deepEqual(merge([user, first, tool, { ...tail, isStreaming: false, timestamp: 11 },
      { ...user, id: 'u2', timestamp: 20 }]), ['9', 'u', 'thinking', 'tool', 'reply', '10', '13', '18', '19', 'u2', '20']);
  });

  it('keeps an orphan segment intact and its cards in place when paging back to the user', () => {
    const orphan = [12, 18].map(time => ({ type: 'assistant', id: 'a' + time, timestamp: time }));
    const input = { hostTimelineEvents: [11, 13].map(time => makeHostEvent(time, time)), targetAnchorId: 'roz-event-11' };
    const clipped = mergeHostTimelineEvents({ ...input, visibleMessages: orphan, hasHiddenEarlierMessages: true });
    assert.equal(clipped.needsOlderHistoryForAnchor, true);
    assert.deepEqual(clipped.timeline, [...orphan, input.hostTimelineEvents[1]]);
    const full = [{ type: 'user', timestamp: 10 }, ...orphan];
    assert.deepEqual(mergeHostTimelineEvents({ ...input, visibleMessages: full, hasHiddenEarlierMessages: false }).timeline,
      [...full, ...input.hostTimelineEvents]);
  });

  it('also keeps archived user and assistant rows together in a host-only transcript', () => {
    const archived = (type: string, id: number) => ({
      type, timestamp: id, hostEvent: { id: String(id), anchorId: 'archive-' + id, data: null },
    });
    const user = archived('user', 1);
    const reply = archived('assistant', 3);
    const card = makeHostEvent(2, 2);
    const next = archived('user', 4);
    assert.deepEqual(mergeHostTimelineEvents({
      visibleMessages: [], hostTimelineEvents: [user, card, reply, next], hasHiddenEarlierMessages: false,
    }).timeline, [user, reply, card, next]);
  });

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
      ['u2', 'a2', 'roz-event-3', 'roz-event-4'],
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
      targetAnchorId: 'roz-event-184',
    });
    assert.equal(clipped.needsOlderHistoryForAnchor, true);
    assert.deepEqual(
      clipped.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['u2', 'roz-event-218'],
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
      targetAnchorId: 'roz-event-184',
    });
    assert.equal(expanded.needsOlderHistoryForAnchor, false);
    assert.deepEqual(
      expanded.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['u1', 'a1', 'roz-event-184', 'u2', 'roz-event-218'],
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
      ['roz-event-1'],
    );

    const fullChat = mergeHostTimelineEvents({
      visibleMessages: [makeChatRow('u1', 'user', '2026-12-05T10:00:00.000Z')],
      hostTimelineEvents,
      hasHiddenEarlierMessages: false,
    });
    assert.deepEqual(
      fullChat.timeline.map((row) => row.hostEvent?.anchorId ?? row.id),
      ['roz-event-1', 'u1'],
    );
  });
});
