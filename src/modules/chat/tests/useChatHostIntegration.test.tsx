import { createElement } from 'react';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { useDeferredHostEvents } from '@/modules/chat/hooks/useDeferredHostEvents';
import { useChatHostIntegration } from '@/modules/chat/hooks/useChatHostIntegration';
import type { ChatHostExtension, ChatHostNotification, ChatMessage } from '@/shared/types';

function makeMessage(id: string, timestamp: string): ChatMessage {
  return {
    type: 'assistant',
    content: id,
    timestamp,
  };
}

function makeHostEvent(anchorId: string, timestamp: string): ChatMessage {
  return {
    type: 'host_event',
    timestamp,
    hostEvent: {
      id: anchorId,
      anchorId,
      data: {},
    },
  };
}

function renderWithExtension(
  extension: ChatHostExtension | undefined,
  params: Parameters<typeof useChatHostIntegration>[0],
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    createElement(ChatHostExtensionContext.Provider, { value: extension }, children)
  );
  return renderHook(
    (hookParams: Parameters<typeof useChatHostIntegration>[0]) => useChatHostIntegration(hookParams),
    { initialProps: params, wrapper },
  );
}

const aside: ChatMessage = {
  type: 'user', timestamp: '2026-12-10T10:02:30Z',
  sideQuestion: { sessionId: 'A', sideQuestionId: 'aside', status: 'running' },
};

describe('useChatHostIntegration', () => {
  it('exposes timeline sends without an assistant and revokes stale or unconfirmed senders', async () => {
    const sendHostText = vi.fn(async () => 'sent' as const);
    const params = {
      sendHostText, visibleMessages: [], chatMessages: [], historySettled: true,
      hasMoreMessages: false, allMessagesLoaded: true, isLoadingAllMessages: false, isLoadingSessionMessages: false,
      isLoadingMoreMessages: false, loadOlderMessages: vi.fn(), setInput: vi.fn(), textareaRef: { current: null },
    };
    const renderTimelineEvent = vi.fn<NonNullable<ChatHostExtension['renderTimelineEvent']>>(() => null);
    const { result, rerender } = renderWithExtension({ renderTimelineEvent }, params);
    const helpers = () => {
      result.current.renderHostEvent!(makeHostEvent('step', ''));
      return renderTimelineEvent.mock.calls.at(-1)![1];
    };
    const first = helpers();
    expect(first.busy).toBe(false);
    expect(await first.sendText!('go')).toBe('sent');
    for (const blocked of [{ historySettled: false }, { historyFailed: true }, { isLoadingSessionMessages: true },
      { processing: true }, { chatMessages: [{ type: 'user', timestamp: '', id: 'local_old' }, makeMessage('answer', '')] }]) {
      rerender({ ...params, ...blocked });
      expect(helpers().busy).toBe(true);
    }
    rerender({ ...params, sendHostText: vi.fn() });
    expect(await first.sendText!('late')).toBe('failed');
    expect(sendHostText).toHaveBeenCalledOnce();
  });

  it('binds inline replies to the complete native tail and revokes stale send callbacks', async () => {
    const question = { ...makeMessage('question', ''), id: 'answer' };
    const sendHostText = vi.fn(async () => 'sent' as const);
    const params = {
      sendHostText, visibleMessages: [question], chatMessages: [question, aside, makeHostEvent('notice', ''),
        { ...question, isToolUse: true }, { ...question, taskResult: true }],
      hasMoreMessages: true, allMessagesLoaded: false, isLoadingAllMessages: false, isLoadingSessionMessages: false,
      historySettled: true, isLoadingMoreMessages: false, loadOlderMessages: vi.fn(), setInput: vi.fn(), textareaRef: { current: null },
    };
    const { result, rerender } = renderWithExtension({ renderAssistantBody: () => undefined }, params);
    const current = result.current.assistantReply!;
    expect(current.message).toBe(question);
    const reference = { source: question.id };
    expect(await current.sendText('reply', reference)).toBe('sent');
    expect(sendHostText).toHaveBeenCalledWith('reply', reference);
    sendHostText.mockClear();
    const optimistic = { ...question, type: 'user', id: 'local_echo' };
    rerender({ ...params, chatMessages: [question, optimistic] });
    expect(result.current.assistantReply?.busy).toBe(true);
    expect(await current.sendText('stale', reference)).toBe('failed');
    expect(sendHostText).not.toHaveBeenCalled();
    rerender({ ...params, chatMessages: [question, optimistic, { type: 'error', timestamp: '' }] });
    expect(result.current.assistantReply?.busy).toBe(false);
    for (const newer of [{ ...optimistic, id: 'server' }, { ...question, isStreaming: true }]) {
      rerender({ ...params, chatMessages: [question, newer] });
      expect(result.current.assistantReply).toBeUndefined();
    }
    rerender({ ...params, historySettled: false });
    expect(result.current.assistantReply).toBeUndefined();
  });

  it.each([0, 1])('finds the real turn start when /btw is %i rows before the display window', offset => {
    const user = { ...makeMessage('u', '2026-12-10T10:00:00Z'), type: 'user' };
    const event = makeHostEvent('roz-event-1', '2026-12-10T10:01:00Z');
    const tail = makeMessage('answer', '2026-12-10T10:04:00Z');
    const chatMessages = [user, aside, tail];
    const visibleMessages = chatMessages.slice(1 + offset);
    const loadOlderMessages = vi.fn(async () => false);
    const { result } = renderWithExtension({
      timelineEvents: [event], activeTimelineAnchorId: 'roz-event-1',
    }, {
      visibleMessages, chatMessages, hasMoreMessages: true, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      scrollContainerRef: { current: document.createElement('div') }, loadOlderMessages,
      setInput: vi.fn(), textareaRef: { current: null },
    });
    expect(result.current.timeline).toEqual([...visibleMessages, event]);
    expect(loadOlderMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['a poll arriving after /btw', '2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z', true],
    ['an invalid turn start', '', '2026-12-10T10:03:00Z', false],
    ['an invalid event time', '2026-12-10T10:00:00Z', 'not a date', false],
  ])('holds a new card with %s and releases it on idle', (_, timestamp, eventTime, withAside) => {
    const user = { type: 'user', timestamp };
    const event: ChatMessage = {
      type: 'assistant', timestamp: eventTime,
      hostEvent: { id: '1', anchorId: 'roz-event-1', notification: 'progress', data: {} },
    };
    const messages = withAside ? [user, aside] : [user];
    const { result, rerender } = renderHook(({ cursor, busy }) => useDeferredHostEvents({
      timelineEventCursor: cursor, timelineEvents: cursor ? [event] : [],
    }, 'A', busy, messages, { current: null }), { initialProps: { cursor: 0, busy: true } });
    rerender({ cursor: 1, busy: true });
    expect(result.current.pending?.count).toBe(1);
    expect(result.current.host?.timelineEvents).toEqual([]);
    rerender({ cursor: 1, busy: false });
    expect(result.current.pending).toBeUndefined();
    expect(result.current.host?.timelineEvents).toEqual([event]);
  });

  it.each([
    [['progress', 'progress'], 'progress', 0, false],
    [['progress', 'delivery', 'progress'], 'delivery', 1, true],
    [['delivery', 'question', 'progress'], 'question', 1, true],
    [['question', 'delivery', 'error', 'error', 'progress'], 'error', 2, true],
  ] as const)('reveals %j at the first highest-priority card while streaming', (kinds, kind, index, mixed) => {
    const pane = document.createElement('div');
    const rows = kinds.map((notification, i): ChatMessage => {
      const id = String(i + 1);
      const card = document.createElement('div');
      card.id = 'event-' + id;
      card.dataset.quoteHost = '';
      card.scrollIntoView = vi.fn();
      pane.append(card);
      return { type: 'assistant', timestamp: i + 1, hostEvent: { id, anchorId: card.id, notification, data: {} } };
    });
    const { result, rerender } = renderHook((cursor: number) => useDeferredHostEvents({
      timelineEventCursor: cursor, timelineEvents: rows.slice(0, cursor),
    }, 'A', true, [], { current: pane }), { initialProps: 0 });
    rerender(rows.length);
    expect(result.current.pending).toEqual({ count: rows.length, kind, mixed });
    expect(result.current.host?.timelineEvents).toEqual([]);
    act(() => result.current.reveal());
    expect(result.current.pending).toBeUndefined();
    expect(result.current.host?.timelineEvents).toEqual(rows);
    expect(pane.children[index].scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    rerender(rows.length);
    expect(pane.children[index].scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('recomputes priority when a held question expires or a task is deleted on replay', () => {
    const row = (id: string, notification?: ChatHostNotification): ChatMessage => ({
      type: 'assistant', timestamp: 1, hostEvent: { id, anchorId: id, notification, data: {} },
    });
    const { result, rerender } = renderHook((rows: ChatMessage[]) => useDeferredHostEvents({
      timelineEventCursor: rows.length, timelineEvents: rows,
    }, 'A', true, [], { current: null }), { initialProps: [] as ChatMessage[] });
    rerender([row('1', 'question')]);
    expect(result.current.pending).toEqual({ count: 1, kind: 'question', mixed: false });
    rerender([row('1', 'progress'), row('2', 'delivery')]);
    expect(result.current.pending).toEqual({ count: 2, kind: 'delivery', mixed: true });
    rerender([row('1', 'progress'), row('2')]);
    expect(result.current.pending).toEqual({ count: 1, kind: 'progress', mixed: false });
    expect(result.current.host?.timelineEvents).toEqual([row('2')]);
  });

  it('keeps an in-turn card at the streaming tail even after its user falls outside the display limit', () => {
    const event = makeHostEvent('roz-event-1', '2026-12-10T10:01:00Z');
    const user = { ...makeMessage('u', '2026-12-10T10:00:00Z'), type: 'user' };
    const answer = makeMessage('reply', '2026-12-10T10:02:00Z');
    const loadOlderMessages = vi.fn();
    const params = {
      visibleMessages: [answer], chatMessages: [user, answer], hasMoreMessages: true, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      scrollContainerRef: { current: document.createElement('div') }, loadOlderMessages,
      setInput: vi.fn(), textareaRef: { current: null },
    };
    const { result, rerender } = renderWithExtension({
      timelineEvents: [event], activeTimelineAnchorId: 'roz-event-1',
    }, params);
    expect(result.current.timeline).toEqual([answer, event]);
    const tail = { ...answer, isStreaming: true, content: 'more' };
    rerender({ ...params, visibleMessages: [tail], chatMessages: [user, answer, tail] });
    expect(result.current.timeline).toEqual([tail, event]);
    expect(loadOlderMessages).not.toHaveBeenCalled();
  });

  it('ignores first replay and older pages, gates read receipts, and resets on Side Chat and session rotation', () => {
    const onBottom = vi.fn();
    const row = (id: number, timestamp = id): ChatMessage => ({
      type: 'assistant', timestamp, hostEvent: { id: String(id), anchorId: 'event-' + id, data: {}, notification: 'progress' },
    });
    const initialProps = {
      cursor: undefined as number | undefined, rows: [] as ChatMessage[], key: 'main', session: 'A',
    };
    const { result, rerender } = renderHook(({ cursor, rows, key, session }) => useDeferredHostEvents({
      timelineEventCursor: cursor, timelineEvents: rows, readingHistory: { key, onBottom, loading: false },
    }, session, true, [{ type: 'user', timestamp: 10 }], { current: null }), { initialProps });
    const baseline = { ...initialProps, cursor: 11, rows: [row(11)] };
    rerender(baseline);
    expect(result.current.pending).toBeUndefined();
    const batch = { ...baseline, cursor: 13, rows: [row(2), row(11), row(12, 9), row(13)] };
    rerender(batch);
    expect(result.current.pending?.count).toBe(1);
    expect(result.current.host?.timelineEvents).toEqual(batch.rows.slice(0, 3));
    expect(result.current.host?.readingHistory?.onBottom).toBeUndefined();
    const side = { ...batch, key: 'side' };
    rerender(side);
    expect(result.current.pending).toBeUndefined();
    expect(result.current.host?.readingHistory?.onBottom).toBe(onBottom);
    const newer = { ...side, cursor: 14, rows: [...side.rows, row(14)] };
    rerender(newer);
    expect(result.current.pending?.count).toBe(1);
    rerender({ ...newer, session: 'B' });
    expect(result.current.pending).toBeUndefined();
    expect(result.current.host?.timelineEvents).toEqual(newer.rows);
  });

  it('mounts a deep-linked card only after the slower native page so its one-shot scroll uses final geometry', () => {
    const event = makeHostEvent('roz-event-3', '2026-12-10T10:05:00Z');
    const params = {
      visibleMessages: [], chatMessages: [], hasMoreMessages: false, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: true, isLoadingMoreMessages: false, loadOlderMessages: vi.fn(),
      setInput: vi.fn(), textareaRef: { current: null },
    };
    const { result, rerender } = renderWithExtension(
      { timelineEvents: [event], activeTimelineAnchorId: 'roz-event-3' }, params,
    );
    expect(result.current.timeline).toEqual([]);
    const before = makeMessage('m1', '2026-12-10T10:00:00Z');
    rerender({ ...params, visibleMessages: [before], chatMessages: [before], isLoadingSessionMessages: false });
    expect(result.current.timeline).toEqual([before, event]);
  });

  it('waits for the previous page to settle and stops as soon as a clipped card mounts', async () => {
    const event = makeHostEvent('roz-event-1', '2026-12-10T10:05:00Z');
    const visibleMessages = [makeMessage('m2', '2026-12-10T10:10:00Z')];
    let release!: (progress: boolean) => void;
    const loadOlderMessages = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const params = {
      visibleMessages, chatMessages: visibleMessages, hasMoreMessages: true, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      scrollContainerRef: { current: document.createElement('div') }, loadOlderMessages,
      setInput: vi.fn(), textareaRef: { current: null },
    };
    const { result, rerender } = renderWithExtension({
      timelineEvents: [event], activeTimelineAnchorId: 'roz-event-1',
    }, params);
    expect(result.current.timeline).toEqual(visibleMessages);
    rerender({ ...params, visibleMessages: [...visibleMessages] });
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);
    const expanded = [makeMessage('m1', '2026-12-10T10:00:00Z'), ...visibleMessages];
    rerender({ ...params, visibleMessages: expanded, chatMessages: expanded });
    await act(async () => release(true));
    expect(result.current.timeline).toEqual([...expanded, event]);
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);
  });

  it('brings a newly prepended row back into view if it becomes a placeholder before centering', async () => {
    const pane = document.createElement('div');
    const row = document.createElement('div');
    row.dataset.messageKey = 'assistant:target';
    row.scrollIntoView = vi.fn(() => { delete row.dataset.placeholder; });
    pane.append(row);
    const target = { ...makeMessage('target', '2026-12-10T10:00:00Z'), id: 'target' };
    const onResult = vi.fn();
    const loadOlderMessages = vi.fn();
    renderWithExtension({
      activeTimelineAnchorId: 'native',
      messageJump: { key: 'visit', anchorId: 'native', matches: message => message === target, onResult },
    }, {
      visibleMessages: [target], chatMessages: [target], hasMoreMessages: true, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      historySettled: true, scrollContainerRef: { current: pane },
      loadOlderMessages, setInput: vi.fn(), textareaRef: { current: null },
    });
    row.dataset.placeholder = 'true';
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
    expect(row.classList.contains('search-highlight-flash')).toBe(true);
    expect(loadOlderMessages).not.toHaveBeenCalled();
  });

  it.each(['empty', 'error', 'stalled', 'live-only'])('stops safely on %s history pages', async kind => {
    const historyOffsetRef = { current: 20 };
    const loadOlderMessages = vi.fn(async (): Promise<boolean> => {
      if (kind === 'error') throw new Error('offline');
      if (kind === 'live-only' && historyOffsetRef.current < 60) {
        historyOffsetRef.current += 20;
        return true;
      }
      // A buggy provider claims success without advancing either cursor.
      return kind === 'stalled' && loadOlderMessages.mock.calls.length === 1;
    });
    const onResult = vi.fn();
    const request = { key: 'visit', anchorId: 'native', matches: () => false, onResult };
    const params = {
      visibleMessages: [], chatMessages: [], hasMoreMessages: true, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      historySettled: true, historyOffsetRef, scrollContainerRef: { current: document.createElement('div') },
      loadOlderMessages, setInput: vi.fn(), textareaRef: { current: null },
    };
    const { rerender } = renderWithExtension({ activeTimelineAnchorId: 'native', messageJump: request }, params);
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
    rerender({ ...params, chatMessages: [makeMessage('tail', '2026-12-10T10:00:00Z')] });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(loadOlderMessages).toHaveBeenCalledTimes(kind === 'live-only' ? 3 : 1);
  });

  it('replaces only exclusive references when applying an inspector reply', () => {
    const accepted = vi.fn();
    const extension: ChatHostExtension = {
      draftReference: { session: 'main', bar: null, compose: async body => body, accepted, removePrefix: text => text },
      pendingComposerTransform: { id: 'inspector:task', apply: value => 'task ' + value },
    };
    const params = {
      visibleMessages: [], chatMessages: [], hasMoreMessages: false, allMessagesLoaded: true,
      isLoadingAllMessages: false, isLoadingSessionMessages: false, isLoadingMoreMessages: false,
      loadOlderMessages: vi.fn(), setInput: vi.fn(), textareaRef: { current: null },
    };
    renderWithExtension(extension, params);
    expect(accepted).toHaveBeenCalledTimes(1);
    const followup = { ...extension.draftReference!, removePrefix: undefined };
    renderWithExtension({ ...extension, draftReference: followup }, params);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('applies pending composer transforms, focuses the textarea, and binds renderHostEvent helpers', async () => {
    let draft = 'hello';
    const setInput = vi.fn((update: string | ((current: string) => string)) => {
      draft = typeof update === 'function' ? update(draft) : update;
    });
    const focus = vi.fn();
    const textareaRef = { current: { focus } as unknown as HTMLTextAreaElement };
    const onComposerTransformApplied = vi.fn();
    const onFileOpen = vi.fn();
    const renderTimelineEvent = vi.fn<NonNullable<ChatHostExtension['renderTimelineEvent']>>((message, helpers) => {
      helpers.onFileOpen?.('/tmp/note.md');
      helpers.quoteIntoComposer((current) => `${current}!`);
      return message.hostEvent?.anchorId ?? null;
    });

    const { result } = renderWithExtension(
      {
        pendingComposerTransform: {
          id: 'tx-1',
          apply: (current) => `${current} world`,
        },
        onComposerTransformApplied,
        renderTimelineEvent,
      },
      {
        visibleMessages: [],
        chatMessages: [],
        hasMoreMessages: false,
        allMessagesLoaded: true,
        isLoadingAllMessages: false,
        isLoadingSessionMessages: false,
        isLoadingMoreMessages: false,
        loadOlderMessages: vi.fn(),
        setInput,
        textareaRef,
        onFileOpen,
      },
    );

    await waitFor(() => expect(onComposerTransformApplied).toHaveBeenCalledWith('tx-1'));
    expect(draft).toBe('hello world');
    expect(focus).toHaveBeenCalledTimes(1);

    const rendered = result.current.renderHostEvent?.(makeHostEvent('ev-1', '2026-12-10T10:00:00Z'));
    expect(rendered).toBe('ev-1');
    expect(onFileOpen).toHaveBeenCalledWith('/tmp/note.md');
    expect(draft).toBe('hello world!');
    expect(focus).toHaveBeenCalledTimes(2);
  });
});
