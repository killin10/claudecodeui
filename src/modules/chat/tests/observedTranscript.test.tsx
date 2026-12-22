import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { useObservedSubscription } from '@/modules/chat/hooks/useObservedSubscription';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { transcriptReadingCache } from '@/modules/chat/utils/transcriptReadingCache';
import { ObservedTranscript } from '@/modules/chat/transcript/ObservedTranscript';
import type { ChatMessage, ServerEvent } from '@/shared/types';

const { history, sendMessage, subscribe, listeners } = vi.hoisted(() => {
  const listeners = new Set<(frame: ServerEvent) => void>();
  return { history: vi.fn(), sendMessage: vi.fn(), listeners,
    subscribe: (listener: (frame: ServerEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock('@/shared/context/WebSocketContext', () => ({
  WebSocketProvider: ({ children }: { children: ReactNode }) => children,
  useWebSocket: () => ({ isConnected: true, subscribe, sendMessage }),
}));
vi.mock('@/modules/chat/tools', () => import('@/modules/chat/tools/configs/toolConfigs'));
vi.mock('@/modules/chat/transcript/ProviderSelectionEmptyState', () => ({ default: () => null }));
vi.mock('@/modules/chat/transcript/ChatExportMenu', () => ({ default: () => null }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: history } } }));
const preferences = vi.hoisted(() => ({ showThinking: false, showRawParameters: true }));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ useUiPreferences: () => preferences }));
vi.mock('@/modules/chat/transcript/MessageComponent', () => ({
  default: function MessageProbe({ message, showThinking, showRawParameters, toolAnchors }: {
    message: ChatMessage; showThinking: boolean; showRawParameters: boolean; toolAnchors: boolean;
  }) {
    const host = useContext(ChatHostExtensionContext);
    return <p data-thinking={showThinking} data-raw={showRawParameters} data-anchor={toolAnchors}>
      {host?.assistantAuthorLabel}{host?.timelineEvents?.[0]?.content}{message.content || message.toolId}
    </p>;
  },
}));

it('discards stale history, foreign and unscoped frames while switching observation targets', async () => {
  let resolveOld!: (response: Response) => void;
  const historyPage = (sessionId: string) => Response.json({ data: {
    messages: [{ id: sessionId, sessionId, kind: 'text', role: 'assistant', content: 'history:' + sessionId, timestamp: '2026-01-01' }],
    hasMore: false, total: 1,
  } });
  history.mockImplementation((id: string) => id === 'old'
    ? new Promise<Response>(resolve => { resolveOld = resolve; })
    : Promise.resolve(historyPage(id)));
  const ui = render(<ObservedTranscript sessionId="old" provider="pi" />);
  await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
  ui.rerender(<ObservedTranscript sessionId="new" provider="pi" />);
  await ui.findByText('history:new');
  const emit = (sessionId: string | undefined, kind: string, content: string) => {
    for (const listener of listeners) listener({ kind, id: kind, sessionId, content, provider: 'pi', timestamp: Date.now() });
  };
  act(() => {
    resolveOld(historyPage('old'));
    emit('new', 'stream_delta', 'only ');
    emit('old', 'stream_delta', 'wrong');
    emit(undefined, 'text', 'unscoped');
    emit('old', 'complete', '');
    emit('new', 'stream_delta', 'new');
    emit('new', 'stream_end', '');
  });
  await ui.findByText('only new');
  expect(ui.container.textContent).not.toMatch(/history:old|wrong|unscoped/);
  expect(sendMessage.mock.calls.map(([frame]) => frame)).toEqual(['old', 'new'].map(sessionId =>
    ({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] })));
  ui.unmount();
  expect(listeners.size).toBe(0);
});

it('uses the shared grouped pane, with local anchors, live preferences and no host controls or author', async () => {
  history.mockImplementation(async () => Response.json({ data: {
    messages: ['one', 'two'].map(id => ({ id, sessionId: 'task', kind: 'tool_use', toolName: 'Read',
      toolId: id, toolInput: { file_path: id }, timestamp: '2026-01-01' })), total: 2, hasMore: false,
  } }));
  const tree = () => <ChatHostExtensionContext.Provider value={{ assistantAuthorLabel: 'LEFT', historyControl: <b>ARCHIVE</b>,
    timelineEvents: [{ type: 'assistant', content: 'LEFT EVENT', timestamp: '2026-01-01' }] }}>
    <ObservedTranscript sessionId="task" provider="pi" />
  </ChatHostExtensionContext.Provider>;
  const ui = render(tree());
  const group = await ui.findByRole('button', { name: /x2/ });
  expect(group.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(group);
  const row = ui.container.querySelector('p[data-raw="true"]')!;
  expect(row.closest('.chat-messages-pane .chat-content-width')).not.toBeNull();
  expect(row.getAttribute('data-thinking')).toBe('false');
  expect(row.getAttribute('data-anchor')).toBe('false');
  expect(ui.container.textContent).not.toMatch(/LEFT|ARCHIVE/);
  preferences.showThinking = true;
  preferences.showRawParameters = false;
  ui.rerender(tree());
  expect(row.getAttribute('data-thinking')).toBe('true');
  expect(row.getAttribute('data-raw')).toBe('false');
  ui.unmount();
});

it('keeps concurrently mounted streams and an unmounted peer independent', async () => {
  history.mockImplementation(async () => Response.json({ data: { messages: [], total: 0, hasMore: false } }));
  const left = render(<ObservedTranscript sessionId="left" provider="pi" />);
  const right = render(<ObservedTranscript sessionId="right" provider="pi" />);
  const emit = (sessionId: string, content: string) => act(() => {
    for (const listener of listeners) listener({ id: content, sessionId, provider: 'pi',
      kind: 'text', role: 'assistant', content, timestamp: Date.now() });
  });
  emit('left', 'left only');
  emit('right', 'right only');
  await waitFor(() => expect(right.container.textContent).toContain('right only'));
  expect(left.container.textContent).toContain('left only');
  expect(left.container.textContent).not.toContain('right only');
  expect(right.container.textContent).not.toContain('left only');
  right.unmount();
  emit('left', 'left still connected');
  await left.findByText('left still connected');
  left.unmount();
});

it('follows both resize targets and pauses only for upward input without sharing reading positions', async () => {
  const key = 'session:follow';
  const saved = { anchor: 'first', timestamp: '', anchorOffset: 0, scrollTop: 200, visibleMessageCount: 20 };
  transcriptReadingCache.set(key, saved);
  const targets = new Set<Element>();
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(target: Element) {
      targets.add(target);
      if (target.matches('.chat-content-width')) resize = this.callback;
    }
    disconnect() { targets.clear(); }
  });
  history.mockImplementation(async () => Response.json({ data: {
    messages: [{ id: 'first', sessionId: 'follow', kind: 'text', role: 'assistant', content: 'tail', timestamp: '2026-01-01' }],
    hasMore: false, total: 1,
  } }));
  const ui = render(<ObservedTranscript sessionId="follow" provider="pi" />);
  try {
    const pane = (await ui.findByText('tail')).closest<HTMLElement>('.chat-messages-pane')!;
    const arrow = () => ui.container.querySelector<HTMLButtonElement>('button:has(svg.lucide-arrow-down)');
    let height = 1200;
    let viewport = 400;
    let top = 800;
    Object.defineProperties(pane, {
      scrollHeight: { get: () => height }, clientHeight: { get: () => viewport },
      scrollTop: { get: () => top, set: (y: number) => { top = Math.min(y, height - viewport); } },
    });
    expect(targets.has(pane)).toBe(true);
    expect(targets.has(pane.querySelector('.chat-content-width')!)).toBe(true);
    const move = (next: number) => { top = next; fireEvent.scroll(pane); };
    move(550);
    expect(arrow()).toBeNull();
    fireEvent.wheel(pane, { deltaY: 20 });
    move(580);
    viewport = 300;
    act(resize);
    expect(top).toBe(900);
    fireEvent.scroll(pane);
    // Chromium's compositor can move the pane before delivering a passive wheel listener.
    top = 800;
    fireEvent.wheel(pane, { deltaY: -100 });
    fireEvent.scroll(pane);
    height += 200;
    act(resize);
    expect(top).toBe(800);
    fireEvent.click(arrow()!);
    expect(top).toBe(1100);
    expect(arrow()).toBeNull();
    height += 100;
    act(resize);
    expect(top).toBe(1200);
    for (const up of [
      () => fireEvent.keyDown(pane, { key: 'PageUp' }),
      () => {
        fireEvent.touchStart(pane, { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(pane, { touches: [{ clientY: 180 }] });
      },
      () => fireEvent.pointerDown(pane, { clientX: 0 }),
    ]) {
      up();
      move(600);
      expect(arrow()).not.toBeNull();
      fireEvent.wheel(pane, { deltaY: 600 });
      move(1200);
      expect(arrow()).toBeNull();
    }
    expect(transcriptReadingCache.get(key)).toEqual(saved);
  } finally {
    ui.unmount();
    vi.unstubAllGlobals();
    transcriptReadingCache.delete(key);
  }
});

it('recovers a lost ACK, coalesces foreground signals, and syncs only scoped task notifications', () => {
  vi.useFakeTimers();
  sendMessage.mockClear();
  const refresh = vi.fn(async () => {});
  const store = { appendRealtime: vi.fn(), finalizeStreaming: vi.fn() } as unknown as SessionStore;
  const emit = (frame: Partial<ServerEvent>) => {
    for (const listener of listeners) listener({ sessionId: 'live', ...frame } as ServerEvent);
  };
  const ui = renderHook(() => useObservedSubscription('live', 'opencode', true, store, refresh));
  try {
    expect(sendMessage).toHaveBeenCalledOnce();
    emit({ sessionId: 'other', kind: 'chat_subscribed', isProcessing: true });
    vi.advanceTimersByTime(5000);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5000);
    expect(sendMessage).toHaveBeenCalledTimes(2); // The second ACK timeout backs off.
    emit({ kind: 'chat_subscribed', isProcessing: true });
    vi.advanceTimersByTime(30000);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    emit({ kind: 'task_status', event: 'updated', seq: 4 });
    emit({ sessionId: 'other', kind: 'task_status', event: 'notification' });
    expect(refresh).toHaveBeenCalledTimes(2);
    emit({ kind: 'task_status', event: 'notification', seq: 5 });
    emit({ kind: 'task_status', event: 'notification', seq: 5 });
    expect(refresh).toHaveBeenCalledTimes(3);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fireEvent(document, new Event('visibilitychange'));
      fireEvent.focus(window);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      hidden.mockRestore();
    }
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.focus(window);
    vi.advanceTimersByTime(500);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage).toHaveBeenLastCalledWith({ type: 'chat.subscribe', sessions: [{ sessionId: 'live', lastSeq: 5 }] });
    expect(refresh).toHaveBeenCalledTimes(4);
    emit({ kind: 'chat_subscribed', isProcessing: false });
    vi.advanceTimersByTime(1500);
    expect(sendMessage).toHaveBeenCalledTimes(4);
    emit({ kind: 'complete' });
    vi.advanceTimersByTime(30000);
    expect(sendMessage).toHaveBeenCalledTimes(4);
    fireEvent.focus(window);
    vi.advanceTimersByTime(500);
    expect(sendMessage).toHaveBeenCalledTimes(5);
    ui.unmount();
    fireEvent.focus(window);
    vi.advanceTimersByTime(60000);
    expect(sendMessage).toHaveBeenCalledTimes(5);
    expect(listeners.size).toBe(0);
  } finally {
    ui.unmount();
    vi.useRealTimers();
  }
});

it('loads one earlier page at the top and restores the old leading row, not the bottom', async () => {
  const page = (offset: number) => Response.json({ data: {
    messages: Array.from({ length: 20 }, (_, index) => {
      const n = 20 - offset + index;
      return { id: 'm' + n, sessionId: 'pages', kind: 'text', role: 'assistant',
        content: 'row-' + n, timestamp: new Date(1000 * n).toISOString() };
    }), total: 40, hasMore: offset === 0,
  } });
  let finish!: () => void;
  history.mockImplementation(async (_id, { offset = 0 }) => offset === 0 ? page(0) :
    new Promise<Response>(resolve => { finish = () => resolve(page(offset)); }));
  const ui = render(<ObservedTranscript sessionId="pages" provider="pi" />);
  const old = await ui.findByText('row-20');
  const anchor = old.closest<HTMLElement>('[data-message-timestamp]')!;
  const pane = old.closest<HTMLElement>('.chat-messages-pane')!;
  Object.defineProperties(pane, { scrollHeight: { value: 3200 }, clientHeight: { value: 500 } });
  vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, ui.queryByText('row-0') ? 900 : 0, 100, 50));
  pane.scrollTop = 2700;
  fireEvent.wheel(pane, { deltaY: -2700 });
  pane.scrollTop = 0;
  fireEvent.scroll(pane);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  fireEvent.scroll(pane);
  act(() => finish());
  await ui.findByText('row-0');
  expect(pane.scrollTop).toBe(900);
  expect(history.mock.calls.filter(([id, opts]) => id === 'pages' && opts.offset === 20)).toHaveLength(1);
  ui.unmount();
});
