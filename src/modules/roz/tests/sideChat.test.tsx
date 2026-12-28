import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useContext } from 'react';
import type { ContextType } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat';
import { RozPresenceContext } from '@/modules/roz/context/RozPresenceContext';
import { RozPage } from '@/modules/roz/RozPage';
import { useRozSession } from '@/modules/roz/hooks/useRozSession';
import { api } from '@/shared/api';
import type { ServerEvent } from '@/shared/types';

vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
const listeners = new Set<(event: ServerEvent) => void>();
const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
vi.mock('@/shared/context/WebSocketContext', () => ({ useOptionalWebSocket: () => ({ subscribe, isConnected: true }) }));
const id = '11111111-1111-4111-8111-111111111111';
const url = '/roz?thread=' + id;
const thread = { id, title: 'Capacity', version: 3, archivedAt: null, followupId: null, followupVersion: null };
const session = (sessionId: string) => Response.json({
  sessionId, execution: { provider: 'pi', model: 'default' }, details: { project: { projectId: 'p' } },
});
function Probe() {
  const host = useContext(ChatHostExtensionContext);
  return <>
    <output data-testid="draft">{host?.draftScope}|{host?.readingHistory?.key}</output>
    <output data-testid="feed">{host?.timelineEvents?.map(message => message.content).join('|')}</output>
    {host?.draftReference?.bar}
    {host?.messageAction?.({ type: 'user', timestamp: 2, content: 'Selected message', id: 'native' })}
  </>;
}
function Workspace({ presence }: { presence?: Partial<ContextType<typeof RozPresenceContext>> }) {
  const roz = useRozSession(true, subscribe);
  const { search, hash } = useLocation();
  return <>
    <Link to="/roz">Home</Link><Link to={url}>Side</Link>
    <output data-testid="url">{search}{hash}</output>
    <RozPresenceContext.Provider value={{ owner: '7', unread: false, mainSessionRunning: false, ...presence }}>
    <RozPage sessionState={{ ...roz, sessionId: roz.id, hasSession: !!roz.selection }}>
      <Probe /><textarea aria-label={roz.id} />
    </RozPage>
    </RozPresenceContext.Provider>
  </>;
}
const mount = (path = '/roz') => render(<MemoryRouter initialEntries={[path]}><Workspace /></MemoryRouter>);
beforeEach(() => {
  vi.stubGlobal('fetch', async () => Response.json([]));
  vi.spyOn(api.roz, 'thread').mockImplementation(async () => Response.json(thread));
  vi.spyOn(api.roz, 'threads').mockImplementation(async () => Response.json({ items: [thread], nextOffset: null }));
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => Response.json({ mode: 'manual', items: [] }));
  vi.spyOn(api.roz, 'archive').mockImplementation(async () => Response.json({ before: null, turns: [] }));
  vi.spyOn(api.roz, 'events').mockImplementation(async () => Response.json([]));
  vi.spyOn(api.roz, 'openSession').mockImplementation(async options => session(options?.threadId ? 'side' : 'main'));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('labels unread messages separately from task counts on the matching Side Chat', async () => {
  render(<MemoryRouter initialEntries={['/roz']}><Workspace presence={{
    unread: true, unreadIds: new Set([id]),
    threads: [{ threadId: id, version: 3, latestId: 8, running: 2, pending: 1 }],
  }} /></MemoryRouter>);
  await screen.findByLabelText('main');
  const trigger = screen.getByRole('button', { name: 'Main' });
  expect(within(trigger).getByRole('img', { name: 'New message' })).toBeTruthy();
  fireEvent.click(trigger);
  const menu = within(await screen.findByRole('dialog'));
  const side = within(await menu.findByRole('button', { name: /Capacity/ }));
  const badge = side.getByText('New message');
  expect(badge.querySelector('[aria-hidden="true"]')).toBeTruthy();
  expect(badge.contains(side.getByText('2 active'))).toBe(false);
  expect(side.getByText('1 waiting')).toBeTruthy();
  expect(menu.getByRole('button', { name: 'Main' })).toBeTruthy();
});

it('keeps the switcher open while a newly selected thread finishes binding', async () => {
  let release!: (response: Response) => void;
  mount();
  await screen.findByLabelText('main');
  vi.mocked(api.roz.openSession).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(screen.getByText('Side'));
  await waitFor(() => expect(release).toBeDefined());
  const header = screen.getByRole('banner');
  fireEvent.click(screen.getByRole('button', { name: 'Capacity' }));
  const switcher = await screen.findByRole('dialog');
  const reads = vi.mocked(api.roz.followups).mock.calls.length;
  await act(async () => release(session('side')));
  await screen.findByLabelText('side');
  expect(header.isConnected).toBe(true);
  expect(switcher.isConnected).toBe(true);
  expect(api.roz.followups).toHaveBeenCalledTimes(reads);
});

it('remounts the panel once per real rotation, not for a transient missing session', async () => {
  mount(url);
  await screen.findByLabelText('side');
  for (const next of ['side', 'rotated', 'rotated-again']) {
    let release!: (response: Response) => void;
    const header = screen.getByRole('banner');
    const reads = vi.mocked(api.roz.followups).mock.calls.length;
    vi.mocked(api.roz.openSession).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    act(() => [...listeners].forEach(listener => listener({ kind: 'roz_session_bound', threadId: id, sessionId: next })));
    await waitFor(() => expect(release).toBeDefined());
    expect(header.isConnected).toBe(true);
    await act(async () => release(session(next)));
    await screen.findByLabelText(next);
    expect(header.isConnected).toBe(next === 'side');
    expect(api.roz.followups).toHaveBeenCalledTimes(reads + (next === 'side' ? 0 : 1));
  }
});

it('requires a discussion point when adding a Side Chat to Follow-ups', async () => {
  const create = vi.spyOn(api.roz, 'createFollowup').mockResolvedValue(Response.json({ id: 13, version: 1, effect: 'created' }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(screen.getByRole('button', { name: 'Side Chat actions' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-up' }));
  const point = await screen.findByRole('textbox', { name: 'Discussion point' });
  const submit = screen.getByRole('button', { name: 'Follow-up' });
  expect(point.hasAttribute('required')).toBe(true);
  expect(submit.matches(':disabled')).toBe(true);
  fireEvent.change(point, { target: { value: '   ' } });
  fireEvent.submit(point.closest('form')!);
  expect(create).not.toHaveBeenCalled();
  fireEvent.change(point, { target: { value: ' Compare regions ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
    anchor: { kind: 'side_chat', ref: id }, title: thread.title, point: 'Compare regions',
  })));
});

it('removes the old composer immediately and rejects an aborted late binding', async () => {
  let release!: (response: Response) => void;
  mount();
  await screen.findByLabelText('main');
  const main = screen.getByTestId('draft').textContent;
  vi.mocked(api.roz.openSession).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Main' }));
  fireEvent.click(await screen.findByText('Capacity'));
  expect(screen.queryByRole('textbox')).toBeNull();
  await waitFor(() => expect(release).toBeDefined());
  const request = vi.mocked(api.roz.openSession).mock.calls.at(-1)![0]!;
  expect(request.threadId).toBe(id);
  fireEvent.click(screen.getByText('Home'));
  await screen.findByLabelText('main');
  expect(request.signal?.aborted).toBe(true);
  await act(async () => release(session('late')));
  expect(screen.getByTestId('draft').textContent).toBe(main);
  fireEvent.click(screen.getByText('Side'));
  await screen.findByLabelText('side');
  expect(screen.getByTestId('draft').textContent?.split('|').every(value => value.includes(id))).toBe(true);
  expect(api.roz.events).toHaveBeenLastCalledWith(0, expect.objectContaining({ threadId: id }));
});

it('discards an outstanding page after returning to Main even if the transport ignores abort', async () => {
  let release!: (response: Response) => void;
  vi.mocked(api.roz.events).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  mount(url);
  await waitFor(() => expect(release).toBeDefined());
  const request = vi.mocked(api.roz.events).mock.calls[0][1]!;
  fireEvent.click(screen.getByText('Home'));
  await screen.findByLabelText('main');
  expect(request.signal?.aborted).toBe(true);
  await act(async () => release(Response.json([{ id: 1, body: 'Side only' }])));
  expect(screen.getByTestId('feed').textContent).toBe('');
});

it('never falls back to Main for invalid routes or unresolved legacy anchors', async () => {
  const view = mount('/roz?thread=');
  await screen.findByRole('alert');
  expect(api.roz.openSession).not.toHaveBeenCalled();
  view.unmount();
  vi.spyOn(api.roz, 'eventLocation').mockResolvedValue(Response.json({ eventId: 42, threadId: id, url }));
  mount('/roz#roz-event-42');
  await screen.findByLabelText('side');
  expect(screen.getByTestId('url').textContent).toBe('?thread=' + id + '#roz-event-42');
  expect(api.roz.openSession).toHaveBeenCalledTimes(1);
});

it('opens only the resolved Main message and excludes Main actions from Side Chat', async () => {
  const source = { kind: 'main_message', ref: '39' };
  vi.spyOn(api.roz, 'resolveFollowup').mockResolvedValue(Response.json({ exact: true, candidates: [{ anchor: source }] }));
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  vi.mocked(api.roz.thread).mockResolvedValue(Response.json({
    ...thread, source, material: { title: 'Original', excerpt: 'Selected message', href: '/roz?message=39', artifacts: [] },
  }));
  mount();
  const open = await screen.findByRole('button', { name: 'Open in Side Chat' });
  expect(open.title).toBe('Open in Side Chat');
  expect(open.getAttribute('aria-label')).toBe('Open in Side Chat');
  fireEvent.click(open);
  await screen.findByLabelText('side');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ source }), expect.anything());
  expect(screen.getByText('Selected message').closest('a')?.getAttribute('href')).toBe('/roz?message=39');
  expect(screen.queryByRole('button', { name: 'Open in Side Chat' })).toBeNull();
});

it('starts blank without sending, and reflects an archive in a second tab', async () => {
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  mount();
  await screen.findByLabelText('main');
  fireEvent.click(screen.getByRole('button', { name: 'Main' }));
  fireEvent.click(await screen.findByText('New Side Chat'));
  fireEvent.click(screen.getByRole('button', { name: 'New Side Chat' }));
  await screen.findByLabelText('side');
  expect(create.mock.calls[0][0].source).toBeUndefined();
  vi.mocked(api.roz.thread).mockResolvedValueOnce(Response.json({ ...thread, archivedAt: 10 }));
  vi.spyOn(api.roz, 'threadHistory').mockResolvedValue(Response.json({ before: null, entries: [] }));
  act(() => [...listeners].forEach(listener => listener({ kind: 'roz_thread_changed', threadId: id, change: 'archive' })));
  expect(screen.queryByRole('textbox')).toBeNull();
  await screen.findByText('Restore');
});

it('drains and deduplicates a full event page without changing read or model state', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, kind: 'delivery', time: i, body: 'row' + i }));
  vi.mocked(api.roz.events).mockResolvedValueOnce(Response.json(rows))
    .mockResolvedValueOnce(Response.json([rows[99], { ...rows[0], id: 101, body: 'last' }]));
  mount(url);
  await waitFor(() => expect(screen.getByTestId('feed').textContent).toBe([...rows.map(row => row.body), 'last'].join('|')));
  expect(api.roz.events).toHaveBeenLastCalledWith(100, expect.objectContaining({ threadId: id }));
  expect(localStorage.getItem('roz.lastRead:7:' + id)).toBeNull();
  expect(api.roz.openSession).toHaveBeenCalledOnce();
});

it('preserves a Main reference while opening the linked Side Chat and confirms the exact Follow-up', async () => {
  const item = {
    id: 5, title: 'Compare cost', version: 4, point: 'By region', state: 'open', updatedAt: Date.now(),
    anchor: { kind: 'manual', ref: '5' }, source: { available: false, href: null },
  };
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'manual', items: [item] }));
  vi.mocked(api.roz.thread).mockImplementation(async () => Response.json({ ...thread, followupId: 5, followupVersion: 4 }));
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  const archive = vi.spyOn(api.roz, 'archiveThread');
  mount();
  await screen.findByLabelText('main');
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  fireEvent.click(screen.getByText('Continue chat'));
  expect(document.querySelector('[data-followup-reference]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Follow-ups 1' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByText('Open in Side Chat'));
  await screen.findByLabelText('side');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    source: { kind: 'followup', ref: '5' }, followupVersion: 4,
  }), expect.anything());
  expect(document.querySelector('[data-followup-reference]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Side Chat actions' }));
  fireEvent.click(screen.getByText('Archive'));
  expect(within(screen.getByRole('dialog')).getByText(item.title)).toBeTruthy();
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Home'));
  await screen.findByLabelText('main');
  await waitFor(() => expect(document.querySelector('[data-followup-reference]')?.textContent).toContain(item.title));
});

it('shows blocking tasks without issuing a task command', async () => {
  const command = vi.spyOn(api.roz, 'taskCommand');
  vi.spyOn(api.roz, 'archiveThread').mockResolvedValue(Response.json({ error: {
    message: 'Busy', details: { blockers: [{ taskId: 't', url: '/roz/tasks/t' }] },
  } }, { status: 409 }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(screen.getByRole('button', { name: 'Side Chat actions' }));
  fireEvent.click(screen.getByText('Archive'));
  fireEvent.click(screen.getByText('Confirm archive'));
  await waitFor(() => expect(document.querySelector('[role="dialog"] a')?.getAttribute('href')).toBe('/roz/tasks/t'));
  expect(command).not.toHaveBeenCalled();
});

it('reads all archive pages in order without binding and restores only on request', async () => {
  const old = { ...thread, archivedAt: 123, digest: { summary: 'Final summary' } };
  vi.mocked(api.roz.thread).mockImplementationOnce(async () => Response.json(old));
  const delivery = { id: 8, task: 't', title: 'Work', kind: 'delivery', body: 'Last report', time: 8, artifacts: [] };
  vi.spyOn(api.roz, 'threadHistory').mockImplementation(async (_, before) => Response.json(before
    ? { before: null, entries: [{ ...delivery, id: 2, body: 'First report' }] }
    : { before: 6, entries: [{ id: 6, role: 'user', body: 'Please revise' }, delivery] }));
  const restore = vi.spyOn(api.roz, 'restoreThread').mockResolvedValue(Response.json(thread));
  mount(url);
  await screen.findByText('First report');
  expect(document.body.textContent).toMatch(/Final summary.*First report.*Please revise.*Last report/);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /reply/i })).toBeNull();
  expect(api.roz.openSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await screen.findByLabelText('side');
  expect(restore).toHaveBeenCalledWith(id, expect.objectContaining({ version: 3 }), expect.anything());
});
