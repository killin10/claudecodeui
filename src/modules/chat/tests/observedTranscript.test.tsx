import { act, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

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
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: history } } }));
vi.mock('@/modules/chat/transcript/MessageComponent', () => ({
  default: ({ message }: { message: ChatMessage }) => <p>{message.content}</p>,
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
