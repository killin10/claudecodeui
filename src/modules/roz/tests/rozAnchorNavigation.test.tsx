import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContext, useState } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { Followup, FollowupSource } from '@shared/roz';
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
vi.mock('@/modules/roz/RozSettings', () => ({ RozSettings: () => null }));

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
    const row = this.closest<HTMLElement>('[data-quote-host], [data-message-key]');
    if (row && typeof options === 'object' && options.block === 'center') {
      centers.push(row.closest('.hidden, [hidden]') ? 'hidden' : row.id || row.dataset.messageKey!);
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
function renderWorkspace(path: string, mobile = false) {
  return render(
    <MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <UiPreferencesProvider>
        <SessionProtectionProvider><Workspace mobile={mobile} /></SessionProtectionProvider>
      </UiPreferencesProvider>
    </MemoryRouter>,
  );
}

async function mount(mobile = false, path = '/roz', transcript = messages) {
  let resume!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resume = resolve; });
  vi.spyOn(api.roz, 'openSession').mockResolvedValueOnce(session()).mockReturnValue(delayed);
  const pages = vi.spyOn(api.providers, 'sessionMessages').mockImplementation(async (_, options) => {
    const limit = options?.limit ?? transcript.length;
    const end = transcript.length - (options?.offset ?? 0);
    return Response.json({ messages: transcript.slice(Math.max(0, end - limit), end), total: transcript.length, hasMore: end > limit });
  });
  const { container } = renderWorkspace(path, mobile);
  if (path === '/roz/tasks') await openSource();
  await screen.findByText('Question 30');
  if (transcript.length) await waitFor(() => expect(container.querySelector('[data-message-key]')).not.toBeNull());
  if (path === '/roz' && transcript.length) expect(document.getElementById('roz-event-10')).toBeNull();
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

it('does not consume the history expansion while inactive; requests one older page and mounts the card', async () => {
  const { ready, fullLoads } = await mount();
  click('Leave');
  click('Older');
  expect(screen.getByTestId('anchor').textContent).toBe('');
  expect(fullLoads()).toBe(0);
  await ready();
  await screen.findByText('Question 10');
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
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

const followup: Followup = {
  id: 19, version: 1, title: 'Saved item', point: 'What next?', updatedAt: start, state: 'open', snoozedUntil: null,
  anchor: { kind: 'main_message', ref: '4' }, source: { available: true, href: '/roz?followupSource=19' },
};
const delivery: Followup = {
  ...followup, anchor: { kind: 'task_delivery', ref: '10' }, source: { available: true, href: '/roz#roz-event-10' },
};
const native = { session: 'main', role: 'user', unique: true, truncated: false } as const;

function seed(item: Followup, excerpt: string, binding?: FollowupSource['native']) {
  vi.mocked(api.roz.followups).mockImplementation(async () =>
    Response.json({ mode: 'manual', serverNow: start, items: [item] }));
  return vi.spyOn(api.roz, 'followupSource').mockImplementation(async () =>
    Response.json({ anchor: item.anchor, href: item.source.href, excerpt, native: binding }));
}

it('keeps Follow-ups at the end of the header as the workspace toolbar comes and goes', async () => {
  seed(followup, 'turn 30', native);
  const { ready } = await mount();
  const nav = screen.getByRole('navigation');
  const trigger = await screen.findByRole('button', { name: 'Follow-ups 1' });
  const checkHeader = (path: string) => {
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute('href')).toBe(path);
    expect(nav.nextElementSibling).toBe(trigger);
    expect(nav.closest('header')?.lastElementChild).toBe(trigger);
    const anchor = path === '/roz' ? nav.previousElementSibling : nav;
    expect(anchor?.classList.contains('ms-auto')).toBe(true);
  };
  checkHeader('/roz');
  for (const path of ['/roz/tasks', '/roz/settings', '/roz']) {
    fireEvent.click(nav.querySelector(`a[href="${path}"]`)!);
    checkHeader(path);
  }
  await ready();
  checkHeader('/roz');
});

it('leaves no trailing separator or placeholder when there are no Follow-ups', async () => {
  await mount();
  const nav = screen.getByRole('navigation');
  expect(nav.closest('header')?.lastElementChild).toBe(nav);
  fireEvent.click(nav.querySelector('a[href="/roz/tasks"]')!);
  expect(nav.closest('header')?.lastElementChild).toBe(nav);
});

it('keeps the retry action from shrinking and removes it after an empty retry', async () => {
  vi.mocked(api.roz.followups).mockRejectedValueOnce(new Error('offline'));
  await mount();
  const nav = screen.getByRole('navigation');
  const retry = await screen.findByRole('button', { name: /Follow-ups.*↻/ });
  expect(nav.nextElementSibling).toBe(retry);
  expect(retry.classList.contains('shrink-0')).toBe(true);
  fireEvent.click(retry);
  await waitFor(() => expect(nav.closest('header')?.lastElementChild).toBe(nav));
});

it('can continue a Follow-up from a cold Settings visit without losing the reference', async () => {
  seed(followup, 'turn 30', native);
  vi.spyOn(api.roz, 'openSession').mockResolvedValueOnce(session());
  vi.spyOn(api.providers, 'sessionMessages').mockResolvedValueOnce(Response.json({ messages: [], total: 0, hasMore: false }));
  renderWorkspace('/roz/settings');
  click('Show files');
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  click('Continue chat');
  await screen.findByText('Question 30');
  expect(screen.getByTestId('route').textContent).toBe('chat');
  expect(document.querySelector('[data-followup-reference]')?.textContent).toContain('Saved item');
});

function olderOffsets() {
  return vi.mocked(api.providers.sessionMessages).mock.calls.map(([, options]) => options?.offset).filter(Boolean);
}

async function previewSource(item = followup) {
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  const historyCalls = vi.mocked(api.providers.sessionMessages).mock.calls.length;
  const archiveCalls = vi.mocked(api.roz.archive).mock.calls.length;
  const panel = screen.getByRole('dialog');
  fireEvent.click(panel.querySelector('button[aria-expanded]')!);
  const link = await screen.findByRole('link', { name: 'Go to original message' });
  expect(link.getAttribute('href')).toBe(item.source.href);
  expect(api.providers.sessionMessages).toHaveBeenCalledTimes(historyCalls);
  expect(api.roz.archive).toHaveBeenCalledTimes(archiveCalls);
  return link;
}

async function openSource(item = followup) {
  fireEvent.click(await previewSource(item));
  expect(screen.queryByRole('dialog')).toBeNull();
}

const longTranscript = [
  ...Array.from({ length: 120 }, (_, i) => ({
    ...messages[0], id: 'older' + i, content: 'older ' + i, timestamp: new Date(start + (i - 120) * 1000).toISOString(),
  })),
  ...messages,
];

it('previews in place before highlighting a first-page native message without paging', async () => {
  seed(followup, 'turn 30', native);
  const { fullLoads } = await mount();
  const locate = await previewSource();
  expect(screen.getByRole('dialog').textContent).toContain('turn 30');
  expect(screen.getByRole('dialog').textContent).not.toMatch(/could not locate/i);
  expect(centers).toEqual([]);
  fireEvent.click(locate);
  await waitFor(() => expect(centers).toEqual(['user:m30']));
  expect(document.querySelector('[data-message-key="user:m30"]')?.classList.contains('search-highlight-flash')).toBe(true);
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([]);
});

it.each([[90, 3], [40, 5]])('stops immediately when native turn %i is found on page %i', async (index, page) => {
  seed(followup, 'older ' + index, native);
  const { fullLoads } = await mount(false, '/roz', longTranscript);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['user:older' + index]), { timeout: 3000 });
  expect(olderOffsets()).toEqual([20, 40, 60, 80, 100].slice(0, page));
  expect(fullLoads()).toBe(0);
});

it.each(['query', 'hash', 'unsaved hash'])('limits a %s deep link to five older pages and falls back to an excerpt', async kind => {
  const card = kind !== 'query';
  if (kind !== 'unsaved hash') seed(card ? delivery : followup, 'older 2', card ? undefined : native);
  if (card) vi.mocked(api.roz.events).mockImplementation(async after => Response.json(after ? [] : [
    { ...events[0], kind: 'delivery', body: 'older 2', time: start - 118000 }, events[1],
  ]));
  const { fullLoads } = await mount(false, card ? '/roz#roz-event-10' : '/roz?followupSource=19', longTranscript);
  const panel = await screen.findByRole('dialog', {}, { timeout: 3000 });
  expect(panel.textContent).toContain('older 2');
  expect(panel.textContent).toMatch(/could not locate/i);
  click('Show files');
  click('Show chat');
  expect(olderOffsets()).toEqual([20, 40, 60, 80, 100]);
  expect(fullLoads()).toBe(0);
  expect(centers).toEqual([]);
});

it('previews a delivery on Tasks after Files before locating its card', async () => {
  const source = seed(delivery, 'Question 10');
  vi.mocked(api.roz.events).mockImplementation(async after =>
    Response.json(after ? [] : [{ ...events[0], kind: 'delivery' }, events[1]]));
  const { ready, fullLoads } = await mount();
  click('Show files');
  click('Leave');
  await openSource(delivery);
  expect(centers).toEqual([]);
  await ready();
  await waitFor(() => expect(centers).toEqual(['roz-event-10']));
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
  expect(document.querySelector('#roz-event-10 .search-highlight-flash')).not.toBeNull();
  expect(source).toHaveBeenCalledTimes(1);
});

it('opens a visible native source directly from a cold Tasks visit without a full load', async () => {
  seed(followup, 'turn 30', native);
  const { fullLoads } = await mount(false, '/roz/tasks');
  await waitFor(() => expect(centers).toEqual(['user:m30']));
  expect(fullLoads()).toBe(0);
});

it('recovers an unavailable event with a delivery preview, not another link in the preview', async () => {
  const missing = { ...delivery, anchor: { ...delivery.anchor, ref: '11' },
    source: { available: true, href: '/roz#roz-event-11' } };
  const source = seed(missing, 'Saved delivery');
  await mount();
  await openSource(missing);
  const panel = await screen.findByRole('dialog');
  expect(panel.textContent).toContain('Saved delivery');
  expect(panel.querySelectorAll('a')).toHaveLength(1);
  expect(source).toHaveBeenCalledTimes(1);
  expect(centers).toEqual([]);
});

it('abandons an in-flight older page when another navigation takes over', async () => {
  seed(followup, 'older 2', native);
  const { fullLoads } = await mount(false, '/roz', longTranscript);
  let release!: (response: Response) => void;
  vi.mocked(api.providers.sessionMessages).mockImplementationOnce(() =>
    new Promise(resolve => { release = resolve; }));
  await openSource();
  await waitFor(() => expect(olderOffsets()).toEqual([20]));
  click('Recent');
  await act(async () => release(Response.json({
    messages: messages.slice(0, 20), total: longTranscript.length, hasMore: true,
  })));
  expect(olderOffsets()).toEqual([20]);
  expect(fullLoads()).toBe(0);
  expect(centers).toEqual(['roz-event-30']);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.getElementById('roz-event-10')).toBeNull();
});

it('discards a delayed source when a newer navigation takes over', async () => {
  const source = seed(followup, 'turn 30', native);
  let release!: (response: Response) => void;
  source.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await mount(false, '/roz?followupSource=19');
  await waitFor(() => expect(source).toHaveBeenCalledTimes(1));
  click('Recent');
  await act(async () => release(Response.json({ anchor: followup.anchor, excerpt: 'turn 30', native })));
  expect(centers).toEqual(['roz-event-30']);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('waits for visible Chat, expands native history once and centers again only for another click', async () => {
  const source = seed(followup, 'turn 4', native);
  const { ready, fullLoads } = await mount(true);
  click('Show files');
  click('Leave');
  await openSource();
  expect(source).toHaveBeenCalledTimes(1);
  await ready();
  await waitFor(() => expect(centers).toEqual(['user:m4']));
  expect(document.querySelector('[data-message-key="user:m4"]')?.classList.contains('search-highlight-flash')).toBe(true);
  click('Show files');
  expect(screen.getByTestId('route').textContent).toBe('files');
  click('Show chat');
  expect(centers).toHaveLength(1);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['user:m4', 'user:m4']));
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
});

it('direct links page the archive by id, never matching identical native text', async () => {
  seed(followup, 'turn 30', { ...native, session: 'retired' });
  vi.mocked(api.roz.archive).mockImplementation(async (_, before) => Response.json(before === 8
    ? { before: null, turns: [{ id: 4, role: 'user', time: start - 200, body: 'turn 30' }] }
    : { before: 8, turns: [{ id: 8, role: 'user', time: start - 100, body: 'newer' }] }));
  const { fullLoads } = await mount(false, '/roz?followupSource=19');
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(document.getElementById('roz-message-4')?.classList.contains('search-highlight-flash')).toBe(true);
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['roz-message-4', 'roz-message-4']));
  expect(api.roz.archive).toHaveBeenCalledTimes(2);
});

it('bounds archive pagination and shows an explained preview without jumping to a native lookalike', async () => {
  seed(followup, 'turn 30');
  vi.mocked(api.roz.archive).mockImplementation(async (_, before = 25) =>
    Response.json({ before: before - 1, turns: [] }));
  await mount();
  await openSource();
  const panel = await screen.findByRole('dialog');
  expect(panel.textContent).toContain('turn 30');
  expect(panel.querySelector('[role="status"]')?.textContent).toMatch(/excerpt/i);
  expect(api.roz.archive).toHaveBeenCalledTimes(6);
  expect(centers).toEqual([]);
});

it.each([
  ['missing', native, 'turn 300'],
  ['wrong role', { ...native, role: 'assistant' } as const, 'turn 30'],
  ['ambiguous', { ...native, unique: false }, 'turn 30'],
] as const)('shows the excerpt instead of scrolling to a %s native message', async (_, binding, text) => {
  seed(followup, text, binding);
  const { fullLoads } = await mount();
  click('Show files');
  await openSource();
  expect((await screen.findByRole('dialog')).textContent).toContain(text);
  expect(screen.getByTestId('route').textContent).toBe('chat');
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual(binding.unique ? [20] : []);
  expect(centers).toEqual([]);
});

it('does not wait for another turn when the provider transcript has been cleared', async () => {
  seed(followup, 'Cleared reply', native);
  const { fullLoads } = await mount(false, '/roz', []);
  await openSource();
  expect((await screen.findByRole('dialog')).textContent).toContain('Cleared reply');
  expect(fullLoads()).toBe(0);
  expect(centers).toEqual([]);
});

it('matches a clipped assistant excerpt only as a prefix of the correct role', async () => {
  const prefix = '文'.repeat(599);
  seed(followup, prefix + '…', { ...native, role: 'assistant', truncated: true });
  const transcript = messages.map((m, index) => index === 30 ? { ...m, content: prefix + ' user' }
    : index === 31 ? { ...m, role: 'assistant', content: prefix + ' answer' } : m);
  const { fullLoads } = await mount(false, '/roz', transcript);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['assistant:m31']));
  expect(fullLoads()).toBe(0);
});

it('keeps Continue independent of source jumps and preserves the composer draft', async () => {
  const source = seed(followup, 'turn 30', native);
  const mutate = vi.spyOn(api.roz, 'changeFollowup');
  await mount();
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'my draft' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  click('Continue chat');
  expect(document.querySelector('[data-followup-reference]')?.textContent).toContain('Saved item');
  expect(input.value).toBe('my draft');
  expect(mutate).not.toHaveBeenCalled();
  expect(source).not.toHaveBeenCalled();
  expect(centers).toEqual([]);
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
