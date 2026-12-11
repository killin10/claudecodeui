import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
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
