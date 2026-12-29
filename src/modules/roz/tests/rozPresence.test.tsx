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
  owner: '7', titles: vi.fn(), latestId: 10, sessionId: 'main', busy: new Set<string>(), background: new Set<string>(),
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
vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: fixture.owner } }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => fixture.busy,
  useBackgroundSessionIdSet: () => fixture.background,
}));
vi.mock('@/shared/api', async (original) => ({
  ...await original<Record<string, unknown>>(),
  api: { roz: {
    presence: fixture.presence, threads: fixture.titles,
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
const conversation = () => within(screen.getByRole('banner').querySelector('nav')!).getByRole('link', { name: /conversation/ });
const dot = () => within(conversation()).queryByRole('img', { name: 'unread' });
function emit(kind: string, eventId?: number) {
  if (eventId !== undefined) fixture.latestId = Math.max(fixture.latestId, eventId);
  act(() => fixture.listeners.forEach(listener => listener({ kind, eventId })));
}
beforeEach(() => {
  localStorage.clear();
  fixture.owner = '7';
  fixture.titles.mockReset().mockImplementation(async () => Response.json({ items: [], nextOffset: null }));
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
  const entries = screen.getAllByRole('link', { name: '小维', description: /小维 · replying/ });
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
  expect(screen.getAllByRole('link', { name: '小维', description: /小维 · unread/ })).toHaveLength(3);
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
  expect(expandedCard.getAttribute('aria-current')).toBe('page');
  expect(expandedCard.classList.contains('ring-inset')).toBe(true);
  idle.unmount();

  const unselected = mount('/projects/demo');
  await waitFor(() => expect(screen.getAllByRole('link', { name: '小维' }).filter(link => link.hasAttribute('aria-description'))).toHaveLength(3));
  const [unselectedCard] = screen.getAllByRole('link', { name: '小维' });
  expect(unselectedCard.hasAttribute('aria-current')).toBe(false);
  expect(unselectedCard.classList.contains('ring-inset')).toBe(false);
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

const topics = Array.from({ length: 6 }, (_, i) => ({
  id: '11111111-1111-4111-8111-11111111111' + i, title: 'Topic ' + i, version: 1,
}));
function active(count: number) {
  const threads = topics.slice(0, count).map(({ id }, i) => ({
    threadId: id, version: 1, latestId: i ? 0 : 2, pending: i ? 0 : 12, running: 1,
  }));
  fixture.presence.mockImplementation(async () => Response.json({ sessionId: 'main', latestId: 0, threads }));
  fixture.titles.mockImplementation(async () => Response.json({ items: topics.slice(0, count), nextOffset: null }));
  return threads;
}

it('keeps both running dots inline after their tab labels alongside the pending badge', async () => {
  active(1);
  fixture.busy.add('main');
  const view = mount('/roz/tasks');
  const reply = await within(conversation()).findByRole('img', { name: 'replying' });
  const task = view.container.querySelector('nav a[href="/roz/tasks"]')!;
  const running = task.querySelector('.roz-running-dot')!;
  for (const indicator of [reply, running]) {
    expect(indicator.previousElementSibling?.classList.contains('sr-only')).toBe(true);
    expect(indicator.classList.contains('absolute')).toBe(false);
    expect(indicator.classList.contains('shrink-0')).toBe(true);
  }
  expect(running.classList.contains('dark:bg-teal-400')).toBe(true);
  expect(task.querySelector('.roz-task-badge')?.textContent).toBe('9+');
});

it.each([0, 4, 6])('shows a compact sidebar for %i active topics', async count => {
  active(count);
  mount('/workspace');
  await screen.findByRole('heading', { name: '小维' });
  if (count) await screen.findByTitle('Topic 0');
  expect(screen.queryAllByRole('link', { name: /Topic/ })).toHaveLength(Math.min(count, 4));
  expect(fixture.titles).toHaveBeenCalledTimes(count ? 1 : 0);
  const main = screen.getAllByRole('link', { name: '小维' })[0];
  const card = main.closest('.border.rounded-xl');
  expect(card).toBeTruthy();
  const list = screen.queryByRole('navigation', { name: 'threadList' });
  expect(!!list).toBe(count > 0);
  expect(card?.querySelector('.border-t')).toBe(list);
  expect(!!screen.queryByText('threadExpand')).toBe(count > 4);
  if (!count) return;
  expect(screen.getAllByText('9+').length).toBeGreaterThanOrEqual(2);
  if (count > 4) {
    fireEvent.click(screen.getByText('threadExpand'));
    expect(screen.getByTitle('Topic 5')).toBeTruthy();
    fireEvent.click(screen.getByText('threadCollapse'));
    expect(screen.queryByTitle('Topic 5')).toBeNull();
    fireEvent.click(screen.getByText('threadExpand'));
    fireEvent.click(screen.getByTitle('Topic 5'));
    expect(card?.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(screen.getByTitle('Topic 5').getAttribute('aria-current')).toBe('page');
    fireEvent.click(main);
    expect(card?.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(main.getAttribute('aria-current')).toBe('page');
  }
});

it('shows one sidebar pulse per topic, prioritizing waiting over unread over running', async () => {
  const rows = active(4);
  rows[1].latestId = 3;
  rows[3].running = 0;
  mount('/workspace');
  await screen.findByTitle('Topic 0');
  for (const [title, label, colors] of [
    ['Topic 0', 'statusWaiting', ['bg-amber-500']],
    ['Topic 1', 'unread', ['bg-teal-600', 'dark:bg-teal-400']],
    ['Topic 2', 'statusActive', ['bg-purple-500', 'dark:bg-purple-400']],
  ] as const) {
    const row = screen.getByTitle(title);
    expect(row.classList.contains('relative')).toBe(true);
    const indicator = within(row).getByRole('img');
    expect(indicator.getAttribute('aria-label')).toBe(label);
    expect(indicator.title).toBe(label);
    expect(indicator.textContent).toBe('');
    // Only the inner dot pulses. Its opaque backing keeps the focus outline from showing through.
    expect([...indicator.classList]).toEqual(expect.arrayContaining(['absolute', 'bg-card', 'rounded-full']));
    expect(indicator.classList.contains('motion-safe:animate-pulse')).toBe(false);
    expect([...indicator.firstElementChild!.classList]).toEqual(expect.arrayContaining([
      'size-2', 'rounded-full', 'motion-safe:animate-pulse', ...colors,
    ]));
  }
  const idle = screen.getByTitle('Topic 3');
  expect(within(idle).queryByRole('img')).toBeNull();
  expect(idle.firstElementChild?.matches('svg')).toBe(true);
});

it('shares deduplicated pages with the menu, refreshes once and retains titles offline', async () => {
  const rows = active(6);
  fixture.titles.mockImplementationOnce(async () => Response.json({ items: topics.slice(0, 4), nextOffset: 100 }))
    .mockImplementationOnce(async () => Response.json({ items: topics.slice(3), nextOffset: null }));
  mount('/roz?thread=' + topics[5].id);
  expect((await screen.findByTitle('Topic 5')).getAttribute('aria-current')).toBe('page');
  expect(fixture.titles.mock.calls.map(call => call[1])).toEqual([0, 100]);
  fireEvent.click(screen.getByRole('button', { name: /threadSwitch/ }));
  const dialog = within(screen.getByRole('dialog'));
  const sidebar = within(screen.getByRole('navigation', { name: 'threadList' }));
  expect(dialog.getAllByRole('button', { name: /Topic/ })).toHaveLength(6);
  const entry = within(dialog.getByRole('button', { name: /Topic 0/ }));
  expect(entry.getByText('statusWaiting')).toBeTruthy();
  expect(entry.getByText('unread')).toBeTruthy();
  expect(entry.getByText('statusActive')).toBeTruthy();
  rows[0].pending = 0;
  emit('roz_task_event');
  await waitFor(() => expect(within(sidebar.getByTitle('Topic 0')).queryByRole('img', { name: 'statusWaiting' })).toBeNull());
  expect(fixture.titles).toHaveBeenCalledTimes(2);
  fixture.titles.mockRejectedValueOnce(new Error('offline'));
  emit('roz_thread_changed');
  emit('roz_thread_changed');
  await dialog.findByText('common:buttons.retry');
  expect(fixture.titles).toHaveBeenCalledTimes(3);
  expect(sidebar.getByTitle('Topic 5')).toBeTruthy();
  fireEvent.click(dialog.getByText('common:buttons.retry'));
  await waitFor(() => expect(dialog.queryByText('common:buttons.retry')).toBeNull());
  expect(fixture.titles).toHaveBeenCalledTimes(4);
});

it.each(['initial', 'refresh'])('recovers a failed %s title read on reconnect without a version change', async phase => {
  active(4);
  const fail = () => fixture.titles.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  if (phase === 'initial') fail();
  mount('/workspace');
  if (phase === 'refresh') {
    await screen.findByTitle('Topic 0');
    fail();
    emit('roz_thread_changed');
  }
  await screen.findByText('common:buttons.retry');
  expect(!!screen.queryByTitle('Topic 0')).toBe(phase === 'refresh');
  const reads = fixture.titles.mock.calls.length;
  expect(fixture.presence).toHaveBeenCalledTimes(reads);
  emit('websocket_reconnected');
  await waitFor(() => expect(screen.queryByText('common:buttons.retry')).toBeNull());
  expect(screen.getByTitle('Topic 0')).toBeTruthy();
  expect(fixture.titles).toHaveBeenCalledTimes(reads + 1);
  emit('websocket_reconnected');
  await waitFor(() => expect(fixture.presence).toHaveBeenCalledTimes(reads + 2));
  expect(fixture.titles).toHaveBeenCalledTimes(reads + 1);
});

it('ignores legacy entry storage updates and aborts late title pages on account switch', async () => {
  active(4);
  let finish!: (response: Response) => void;
  fixture.titles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const key = 'roz.lastConversation:v1:7';
  localStorage.setItem(key, topics[2].id);
  const view = mount('/workspace');
  await waitFor(() => expect(finish).toBeDefined());
  const target = () => screen.getAllByRole('link', { name: '小维' })[0].getAttribute('href');
  expect(target()).toBe('/roz');
  fireEvent(window, new StorageEvent('storage', { key, newValue: topics[1].id }));
  expect(target()).toBe('/roz');
  fixture.owner = 'a:b';
  active(0);
  view.rerender(<MemoryRouter><Workspace /></MemoryRouter>);
  expect(fixture.titles.mock.calls[0][2].signal.aborted).toBe(true);
  await act(async () => finish(Response.json({ items: topics, nextOffset: null })));
  expect(target()).toBe('/roz');
  expect(screen.queryByTitle('Topic 0')).toBeNull();
});

it('coalesces invalidations during pagination, then recovers a missed rename on reconnect', async () => {
  const rows = active(4);
  let finish!: (response: Response) => void;
  fixture.titles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mount('/workspace');
  await waitFor(() => expect(finish).toBeDefined());
  emit('roz_thread_changed');
  emit('roz_thread_changed');
  await waitFor(() => expect(fixture.presence).toHaveBeenCalledTimes(2));
  expect(fixture.titles).toHaveBeenCalledTimes(1);
  await act(async () => finish(Response.json({ items: [], nextOffset: null })));
  await screen.findByTitle('Topic 0');
  expect(fixture.titles).toHaveBeenCalledTimes(2);
  rows[0].version++;
  fixture.titles.mockImplementationOnce(async () => Response.json({
    items: [{ ...topics[0], title: 'Renamed', version: 2 }, ...topics.slice(1, 4)], nextOffset: null,
  }));
  emit('websocket_reconnected');
  await screen.findByTitle('Renamed');
  expect(fixture.titles).toHaveBeenCalledTimes(3);
});

it('discards the ongoing page immediately when an archive arrives', async () => {
  const rows = active(4);
  let finish!: (response: Response) => void;
  mount('/workspace');
  await screen.findByTitle('Topic 0');
  fixture.titles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  emit('roz_thread_changed');
  await waitFor(() => expect(finish).toBeDefined());
  const [removed] = rows.splice(0, 1);
  fixture.titles.mockImplementation(async () => Response.json({ items: topics.slice(1, 4), nextOffset: null }));
  act(() => fixture.listeners.forEach(fn => fn({
    kind: 'roz_thread_changed', threadId: removed.threadId, change: 'archive', version: 2,
  })));
  expect(screen.queryByTitle('Topic 0')).toBeNull();
  expect(fixture.titles.mock.calls[1][2].signal.aborted).toBe(true);
  await act(async () => finish(Response.json({ items: topics, nextOffset: null })));
  await waitFor(() => expect(fixture.titles).toHaveBeenCalledTimes(3));
  expect(screen.queryByTitle('Topic 0')).toBeNull();
});
