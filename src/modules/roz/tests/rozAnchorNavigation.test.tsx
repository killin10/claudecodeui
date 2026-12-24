import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContext, useState } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext, ChatInterface } from '@/modules/chat';
import { RozPage } from '@/modules/roz/RozPage';
import { useRozSession } from '@/modules/roz/hooks/useRozSession';
import { api } from '@/shared/api';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';

const subscribe = () => () => {};
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe, isConnected: true }),
  useOptionalWebSocket: () => ({ subscribe, isConnected: true }),
}));
vi.mock('@/modules/shell', () => ({}));
vi.mock('@/modules/task-master', () => ({ useTasksSettings: () => ({ tasksEnabled: false }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}), usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/roz/RozTasksView', () => ({ RozTasksView: () => null }));

const start = Date.UTC(2026, 0, 1);
const session = () => Response.json({
  sessionId: 'main', execution: { provider: 'claude', model: 'default', permissionMode: 'default' },
  details: { project: { projectId: 'p', displayName: 'test', path: '/test', fullPath: '/test' } },
});
const messages = Array.from({ length: 40 }, (_, index) => ({
  id: `m${index}`, kind: 'text', role: 'user', content: `turn ${index}`, provider: 'claude',
  sessionId: 'main', timestamp: new Date(start + index * 1000).toISOString(),
}));
const events = [10, 30].map(id => ({
  id, task: `task-${id}`, title: `Task ${id}`, kind: 'question', body: `Question ${id}`,
  time: start + id * 1000 + 500, run: 'run', artifacts: [],
}));

function AnchorProbe() {
  const host = useContext(ChatHostExtensionContext);
  return <output data-testid="anchor">{host?.activeTimelineAnchorId}</output>;
}

function Workspace({ mobile }: { mobile: boolean }) {
  const { pathname, hash } = useLocation();
  const main = pathname === '/roz';
  const roz = useRozSession(main, subscribe);
  // Preserve the workspace tab while the task route keeps the same session mounted.
  const [tab, setTab] = useState('chat');
  return <>
    <Link to="/roz/tasks/task-30">Leave</Link>
    <Link to="/roz">Return</Link>
    <Link to="/roz#roz-event-30">Recent</Link>
    <Link to="/roz#roz-event-10">Older</Link>
    <Link to="/roz#roz-reply-30">Respond</Link>
    <Link to="/roz#roz-event-30" state={{ rozQuote: 'Question 30' }}>Quote</Link>
    <button onClick={() => setTab('files')}>Show files</button>
    <button onClick={() => setTab('chat')}>Show chat</button>
    <output data-testid="route">{tab}{hash}</output>
    <RozPage activeTab={tab} isMobile={mobile} onSelectChat={() => setTab('chat')}
      sessionState={{ ...roz, sessionId: roz.id, hasSession: Boolean(roz.selection) }}>
      <AnchorProbe />
      {roz.selection && <div hidden={tab !== 'chat'}>
        <ChatInterface isActive={main && roz.ready && tab === 'chat'} selectedProject={roz.selection.project}
          selectedSession={roz.selection.session} ws={null} sendMessage={() => {}} />
      </div>}
    </RozPage>
  </>;
}

const originalScroll = Element.prototype.scrollIntoView;
const centers: string[] = [];
beforeEach(() => {
  localStorage.clear();
  centers.length = 0;
  Element.prototype.scrollIntoView = function (options) {
    const row = this.closest('[data-quote-host]');
    if (row && typeof options === 'object' && options.block === 'center') {
      centers.push(row.closest('.hidden, [hidden]') ? 'hidden' : row.id);
    }
  };
  vi.stubGlobal('fetch', async () => Response.json([]));
  vi.spyOn(api.providers, 'capabilities').mockResolvedValue(Response.json({ success: true, data: { providers: [] } }));
  vi.spyOn(api.roz, 'archive').mockImplementation(async () => Response.json({ before: null, turns: [] }));
  vi.spyOn(api.roz, 'events').mockImplementation(async after => Response.json(after ? [] : events));
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => Response.json({ mode: 'manual', items: [] }));
});
afterEach(() => {
  Element.prototype.scrollIntoView = originalScroll;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = (text: string) => fireEvent.click(screen.getByText(text));
async function mount(mobile = false) {
  let resume!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resume = resolve; });
  vi.spyOn(api.roz, 'openSession').mockResolvedValueOnce(session()).mockReturnValue(delayed);
  const pages = vi.spyOn(api.providers, 'sessionMessages').mockImplementation(async (_, options) => {
    const limit = options?.limit ?? messages.length;
    return Response.json({ messages: messages.slice(-limit), total: messages.length, hasMore: limit < messages.length });
  });
  const { container } = render(
    <MemoryRouter initialEntries={['/roz']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <UiPreferencesProvider>
        <SessionProtectionProvider><Workspace mobile={mobile} /></SessionProtectionProvider>
      </UiPreferencesProvider>
    </MemoryRouter>,
  );
  await screen.findByText('Question 30');
  await waitFor(() => expect(container.querySelector('[data-message-key]')).not.toBeNull());
  expect(document.getElementById('roz-event-10')).toBeNull();
  const pane = container.querySelector<HTMLDivElement>('.chat-messages-pane')!;
  const fullLoads = () => pages.mock.calls.filter(([, options]) => options?.limit === null).length;
  const ready = async () => {
    await act(async () => resume(session()));
    expect(container.querySelector('.chat-messages-pane')).toBe(pane);
    expect(pane.closest('.hidden, [hidden]')).toBeNull();
  };
  return { pane, fullLoads, ready };
}

it('waits for mobile chat visibility, then centers once per navigation, not per tab change', async () => {
  const { pane, ready, fullLoads } = await mount(true);
  click('Leave');
  click('Recent');
  expect(pane.closest('.hidden')).not.toBeNull();
  expect(centers).toEqual([]);
  expect(screen.getByTestId('anchor').textContent).toBe('');
  await ready();
  expect(centers).toEqual(['roz-event-30']);
  vi.mocked(api.roz.events).mockResolvedValueOnce(Response.json([
    { ...events[1], id: 31, body: 'Later update', time: start + 31500 },
  ]));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Later update');
  expect(centers).toHaveLength(1);
  click('Show files');
  expect(screen.getByTestId('route').textContent).toBe('files#roz-event-30');
  click('Show chat');
  expect(centers).toHaveLength(1);
  click('Show files');
  click('Recent');
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-event-30');
  expect(centers).toEqual(['roz-event-30', 'roz-event-30']);
  expect(fullLoads()).toBe(0);
});

it('does not consume the history expansion while inactive; requests all messages once and mounts the card', async () => {
  const { ready, fullLoads } = await mount();
  click('Leave');
  click('Older');
  expect(screen.getByTestId('anchor').textContent).toBe('');
  expect(fullLoads()).toBe(0);
  await ready();
  await screen.findByText('Question 10');
  expect(fullLoads()).toBe(1);
  expect(centers).toEqual(['roz-event-10']);
});

it('selects chat from Files but defers reply, focus and hash replacement until reactivation', async () => {
  const { ready } = await mount();
  const input = document.querySelector('textarea')!;
  click('Show files');
  click('Leave');
  click('Respond');
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-reply-30');
  expect(input.value).toBe('');
  expect(centers).toEqual([]);
  await ready();
  expect(input.value).toContain('[Task 30](/roz#roz-event-30)');
  expect(document.activeElement).toBe(input);
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-event-30');
  expect(centers).toEqual(['roz-event-30']);
});

it('centers and highlights a quoted passage only after the retained chat is visible', async () => {
  const { ready } = await mount();
  click('Leave');
  click('Quote');
  expect(centers).toEqual([]);
  await ready();
  expect(centers).toEqual(['roz-event-30']);
  await waitFor(() => expect(screen.getByText('Question 30').classList.contains('search-highlight-flash')).toBe(true));
  expect(centers).toEqual(['roz-event-30', 'roz-event-30']);
});

it('allows ordinary reading restoration on a return without an anchor', async () => {
  const { pane, ready } = await mount();
  Object.defineProperties(pane, { clientHeight: { value: 500 }, scrollHeight: { value: 4000 } });
  // Move the row while away: restoration must use the reading anchor, not the old scrollTop.
  let layoutShift = 0;
  pane.querySelectorAll<HTMLElement>('[data-message-key], [data-quote-host]').forEach((row, index) => {
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, index * 100 + layoutShift - pane.scrollTop, 300, 100));
  });
  pane.scrollTop = 1200;
  fireEvent.wheel(pane, { deltaY: -100 });
  fireEvent.scroll(pane);
  click('Leave');
  layoutShift = 50;
  pane.scrollTop = 0;
  click('Return');
  await ready();
  await waitFor(() => expect(pane.scrollTop).toBe(1250));
  expect(centers).toEqual([]);
});
