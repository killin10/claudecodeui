import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { RozPage } from '@/modules/roz/RozPage';
import { RozHeaderChip, RozSidebarCard } from '@/modules/roz/RozSidebarCard';
import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { RozPresenceProvider } from '@/modules/roz/context/RozPresenceProvider';
import type { ServerEvent } from '@/shared/types';

const fixture = vi.hoisted(() => ({
  latestId: 10, sessionId: 'main', busy: new Set<string>(), background: new Set<string>(),
  listeners: new Set<(event: ServerEvent) => void>(), presence: vi.fn(),
  tasks: [] as Array<Record<string, unknown>>,
  connectionStatus: 'connected' as 'connecting' | 'connected' | 'disconnected',
}));
const subscribe = (listener: (event: ServerEvent) => void) => {
  fixture.listeners.add(listener);
  return () => fixture.listeners.delete(listener);
};
vi.mock('@/shared/context/WebSocketContext', () => ({
  useOptionalWebSocket: () => ({
    subscribe,
    isConnected: fixture.connectionStatus === 'connected',
    connectionStatus: fixture.connectionStatus,
  }),
}));
const chime = vi.hoisted(() => vi.fn());
vi.mock('@/shared/spokenSessionNames', () => ({ playSessionNotification: chime }));
vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => fixture.busy,
  useBackgroundSessionIdSet: () => fixture.background,
}));
vi.mock('@/shared/api', async (original) => ({
  ...await original<Record<string, unknown>>(),
  api: { roz: {
    presence: fixture.presence,
    tasks: async () => Response.json(fixture.tasks),
    settings: async () => Response.json({ paused: false, name: '小维' }),
  } },
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/modules/roz/RozTasksView', () => ({ RozTasksView: () => null }));
vi.mock('@/modules/roz/RozSettings', () => ({ RozSettings: () => null }));
vi.mock('react-i18next', async (original) => ({
  ...await original<Record<string, unknown>>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function Reader() {
  const { acknowledge, cursors } = useMainPresence();
  return <button onClick={() => acknowledge?.('', cursors?.get('')?.latest ?? 0)}>Bottom</button>;
}
function Workspace() {
  const { pathname } = useLocation();
  const [tab, setTab] = useState('chat');
  return <RozPresenceProvider chatOpen={pathname === '/roz' && tab === 'chat'}>
    <RozSidebarCard /><RozSidebarCard variant="collapsed" /><RozHeaderChip />
    <RozPage activeTab={tab} onSelectChat={() => setTab('chat')}>
      <Reader /><button onClick={() => setTab('files')}>Files</button>
    </RozPage>
  </RozPresenceProvider>;
}
const mount = (path = '/roz') => render(<MemoryRouter initialEntries={[path]}><Workspace /></MemoryRouter>);
const conversation = () => within(screen.getByRole('navigation')).getByRole('link', { name: /conversation/ });
const dot = () => within(conversation()).queryByRole('img', { name: 'unread' });
function emit(kind: string, eventId?: number) {
  if (eventId !== undefined) fixture.latestId = Math.max(fixture.latestId, eventId);
  act(() => fixture.listeners.forEach(listener => listener({ kind, eventId })));
}
beforeEach(() => {
  localStorage.clear();
  fixture.busy.clear();
  fixture.background.clear();
  fixture.sessionId = 'main';
  fixture.latestId = 10;
  localStorage.setItem('roz.lastRead:7', '10');
  fixture.tasks = [];
  fixture.connectionStatus = 'connected';
  fixture.presence.mockReset().mockImplementation(async () =>
    Response.json({ sessionId: fixture.sessionId, latestId: fixture.latestId }));
});
afterEach(() => vi.restoreAllMocks());

it('alerts on live human-facing events only, not on refreshes, review progress or main completions', async () => {
  mount('/roz/tasks');
  await waitFor(() => expect(fixture.presence).toHaveBeenCalled());
  emit('roz_task_event', 11);
  emit('roz_main_turn_settled', 12);
  const send = (eventId: number, rozEventKind: string) => act(() => {
    fixture.listeners.forEach(listener => listener({ kind: 'roz_task_event', eventId, rozEventKind }));
  });
  send(13, 'progress');
  expect(chime).not.toHaveBeenCalled();
  send(14, 'question');
  expect(document.title).toMatch(/^\[!\]/);
  send(15, 'issue');
  send(16, 'delivery');
  expect(document.title).toMatch(/^\[Done\]/);
  expect(chime.mock.calls.map(([value]) => value.event)).toEqual(['attention', 'attention', 'finished']);
});

it('shares one binding, pulses all entries and rebinds when another executor creates a generation', async () => {
  fixture.busy.add('main');
  mount('/roz/tasks');
  await screen.findByRole('status', { name: '' });
  await waitFor(() => expect(conversation().querySelector('[aria-label="replying"]')).toBeTruthy());
  expect(screen.getByRole('heading', { name: '小维' }).title).toBe('小维');
  const entries = screen.getAllByRole('link', { name: '小维', description: '小维 · replying' });
  expect(entries).toHaveLength(3);
  for (const entry of entries) {
    expect(entry.title).toContain('replying');
    expect(entry.querySelector('[class*="animate-pulse"]')).toBeTruthy();
  }
  expect(screen.queryByText('ready')).toBeNull();
  expect(fixture.presence).toHaveBeenCalledTimes(1);
  fixture.sessionId = 'next-generation';
  emit('roz_session_bound');
  await screen.findByText('ready');
  expect(screen.queryAllByRole('link', { name: '小维', description: /replying/ })).toHaveLength(0);
});

it('requires a bottom acknowledgement rather than opening chat, tasks, or a background tab', async () => {
  let visibility: DocumentVisibilityState = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  const view = mount();
  fireEvent.click(screen.getByText('Files'));
  emit('roz_task_event', 13);
  await waitFor(() => expect(dot()).toBeTruthy());
  expect(screen.getAllByRole('link', { name: '小维', description: '小维 · unread' })).toHaveLength(3);
  fireEvent.click(screen.getByText('Bottom'));
  expect(localStorage.getItem('roz.lastRead:7')).toBe('10');
  fireEvent.click(conversation());
  expect(dot()).toBeTruthy();
  visibility = 'hidden';
  fireEvent.click(screen.getByText('Bottom'));
  expect(dot()).toBeTruthy();
  view.unmount();
  visibility = 'visible';
  mount('/roz/tasks');
  await waitFor(() => expect(dot()).toBeTruthy());
  fireEvent.click(conversation());
  expect(dot()).toBeTruthy();
  fireEvent.click(screen.getByText('Bottom'));
  expect(dot()).toBeNull();
  expect(localStorage.getItem('roz.lastRead:7')).toBe('13');
});

it('isolates Side Chat watermarks, including the first snapshot, storage sync and WS archive', async () => {
  let threads = [{ threadId: 'side', version: 2, latestId: 30, pending: 2, running: 0 }];
  fixture.presence.mockImplementation(async () => Response.json({ sessionId: 'main', latestId: 12, threads }));
  mount();
  await waitFor(() => expect(dot()).toBeTruthy());
  fireEvent.click(screen.getByText('Bottom'));
  expect(localStorage.getItem('roz.lastRead:7')).toBe('12');
  expect(localStorage.getItem('roz.lastRead:7:side')).toBeNull();
  expect(dot()).toBeTruthy();
  const key = 'roz.lastRead:7:side';
  localStorage.setItem(key, '30');
  fireEvent(window, new StorageEvent('storage', { key }));
  expect(dot()).toBeNull();
  threads = [{ ...threads[0], latestId: 31 }];
  emit('roz_task_event');
  await waitFor(() => expect(dot()).toBeTruthy());
  threads = [];
  emit('roz_thread_changed');
  await waitFor(() => expect(dot()).toBeNull());
  expect(localStorage.getItem(key)).toBe('30');
});

it('hides connection indicator while connected or connecting, and surfaces a reconnecting status only when disconnected', async () => {
  const connected = mount();
  await waitFor(() => expect(screen.getByRole('heading', { name: '小维' })).toBeTruthy());
  expect(screen.queryByRole('img', { name: 'common:status.chatConnected' })).toBeNull();
  expect(screen.queryByRole('status', { name: 'common:status.chatConnectionLost' })).toBeNull();
  connected.unmount();

  fixture.connectionStatus = 'connecting';
  const connecting = mount();
  await waitFor(() => expect(screen.getByRole('heading', { name: '小维' })).toBeTruthy());
  expect(screen.queryByRole('status', { name: 'common:status.chatConnectionLost' })).toBeNull();
  connecting.unmount();

  fixture.connectionStatus = 'disconnected';
  mount();
  const warning = await screen.findByRole('status', { name: 'common:status.chatConnectionLost' });
  expect(within(warning).getByText('common:status.reconnecting')).toBeTruthy();
});

it('avoids duplicate replying dots but shows active tasks only inside the header dialog', async () => {
  const idle = mount('/roz');
  await waitFor(() => expect(screen.getByRole('heading', { name: '小维' })).toBeTruthy());
  expect(idle.container.querySelector('[class*="bg-emerald"]')).toBeNull();
  expect(idle.container.querySelector('[class*="animate-pulse"]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'statusActive' })).toBeNull();
  const [expandedCard] = screen.getAllByRole('link', { name: '小维' });
  expect(expandedCard.className).toContain('border-teal-600/45');
  idle.unmount();

  const unselected = mount('/projects/demo');
  await waitFor(() => expect(screen.getAllByRole('link', { name: '小维' })).toHaveLength(3));
  const [unselectedCard] = screen.getAllByRole('link', { name: '小维' });
  expect(unselectedCard.className).not.toContain('border-teal-600/45');
  expect(unselectedCard.className).toContain('border-border/80');
  unselected.unmount();

  fixture.busy.add('main');
  const replyingMain = mount('/roz');
  await screen.findByRole('status', { name: '' });
  // Already on /roz: header shows replying, so the Conversation nav tab does not duplicate the dot.
  expect(conversation().querySelector('[aria-label="replying"]')).toBeNull();
  replyingMain.unmount();
  fixture.busy.clear();

  fixture.tasks = [{
    id: 'task-1',
    title: 'Simplify digests',
    status: 'running',
    latestSessionId: 'sess-1',
    provider: 'claude',
    model: 'claude-sonnet',
    updated: 1000,
  }, {
    id: 'task-2', title: 'Queued check', status: 'queued', updated: 999,
  }];
  const activeMain = mount('/roz');
  const chip = await screen.findByRole('button', { name: 'statusActive' });
  expect(screen.queryByText('Simplify digests')).toBeNull();
  expect(screen.queryByText('Queued check')).toBeNull();
  fireEvent.click(chip);
  const overview = within(screen.getByRole('dialog', { name: 'statusActive' }));
  expect(overview.getAllByRole('listitem')).toHaveLength(2);
  expect(overview.getByText('Simplify digests')).toBeTruthy();
  expect(overview.getByText('Queued check')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(chip.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('ready')).toBeNull();
  expect(activeMain.container.querySelector('[class*="bg-emerald"]')).toBeNull();
  // The same overview remains available on other Roz pages.
  fireEvent.click(screen.getByRole('link', { name: 'common:navigation.settings' }));
  await screen.findByRole('button', { name: 'statusActive' });
});
