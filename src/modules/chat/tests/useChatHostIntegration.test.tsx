import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { useChatHostIntegration } from '@/modules/chat/hooks/useChatHostIntegration';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';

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

describe('useChatHostIntegration', () => {
  it('mounts a deep-linked card only after the slower native page so its one-shot scroll uses final geometry', () => {
    const event = makeHostEvent('roz-event-3', '2026-12-10T10:05:00Z');
    const params = {
      visibleMessages: [], chatMessages: [], hasMoreMessages: false, allMessagesLoaded: false,
      isLoadingAllMessages: false, isLoadingSessionMessages: true, loadAllMessages: vi.fn(),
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

  it('merges host timeline events and triggers loadAllMessages once per hidden anchor', async () => {
    const visibleMessages = [makeMessage('m2', '2026-12-10T10:10:00Z')];
    const chatMessages = [makeMessage('m1', '2026-12-10T10:00:00Z'), ...visibleMessages];
    const hostEvent = makeHostEvent('roz-event-1', '2026-12-10T10:05:00Z');
    const loadAllMessages = vi.fn();
    const setInput = vi.fn();
    const textareaRef = { current: null };

    const { result, rerender } = renderWithExtension(
      {
        timelineEvents: [hostEvent],
        activeTimelineAnchorId: 'roz-event-1',
      },
      {
        visibleMessages,
        chatMessages,
        hasMoreMessages: true,
        allMessagesLoaded: false,
        isLoadingAllMessages: false,
        isLoadingSessionMessages: false,
        loadAllMessages,
        setInput,
        textareaRef,
      },
    );

    await waitFor(() => expect(loadAllMessages).toHaveBeenCalledTimes(1));
    expect(result.current.timeline).toEqual(visibleMessages);
    expect(result.current.renderHostEvent).toBeUndefined();

    // Rerendering with the same anchor must not trigger loadAllMessages a second time.
    rerender({
      visibleMessages,
      chatMessages,
      hasMoreMessages: true,
      allMessagesLoaded: false,
      isLoadingAllMessages: false,
      isLoadingSessionMessages: false,
      loadAllMessages,
      setInput,
      textareaRef,
    });
    expect(loadAllMessages).toHaveBeenCalledTimes(1);

    // Once all messages are loaded, the older host event merges into the timeline.
    rerender({
      visibleMessages: chatMessages,
      chatMessages,
      hasMoreMessages: false,
      allMessagesLoaded: true,
      isLoadingAllMessages: false,
      isLoadingSessionMessages: false,
      loadAllMessages,
      setInput,
      textareaRef,
    });
    expect(result.current.timeline.map((entry) => entry.hostEvent?.anchorId ?? entry.content)).toEqual([
      'm1',
      'roz-event-1',
      'm2',
    ]);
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
        loadAllMessages: vi.fn(),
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
