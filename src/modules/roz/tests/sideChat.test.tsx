import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useContext } from 'react';
import { Link, MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat';
import { RozPresenceProvider } from '@/modules/roz/context/RozPresenceProvider';
import { RozHeaderChip, RozSidebarCard } from '@/modules/roz/RozSidebarCard';
import { SessionProtectionProvider } from '@/shared/context/SessionProtectionContext';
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
const linkedItem = {
  id: 5, title: 'Compare cost', version: 4, point: 'By region', state: 'open', updatedAt: Date.now(),
  anchor: { kind: 'manual', ref: '5' }, source: { available: false, href: null },
};
const linkedThread = { ...thread, followupId: 5, followupVersion: 3 };
const session = (sessionId: string) => Response.json({
  sessionId, execution: { provider: 'pi', model: 'default' }, details: { project: { projectId: 'p' } },
});
function Probe() {
  const host = useContext(ChatHostExtensionContext);
  return <>
    {host?.transcriptHeader}
    <output data-testid="draft">{host?.draftScope}|{host?.readingHistory?.key}</output>
    <output data-testid="feed">{host?.timelineEvents?.map(message => message.content).join('|')}</output>
    {host?.draftReference?.bar}
    {host?.messageAction?.({ type: 'assistant', timestamp: 3, content: host.draftScope + ' answer', id: 'answer' })}
    {host?.messageAction?.({ type: 'user', timestamp: 2, content: 'Selected message', id: 'native' })}
  </>;
}
function Workspace() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const roz = useRozSession(pathname === '/roz', subscribe);
  return <>
    <Link to="/roz">Home</Link><Link to={url}>Side</Link>
    <output data-testid="url">{search}{hash}</output>
    <Link to="/workspace">Project</Link>
    <button onClick={() => navigate(-1)}>Go back</button>
    <SessionProtectionProvider><RozPresenceProvider chatOpen={roz.ready} bindingId={roz.id}>
    <aside><RozSidebarCard /><RozSidebarCard variant="collapsed" /><RozHeaderChip /></aside>
    {pathname === '/roz' && <RozPage sessionState={{ ...roz, sessionId: roz.id, hasSession: !!roz.selection }}>
      <Probe /><textarea aria-label={roz.id} />
    </RozPage>}
    </RozPresenceProvider></SessionProtectionProvider>
  </>;
}
const mount = (path = '/roz') => render(<MemoryRouter initialEntries={[path]}><Workspace /></MemoryRouter>);
const memory = 'roz.lastConversation:v1:7';
const entries = () => within(screen.getByRole('complementary')).getAllByRole('link').filter(link => link.hasAttribute('aria-description'));
const menu = () => within(screen.getByRole('banner')).getByRole('button', { name: /Switch conversation/ });
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api.roz, 'presence').mockImplementation(async () => Response.json({
    sessionId: 'main', latestId: 0, threads: [{ threadId: id, version: 3, latestId: 0, pending: 0, running: 0 }],
  }));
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
  vi.mocked(api.roz.presence).mockImplementation(async () => Response.json({
    sessionId: 'main', latestId: 0,
    threads: [{ threadId: id, version: 3, latestId: 8, running: 2, pending: 1 }],
  }));
  mount();
  await screen.findByLabelText('main');
  const trigger = menu();
  expect(within(trigger).getByRole('img', { name: 'New message' })).toBeTruthy();
  fireEvent.click(trigger);
  const dialog = within(await screen.findByRole('dialog'));
  const side = within(await dialog.findByRole('button', { name: /Capacity/ }));
  const badge = side.getByText('New message');
  expect(badge.querySelector('[aria-hidden="true"]')).toBeTruthy();
  expect(badge.contains(side.getByText('2 active'))).toBe(false);
  expect(side.getByText('1 waiting')).toBeTruthy();
  expect(dialog.getByRole('button', { name: 'Main' })).toBeTruthy();
  expect(dialog.queryByRole('group', { name: /Current conversation/ })).toBeNull();
  expect(dialog.getByRole('button', { name: 'Archived' })).toBeTruthy();
});

it('keeps the switcher open while a newly selected thread finishes binding', async () => {
  let release!: (response: Response) => void;
  mount();
  await screen.findByLabelText('main');
  vi.mocked(api.roz.openSession).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(screen.getByText('Side'));
  await waitFor(() => expect(release).toBeDefined());
  const header = screen.getByRole('banner');
  fireEvent.click(menu());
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

it('offers actions directly for the current Side Chat and renames the selected version', async () => {
  const rename = vi.spyOn(api.roz, 'renameThread').mockResolvedValue(Response.json({ ...thread, title: 'New name', version: 4 }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  const dialog = within(screen.getByRole('dialog'));
  const actions = within(dialog.getByRole('group', { name: /Current conversation.*Capacity/ }));
  expect(actions.getAllByRole('button').map(button => button.textContent)).toEqual(['Rename', 'Save as Follow-up', 'Archive']);
  expect(dialog.queryByRole('button', { name: 'Side Chat actions' })).toBeNull();
  fireEvent.click(actions.getByRole('button', { name: 'Rename' }));
  const input = dialog.getByDisplayValue('Capacity');
  fireEvent.change(input, { target: { value: ' New name ' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(rename).toHaveBeenCalledWith(id, expect.objectContaining({ version: 3, title: 'New name' }), expect.anything()));
});

it('keeps archive browsing separate and only offers two actions when Follow-ups are off', async () => {
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'off', items: [] }));
  vi.mocked(api.roz.thread).mockImplementation(async () => Response.json(linkedThread));
  const archive = vi.spyOn(api.roz, 'archiveThread');
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  const dialog = within(screen.getByRole('dialog'));
  const actions = within(dialog.getByRole('group', { name: /Current conversation/ }));
  expect(actions.getAllByRole('button').map(button => button.textContent)).toEqual(['Rename', 'Archive']);
  expect(actions.getByRole('button', { name: 'Archive' }).matches(':disabled')).toBe(false);
  fireEvent.click(dialog.getByRole('button', { name: 'Archived' }));
  expect(dialog.queryByRole('group', { name: /Current conversation/ })).toBeNull();
  expect(api.roz.threads).toHaveBeenCalledWith('archived', 0, expect.anything());
  expect(archive).not.toHaveBeenCalled();
});

it('explains why archive is disabled before the linked Follow-up loads', async () => {
  let resolve!: (response: Response) => void;
  vi.mocked(api.roz.followups).mockImplementation(() => new Promise(done => { resolve = done; }));
  vi.mocked(api.roz.thread).mockImplementation(async () => Response.json(linkedThread));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  const archive = screen.getByRole('button', { name: 'Archive', description: /linked Follow-up/i });
  expect(archive.matches(':disabled')).toBe(true);
  await act(async () => resolve(Response.json({ mode: 'manual', items: [linkedItem] })));
  expect(archive.matches(':disabled')).toBe(false);
  expect(archive.hasAttribute('aria-describedby')).toBe(false);
});

it('keeps the saved Follow-up accessible but blocks archive after a failed refresh', async () => {
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'manual', items: [linkedItem] }));
  vi.mocked(api.roz.thread).mockImplementation(async () => Response.json(linkedThread));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  const actions = within(screen.getByRole('group', { name: /Current conversation/ }));
  expect(actions.getByRole('button', { name: 'Archive' }).matches(':disabled')).toBe(false);
  vi.mocked(api.roz.followups).mockRejectedValue(new Error('offline'));
  act(() => [...listeners].forEach(listener => listener({ kind: 'roz_followups_changed' })));
  const archive = await actions.findByRole('button', { name: 'Archive', description: /refresh the linked Follow-up/i });
  expect(archive.matches(':disabled')).toBe(true);
  fireEvent.click(actions.getByRole('button', { name: 'View Follow-up' }));
  expect(within(await screen.findByRole('dialog')).getByText(linkedItem.title)).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Discussion point' })).toBeNull();
});

it('requires a discussion point when adding a Side Chat to Follow-ups', async () => {
  const create = vi.spyOn(api.roz, 'createFollowup').mockResolvedValue(Response.json({ id: 13, version: 1, effect: 'created' }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  fireEvent.click(await screen.findByRole('button', { name: 'Save as Follow-up' }));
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
  fireEvent.click(menu());
  fireEvent.click(await within(screen.getByRole('dialog')).findByText('Capacity'));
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

it('keeps Main and Side Chat reply drafts separate and excludes user rows from Reply', async () => {
  mount();
  const reply = () => fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:messageReply') }));
  const preview = () => document.querySelector('[data-message-reply]')?.textContent;
  await screen.findByLabelText('main');
  reply();
  expect(preview()).toContain('roz:7:main answer');
  fireEvent.click(screen.getByText('Side'));
  await screen.findByLabelText('side');
  expect(preview()).toBeUndefined();
  reply();
  expect(preview()).toContain(id + ' answer');
  fireEvent.click(screen.getByText('Home'));
  await screen.findByLabelText('main');
  expect(preview()).toContain('roz:7:main answer');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:cancelMessageReply') }));
  fireEvent.click(screen.getByText('Side'));
  await screen.findByLabelText('side');
  expect(preview()).toContain(id + ' answer');
});

it('opens only the resolved Main message and provides the same overflow in Side Chat', async () => {
  const source = { kind: 'main_message', ref: '39' };
  vi.spyOn(api.roz, 'resolveFollowup').mockResolvedValue(Response.json({ exact: true, candidates: [{ anchor: source }] }));
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  vi.mocked(api.roz.thread).mockResolvedValue(Response.json({
    ...thread, source, material: { title: 'Original', excerpt: 'Selected message', href: '/roz?message=39', artifacts: [] },
  }));
  mount();
  const more = async () => fireEvent.click((await screen.findAllByRole('button', { name: i18n.t('roz:messageMore') }))[1]);
  await more();
  const open = await screen.findByRole('menuitem', { name: 'Open in Side Chat' });
  fireEvent.click(open);
  await screen.findByLabelText('side');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ source }), expect.anything());
  expect(screen.getByText('Selected message').closest('a')?.getAttribute('href')).toBe('/roz?message=39');
  expect(screen.queryByRole('menu')).toBeNull();
  await more();
  expect(await screen.findByRole('menuitem', { name: 'Follow-up' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Open in Side Chat' })).toBeTruthy();
});

it('starts blank without sending, and reflects an archive in a second tab', async () => {
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  mount();
  await screen.findByLabelText('main');
  fireEvent.click(menu());
  fireEvent.click(within(screen.getByRole('dialog')).getByText('New Side Chat'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'New Side Chat' }));
  await screen.findByLabelText('side');
  expect(create.mock.calls[0][0].source).toBeUndefined();
  vi.mocked(api.roz.thread).mockResolvedValueOnce(Response.json({ ...thread, archivedAt: 10 }));
  vi.spyOn(api.roz, 'threadHistory').mockResolvedValue(Response.json({ before: null, entries: [] }));
  act(() => [...listeners].forEach(listener => listener({ kind: 'roz_thread_changed', threadId: id, change: 'archive' })));
  expect(screen.queryByRole('textbox')).toBeNull();
  await screen.findByText('Restore');
  fireEvent.click(menu());
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.queryByRole('group', { name: /Current conversation/ })).toBeNull();
  expect(dialog.getByRole('button', { name: 'Archived' })).toBeTruthy();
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
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'manual', items: [linkedItem] }));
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
  fireEvent.click(menu());
  fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
  expect(within(screen.getByRole('dialog')).getByText(linkedItem.title)).toBeTruthy();
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Home'));
  await screen.findByLabelText('main');
  await waitFor(() => expect(document.querySelector('[data-followup-reference]')?.textContent).toContain(linkedItem.title));
});

it('shows blocking tasks without issuing a task command', async () => {
  const command = vi.spyOn(api.roz, 'taskCommand');
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'manual', items: [linkedItem] }));
  vi.mocked(api.roz.thread).mockImplementation(async () => Response.json(linkedThread));
  const archive = vi.spyOn(api.roz, 'archiveThread').mockResolvedValue(Response.json({ error: {
    message: 'Busy', details: { blockers: [{ taskId: 't', url: '/roz/tasks/t' }] },
  } }, { status: 409 }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(menu());
  fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Confirm archive'));
  expect(archive).toHaveBeenCalledWith(id, expect.objectContaining({ version: 3, followupId: 5, followupVersion: 4 }), expect.anything());
  await waitFor(() => expect(document.querySelector('[role="dialog"] a')?.getAttribute('href')).toBe('/roz/tasks/t'));
  expect(command).not.toHaveBeenCalled();
});

it('reads all archive pages in order without binding and restores only on request', async () => {
  const old = {
    ...thread, archivedAt: 123, digest: { summary: 'Final summary' },
    source: { kind: 'main_message', ref: '39' },
    material: { title: 'Original', excerpt: 'Source excerpt', href: '/roz?message=39', artifacts: [] },
  };
  vi.mocked(api.roz.thread).mockImplementationOnce(async () => Response.json(old));
  const delivery = { id: 8, task: 't', title: 'Work', kind: 'delivery', body: 'Last report', time: 8, artifacts: [] };
  vi.spyOn(api.roz, 'threadHistory').mockImplementation(async (_, before) => Response.json(before
    ? { before: null, entries: [{ ...delivery, id: 2, body: 'First report' }] }
    : { before: 6, entries: [{ id: 6, role: 'user', body: 'Please revise' }, delivery] }));
  const restore = vi.spyOn(api.roz, 'restoreThread').mockResolvedValue(Response.json(thread));
  mount(url);
  const first = await screen.findByText('First report');
  const source = screen.getByText('Source excerpt');
  expect(source.closest('a')?.getAttribute('href')).toBe('/roz?message=39');
  const scroll = first.closest('.overflow-y-auto');
  expect(scroll?.contains(source)).toBe(true);
  expect(scroll?.textContent).toMatch(/Final summary.*Source excerpt.*First report.*Please revise.*Last report/);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /reply/i })).toBeNull();
  expect(api.roz.openSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await screen.findByLabelText('side');
  expect(restore).toHaveBeenCalledWith(id, expect.objectContaining({ version: 3 }), expect.anything());
});

it.each([0, 1, 2])('returns from a project through entry %i without a switcher and remembers Main', async index => {
  mount(url);
  await screen.findByLabelText('side');
  expect(localStorage.getItem(memory)).toBe(id);
  fireEvent.click(screen.getByText('Project'));
  const links = entries();
  expect(links[index].getAttribute('href')).toBe(url);
  fireEvent.click(links[index]);
  await screen.findByLabelText('side');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.roz.threads).toHaveBeenCalledTimes(1);
  fireEvent.click(within(screen.getByRole('heading', { level: 1 })).getByRole('link'));
  await screen.findByLabelText('main');
  expect(localStorage.getItem(memory)).toBe('main');
});

it.each(['archive', '404', 'timeout', '401', '500', 'binding404'])('distinguishes restore failures: %s', async failure => {
  localStorage.setItem(memory, id);
  const missing = Response.json({ error: 'Missing' }, { status: 404 });
  if (failure === 'binding404') vi.mocked(api.roz.openSession).mockResolvedValueOnce(missing);
  else if (failure === 'timeout') vi.mocked(api.roz.thread).mockRejectedValueOnce(new TypeError('timeout'));
  else vi.mocked(api.roz.thread).mockResolvedValueOnce(failure === 'archive'
    ? Response.json({ ...thread, archivedAt: 10 }) : Response.json({ error: 'Missing' }, { status: Number(failure) }));
  mount('/workspace');
  fireEvent.click(entries()[0]);
  if (failure === 'archive' || failure === '404') {
    await screen.findByLabelText('main');
    expect(screen.getByTestId('url').textContent).toBe('');
    expect(localStorage.getItem(memory)).toBe('main');
    expect(api.roz.openSession).toHaveBeenCalledTimes(1);
  } else {
    await screen.findByRole('alert');
    expect(localStorage.getItem(memory)).toBe(id);
    expect(screen.getByTestId('url').textContent).toBe('?thread=' + id);
  }
  expect(api.roz.thread).toHaveBeenCalledTimes(1);
});

it('consumes restore before a later archive and keeps the current reader on history', async () => {
  localStorage.setItem(memory, id);
  mount('/workspace');
  fireEvent.click(entries()[0]);
  await screen.findByLabelText('side');
  vi.spyOn(api.roz, 'threadHistory').mockResolvedValue(Response.json({ before: null, entries: [] }));
  vi.mocked(api.roz.thread).mockResolvedValueOnce(Response.json({ ...thread, archivedAt: 11 }));
  act(() => [...listeners].forEach(listener => listener({ kind: 'roz_thread_changed', threadId: id, change: 'archive' })));
  await screen.findByText('Restore');
  expect(screen.getByTestId('url').textContent).toBe('?thread=' + id);
  expect(entries()[0].getAttribute('href')).toBe('/roz');
});

it('cancels creation in place, then opens one new thread without visiting Main', async () => {
  const create = vi.spyOn(api.roz, 'createThread').mockResolvedValue(Response.json(thread));
  mount('/workspace');
  const plus = screen.getByRole('button', { name: 'New Side Chat' });
  expect(plus.closest('a')).toBeNull();
  fireEvent.click(plus);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(plus);
  const form = within(screen.getByRole('dialog'));
  fireEvent.change(form.getByRole('textbox'), { target: { value: ' Capacity ' } });
  fireEvent.click(form.getByRole('button', { name: 'New Side Chat' }));
  await screen.findByLabelText('side');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Capacity' }), expect.anything());
  expect(api.roz.openSession).toHaveBeenCalledTimes(1);
});

it('never replays a consumed recovery intent through history', async () => {
  localStorage.setItem(memory, id);
  mount('/workspace');
  fireEvent.click(entries()[0]);
  await screen.findByLabelText('side');
  fireEvent.click(screen.getByText('Project'));
  vi.spyOn(api.roz, 'threadHistory').mockResolvedValue(Response.json({ before: null, entries: [] }));
  vi.mocked(api.roz.thread).mockResolvedValueOnce(Response.json({ ...thread, archivedAt: 10 }));
  fireEvent.click(screen.getByText('Go back'));
  await screen.findByText('Restore');
  expect(screen.getByTestId('url').textContent).toBe('?thread=' + id);
});

it('does not redirect or forget a newer selection on a late 404', async () => {
  let release!: (response: Response) => void;
  vi.mocked(api.roz.thread).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  localStorage.setItem(memory, id);
  mount('/workspace');
  fireEvent.click(entries()[0]);
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.click(screen.getByText('Project'));
  const second = id.replace('11111111-', '22222222-');
  localStorage.setItem(memory, second);
  fireEvent(window, new StorageEvent('storage', { key: memory, newValue: second }));
  await act(async () => release(Response.json({}, { status: 404 })));
  expect(api.roz.openSession).not.toHaveBeenCalled();
  expect(localStorage.getItem(memory)).toBe(second);
  expect(entries()[0].getAttribute('href')).toBe('/roz?thread=' + second);
});

it('records a visible binding once and ignores later focus after a storage update', async () => {
  let visibility: DocumentVisibilityState = 'hidden';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  mount(url);
  await screen.findByLabelText('side');
  expect(localStorage.getItem(memory)).toBeNull();
  visibility = 'visible';
  fireEvent(document, new Event('visibilitychange'));
  expect(localStorage.getItem(memory)).toBe(id);
  localStorage.setItem(memory, 'main');
  fireEvent(window, new StorageEvent('storage', { key: memory, newValue: 'main' }));
  expect(entries()[0].getAttribute('href')).toBe('/roz');
  expect(screen.getByTestId('url').textContent).toBe('?thread=' + id);
  fireEvent.focus(window);
  await waitFor(() => expect(api.roz.openSession).toHaveBeenCalledTimes(2));
  expect(localStorage.getItem(memory)).toBe('main');
});

it('retains a usable target when writes are forbidden even with empty presence', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  vi.mocked(api.roz.presence).mockImplementation(async () => Response.json({ threads: [], latestId: 0 }));
  mount(url);
  await screen.findByLabelText('side');
  fireEvent.click(screen.getByText('Project'));
  expect(entries()[0].getAttribute('href')).toBe(url);
  expect(localStorage.getItem(memory)).toBeNull();
});

it('keeps an explicit missing thread error in place without changing memory', async () => {
  localStorage.setItem(memory, 'main');
  vi.mocked(api.roz.thread).mockResolvedValueOnce(Response.json({}, { status: 404 }));
  mount(url);
  await screen.findByRole('alert');
  expect(screen.getByTestId('url').textContent).toBe('?thread=' + id);
  expect(localStorage.getItem(memory)).toBe('main');
  expect(api.roz.openSession).not.toHaveBeenCalled();
});
