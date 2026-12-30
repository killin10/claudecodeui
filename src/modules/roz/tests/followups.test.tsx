import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { api } from '@/shared/api';
import type { ChatMessage, ServerEvent } from '@/shared/types';
import { FollowupsPanel, FollowupsProvider, MessageFollowup } from '@/modules/roz/FollowupsPanel';
import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import { useFollowupDraft } from '@/modules/roz/hooks/useFollowupDraft';
import { useFollowups, followupText, extractFollowup } from '@/modules/roz/hooks/useFollowups';
import { rozLocales } from '@shared/i18n/roz';
import type { Followup, RozTaskEvent } from '@shared/roz';

const listeners = vi.hoisted(() => new Set<(e: ServerEvent) => void>());
vi.mock('@/shared/context/WebSocketContext', () => {
  const socket = {
    isConnected: true,
    subscribe: (listener: (e: ServerEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { useOptionalWebSocket: () => socket };
});
afterEach(() => {
  vi.restoreAllMocks();
  listeners.clear();
});

const item: Followup = {
  id: 3,
  version: 1,
  anchor: { kind: 'task_delivery', ref: '7' },
  title: 'B](/roz#roz-event-8)',
  point: 'Which [one](/roz/tasks/t)?',
  state: 'open',
  updatedAt: 1,
  snoozedUntil: null,
  source: { available: true, href: '/roz#roz-event-7' },
};

const response = (items: Followup[]) => Response.json({ serverNow: Date.now(), mode: 'manual', items });
const emit = (event: ServerEvent) =>
  act(() => {
    for (const cb of [...listeners]) cb(event);
  });
test('all Roz locales use the same Follow-ups action and membership labels', () => {
  expect(Object.keys(rozLocales)).toHaveLength(15);
  for (const [locale, labels] of Object.entries(rozLocales)) {
    expect(labels.threadSide).toBe('Side Chat');
    expect(labels.threadFollowups).toBe('Follow-ups');
    expect(labels.followupSave, locale).toBe('Follow-up');
    expect(labels.followupSaved, locale).toBe('In Follow-ups');
    expect(labels.threadMain).toBe('Main');
    expect(labels.threadNew).toBe('New Side Chat');
    expect(labels.threadOpen).toBe('Open in Side Chat');
    expect(labels.threadArchived).toBe('Archived');
    expect(Object.keys(labels).sort()).toEqual(Object.keys(rozLocales.en).sort());
    for (const label of [labels.messageReply, labels.messageMore, labels.cancelMessageReply, labels.replyQueueConflict])
      expect(label, locale).toMatch(/\S/);
    expect(labels.followupLocate, locale).toMatch(/\S/);
    expect(labels.followupLocating, locale).toContain('{{page}}');
    expect(labels.followupInterrupted, locale).toMatch(/\S/);
  }
});

test('a late preview cannot replace another selection or reopen a dismissed panel', async () => {
  const other: Followup = { ...item, id: 4, anchor: { kind: 'main_message', ref: '11' },
    title: 'Another source', source: { available: true, href: '/roz?followupSource=4' } };
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([item, other]));
  let release!: (response: Response) => void;
  vi.spyOn(api.roz, 'followupSource')
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(Response.json({ anchor: other.anchor, excerpt: 'Second excerpt' }));
  render(<MemoryRouter><FollowupsProvider session="one"><FollowupsPanel /></FollowupsProvider></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 2' }));
  fireEvent.click(screen.getByText(item.title));
  fireEvent.click(screen.getByText(other.title));
  await screen.findByText('Second excerpt');
  await act(async () => release(Response.json({ anchor: item.anchor, excerpt: 'First excerpt' })));
  expect(screen.queryByText('First excerpt')).toBeNull();
  expect(screen.getByRole('link').getAttribute('href')).toBe(other.source.href);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

const delivery: RozTaskEvent = {
  id: 7, task: 't', title: 'Plan', run: 'r', kind: 'delivery', body: 'Which plan?', time: 1, artifacts: [], sessionId: 'exec',
};

function eventMessage(data: unknown): ChatMessage {
  return { type: 'assistant', content: 'Wrapper', timestamp: 1, hostEvent: { id: '99', anchorId: 'event', data } };
}

const more = () => screen.getAllByRole('button', { name: i18n.t('roz:messageMore') });
async function openMenu(index: number) {
  const buttons = await screen.findAllByRole('button', { name: i18n.t('roz:messageMore') });
  fireEvent.click(buttons[index]);
  return within(await screen.findByRole('menu'));
}

test.each([false, true])('delivery keeps only task controls in the card (attachments: %s)', async (attached) => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  const observation = createTaskObservation(new Map(), null, vi.fn());
  const workspace = { observation, toolbar: null, unread: false, selected: null, panelKey: '', explicitOpen: false, close: vi.fn() };
  const event = attached ? { ...delivery, artifacts: [{ id: 'a', title: 'Report' }] } : delivery;
  const view = render(
    <MemoryRouter>
      <RozWorkspaceContext.Provider value={workspace}>
        <FollowupsProvider session="one">
          <RozTaskEventCard event={event} onReply={vi.fn()} />
          <MessageFollowup message={eventMessage(event)} />
        </FollowupsProvider>
      </RozWorkspaceContext.Provider>
    </MemoryRouter>,
  );
  expect(view.queryByRole('menu')).toBeNull();
  const menu = await openMenu(0);
  const bookmark = await menu.findByRole('menuitem', { name: 'Follow-up' });
  const reply = view.getByRole('button', { name: i18n.t('roz:reply') });
  expect(Array.from(reply.parentElement!.children, el => el.textContent)).toEqual([
    i18n.t('roz:reply'), i18n.t('roz:inspectOnRight'), i18n.t('roz:fullPage'),
  ]);
  expect(reply.parentElement!.parentElement!.contains(bookmark)).toBe(false);
  expect(menu.getByRole('menuitem', { name: 'Open in Side Chat' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(view.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(more()[0]);
  await openMenu(0);
  fireEvent.mouseDown(document.body);
  expect(view.queryByRole('menu')).toBeNull();
  view.unmount();
});

test('delivery uses its own id, body and title even when a main message shares the same ref', async () => {
  const rows: Followup[] = [];
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response(rows));
  const create = vi.spyOn(api.roz, 'createFollowup').mockImplementation(async () => {
    rows.push(rows.length ? { ...item, id: 4, anchor: { kind: 'main_message', ref: '7' } } : item);
    return Response.json({ id: rows.at(-1)!.id, version: 1, effect: 'created' });
  });
  const view = render(
    <FollowupsProvider session="one">
      <MessageFollowup message={eventMessage(delivery)} />
      <MessageFollowup message={{ type: 'user', content: 'Next?', timestamp: 2, hostEvent: { id: '7', anchorId: 'm', data: null } }} />
      <MessageFollowup message={{ type: 'assistant', content: 'Reply', timestamp: 3 }} />
    </FollowupsProvider>,
  );
  const menu = await openMenu(0);
  expect(more()).toHaveLength(3);
  expect(view.container.querySelector('.lucide-bookmark')).toBeNull();
  fireEvent.click(await menu.findByRole('menuitem', { name: 'Follow-up' }));
  expect(view.queryByRole('menu')).toBeNull();
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    anchor: { kind: 'task_delivery', ref: '7' }, title: 'Plan', point: 'Which plan?', refine: true,
  }));
  const bookmark = await screen.findByRole('button', { name: 'In Follow-ups' });
  expect(bookmark.nextElementSibling).toBe(more()[0].parentElement);
  expect(bookmark.querySelector('svg.fill-current')).toBeTruthy();
  expect(bookmark.classList.contains('text-teal-700')).toBe(true);
  expect(bookmark.classList.contains('dark:text-teal-300')).toBe(true);
  fireEvent.click((await openMenu(1)).getByRole('menuitem', { name: 'Follow-up' }));
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({
    anchor: { kind: 'main_message', ref: '7' }, point: 'Next?',
  }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'In Follow-ups' })).toHaveLength(2));
  expect((await openMenu(2)).getByRole('menuitem', { name: 'Follow-up' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(bookmark);
  expect(create).toHaveBeenCalledTimes(2);
  view.unmount();
});

test('non-deliveries, deleted and invalid events never fall back to main messages', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  const excluded = [
    ...['progress', 'question', 'system', 'issue'].map(kind => ({ ...delivery, kind })),
    { ...delivery, deleted: 1 }, { ...delivery, id: undefined }, { ...delivery, body: '' },
  ];
  const view = render(
    <FollowupsProvider session="one">
      <section>{excluded.map((data, index) => <MessageFollowup key={index} message={eventMessage(data)} />)}</section>
      <MessageFollowup message={{ type: 'assistant', content: 'Ready', timestamp: 1 }} />
    </FollowupsProvider>,
  );
  await view.findByRole('button', { name: i18n.t('roz:messageMore') });
  expect(view.container.querySelector('section button')).toBeNull();
  view.unmount();
});

test('capture technical text but request edits for credentials before sentence splitting', () => {
  const title = '从 /workspace 进入会话';
  for (const point of ['在 /roz 里直接处理吗？', 'Use /btw?', 'Basic auth /api/health Bearer 鉴权', 'C:\\keys',
    'https://work.test/t/123?view=all&tab=1', 'a'.repeat(40), 'b'.repeat(64)]) {
    expect(extractFollowup(title + '。' + point)).toEqual({ title: title + '。', point, review: false });
  }
  expect(extractFollowup('排查 /api/health。密码 password=hidden。是否重试？'))
    .toEqual({ title: '排查 /api/health。', point: '是否重试？', review: false });
  for (const secret of ['Bearer hidden', 'Basic dTpw', 'https://work.test/t?token=hidden', 'Cookie: sid=hidden',
    '-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----']) {
    const draft = extractFollowup('Check ' + secret);
    expect(draft.review).toBe(true);
    expect(JSON.stringify(draft)).not.toContain('hidden');
  }
});

async function openCard(row: Followup) {
  const load = vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([row]));
  const view = render(
    <MemoryRouter>
      <FollowupsProvider session="one"><FollowupsPanel /></FollowupsProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  return { view, load };
}

test('a refinement push updates the card, and editing can be cancelled or saved without another draft', async () => {
  const { view, load } = await openCard({ ...item, refining: true });
  const edit = () => fireEvent.click(screen.getByRole('button', { name: i18n.t('common:buttons.edit') }));
  const save = () => screen.getByRole('button', { name: i18n.t('common:buttons.save') }) as HTMLButtonElement;
  const ready = { ...item, title: 'Refined topic', point: 'Refined question', version: 2 };
  const edited = { ...ready, title: 'My topic', point: 'My question', version: 3 };
  const patch = vi.spyOn(api.roz, 'changeFollowup').mockImplementation(async () => {
    load.mockImplementation(async () => response([edited]));
    return Response.json({ id: item.id, version: 3, effect: 'changed' });
  });
  expect(screen.getByText(i18n.t('roz:followupRefining'))).toBeTruthy();
  load.mockImplementation(async () => response([ready]));
  emit({ kind: 'roz_followups_changed' });
  await screen.findByText(ready.title);
  expect(screen.queryByText(i18n.t('roz:followupRefining'))).toBeNull();
  edit();
  expect(save().disabled).toBe(true);
  fireEvent.change(screen.getByDisplayValue(ready.title), { target: { value: 'Discard' } });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common:buttons.cancel') }));
  expect(patch).not.toHaveBeenCalled();
  edit();
  fireEvent.change(screen.getByDisplayValue(ready.title), { target: { value: edited.title } });
  fireEvent.change(screen.getByDisplayValue(ready.point), { target: { value: edited.point } });
  fireEvent.click(save());
  expect(patch).toHaveBeenCalledWith(item.id, expect.objectContaining({
    action: 'edit', title: edited.title, point: edited.point, version: 2, requestId: expect.any(String),
  }));
  await screen.findByText(edited.title);
  expect(screen.getByText(edited.point)).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  view.unmount();
});

test('long safe points still use one click, while reviewed text never opts into rewriting', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  const create = vi.spyOn(api.roz, 'createFollowup').mockImplementation(async () =>
    Response.json({ id: 9, version: 1, effect: 'created' }));
  const view = renderHook(() => useFollowups('one'));
  await waitFor(() => expect(view.result.current.active).toBe(true));
  await act(async () => view.result.current.capture(item.anchor, '文'.repeat(220)));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ refine: true, point: '文'.repeat(160) }));
  await act(async () => view.result.current.save({ anchor: item.anchor, title: 'Reviewed', point: 'Reviewed point' }));
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ refine: false }));
  view.unmount();
});

test('a 409 reloads the latest card but keeps unsaved edits for comparison', async () => {
  const { view, load } = await openCard(item);
  const patch = vi.spyOn(api.roz, 'changeFollowup').mockImplementation(async () => {
    load.mockImplementation(async () => response([{ ...item, version: 2, title: 'Other tab' }]));
    return Response.json({ error: { code: 'stale_version' } }, { status: 409 });
  });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common:buttons.edit') }));
  fireEvent.change(screen.getByDisplayValue(item.title), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common:buttons.save') }));
  await screen.findByText('Other tab');
  expect(screen.getByDisplayValue('My draft')).toBeTruthy();
  expect(screen.getByText(i18n.t('roz:followupConflict'))).toBeTruthy();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common:buttons.save') }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledTimes(1);
  view.unmount();
});

test('switching anchors while confirming an excerpt resets both editor fields', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  function Fixture({ refId }: { refId: string }) {
    const state = useFollowups('main');
    return (
      <FollowupsContext.Provider
        value={{
          ...state,
          panel: true,
          editor: {
            anchor: { kind: 'main_message', ref: refId },
            title: 'Title ' + refId,
            point: 'Point ' + refId,
          },
        }}
      >
        <FollowupsPanel />
      </FollowupsContext.Provider>
    );
  }
  const tree = render(
    <MemoryRouter>
      <Fixture refId="1" />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByDisplayValue('Title 1'), { target: { value: 'Edited' } });
  tree.rerender(
    <MemoryRouter>
      <Fixture refId="2" />
    </MemoryRouter>,
  );
  expect(screen.getAllByRole('textbox').map((node) => (node as HTMLInputElement).value)).toEqual([
    'Title 2',
    'Point 2',
  ]);
  tree.unmount();
});

test('keeps distinct Side Chat placeholders locked and stable as earlier requests finish', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  const replies: ((r: Response) => void)[] = [];
  vi.spyOn(api.roz, 'createFollowup').mockImplementation(() => new Promise(resolve => replies.push(resolve)));
  const view = renderHook(() => useFollowups('side'));
  await waitFor(() => expect(view.result.current.active).toBe(true));
  for (const prefix of ['11111111', '22222222']) {
    const ref = prefix + '-1111-4111-8111-111111111111';
    act(() => view.result.current.save({ anchor: { kind: 'side_chat', ref }, title: prefix, point: 'Discuss' }));
  }
  const rows = view.result.current.items;
  expect(new Set(rows.map(row => row.id)).size).toBe(2);
  for (const row of rows) {
    expect(Number.isSafeInteger(row.id) && row.id < 0).toBe(true);
    expect(view.result.current.busy(row)).toBe(true);
  }
  await act(async () => replies[0](Response.json({ id: 51, version: 1, effect: 'created' })));
  expect(view.result.current.items.map(row => row.id)).toEqual([rows[0].id]);
  await act(async () => replies[1](Response.json({ id: 52, version: 1, effect: 'created' })));
  view.unmount();
});

test('a later invalidation wins over the in-flight initial read and a stale draft blocks send', async () => {
  let release!: (r: Response) => void;
  const first = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const load = vi
    .spyOn(api.roz, 'followups')
    .mockReturnValueOnce(first)
    .mockImplementation(async () => response([item]));
  const view = renderHook(() => useFollowups('main'));
  emit({ kind: 'roz_followups_changed' });
  await act(async () => release(response([])));
  await waitFor(() => expect(view.result.current.items).toHaveLength(1));
  act(() => view.result.current.resume(item));
  load.mockImplementation(async () => response([{ ...item, version: 2 }]));
  await act(async () => expect(await view.result.current.compose('keep')).toBeNull());
  expect(view.result.current.draft?.version).toBe(1);
  expect(view.result.current.note?.label).toBeTruthy();
  view.unmount();
});
test('send receipt must match this session and request, not another tab', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([item]));
  const view = renderHook(() => useFollowups('main'));
  await waitFor(() => expect(view.result.current.active).toBe(true));
  let receipt: unknown;
  const pending = view.result.current.dispatch((options) => {
    receipt = options.followupReceipt;
  });
  expect(receipt).toBeTruthy();
  const event = { kind: 'roz_followup_accepted', receipt };
  emit({ ...event, sessionId: 'foreign' });
  emit({ ...event, sessionId: 'main', receipt: 'wrong' });
  expect(listeners.size).toBe(2);
  emit({ ...event, sessionId: 'main' });
  expect(await pending).toBe(true);
  expect(listeners.size).toBe(1);
  view.unmount();
});
test('MCP items appear on invalidation, only live linked sources navigate, clearing resets the count', async () => {
  let rows: Followup[] = [];
  const load = vi.spyOn(api.roz, 'followups').mockImplementation(async () => response(rows));
  const tree = render(<MemoryRouter><FollowupsProvider session="main"><FollowupsPanel /></FollowupsProvider></MemoryRouter>);
  await act(async () => { await load.mock.results[0].value; });
  expect(screen.getByRole('button', { name: 'Follow-ups 0' })).toBeTruthy();
  const manual: Followup = { ...item, title: 'Manual', point: '', anchor: { kind: 'manual', ref: 'm' },
    source: { available: false, href: null } };
  rows = [
    manual,
    { ...item, id: 4, title: 'Task', anchor: { kind: 'task', ref: 't' }, source: { available: true, href: '/roz/tasks/t' } },
    { ...item, id: 5, title: 'Session', anchor: { kind: 'session', ref: 's' }, source: { available: true, href: '/session/s' } },
  ];
  emit({ kind: 'roz_followups_changed', effect: 'created', auto: false });
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 3' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(i18n.t('roz:deletedTask'))).toBeNull();
  expect(screen.getAllByRole('link').map(el => el.getAttribute('href'))).toEqual(['/roz/tasks/t', '/session/s']);
  expect(followupText(manual, 'draft')).toBe('Manual\ndraft');
  expect(followupText(rows[1], 'draft')).toContain('[Task](/roz/tasks/t)');
  expect(followupText(rows[2], 'draft')).toContain('[Session](/session/s)');
  rows[1] = { ...rows[1], source: { available: false, href: null, excerpt: 'Old task' } };
  emit({ kind: 'roz_task_deleted' });
  await screen.findByText(/Old task/);
  expect(screen.getAllByRole('link')).toHaveLength(1);
  rows = [];
  emit({ kind: 'roz_followups_changed' });
  await screen.findByRole('button', { name: 'Follow-ups 0' });
  tree.unmount();
});

test('header hides when empty; auto capture supports undo; continue only mounts the reference', async () => {
  let rows: Followup[] = [];
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response(rows));
  const mutate = vi.spyOn(api.roz, 'changeFollowup').mockImplementation(async () => {
    rows = [];
    return Response.json({ id: 3, version: 2, effect: 'changed' });
  });
  function Composer() {
    return <>{useFollowupDraft()?.bar}</>;
  }
  const tree = render(
    <MemoryRouter>
      <FollowupsProvider session="one">
        <FollowupsPanel />
        <Composer />
      </FollowupsProvider>
    </MemoryRouter>,
  );
  expect(screen.queryByRole('button', { name: /Follow-ups/ })).toBeNull();
  rows = [item];
  emit({ kind: 'roz_followups_changed', id: 3, version: 1, effect: 'created', auto: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  const panel = screen.getByRole('dialog');
  fireEvent.click(within(panel).getByText('Continue chat'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(tree.container.querySelector('[data-followup-reference]')?.textContent).toContain(item.title);
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Undo'));
  await waitFor(() => expect(mutate).toHaveBeenCalledWith(3, expect.objectContaining({ version: 1, action: 'close' })));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Follow-ups 1' })).toBeNull());
  tree.unmount();
});

test('only the trusted anchor may generate a task reference; broken sources are plain excerpts', () => {
  const result = followupText(item, 'my draft');
  expect(result).toContain('](/roz#roz-event-7)');
  expect(result.match(/\]\(\//g)).toHaveLength(1);
  expect(result.endsWith('\nmy draft')).toBe(true);
  expect(followupText({ ...item, source: { available: false, href: null } }, 'draft')).not.toContain('](/');
});
test('capture the last complete question without inventing a new decision', () => {
  expect(extractFollowup('Two directions. Keep both? More later.').point).toBe('Keep both?');
  expect(extractFollowup('两种选项。选哪个？还没定。').point).toBe('选哪个？');
});
