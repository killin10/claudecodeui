import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { api } from '@/shared/api';
import type { ServerEvent } from '@/shared/types';
import { DeliveryFollowup, FollowupsPanel, FollowupsProvider, MessageFollowup } from '@/modules/roz/FollowupsPanel';
import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import { useFollowupDraft } from '@/modules/roz/hooks/useFollowupDraft';
import { useFollowups, followupText, extractFollowup } from '@/modules/roz/hooks/useFollowups';
import { rozLocales } from '@shared/i18n/roz';
import type { Followup } from '@shared/roz';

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
  for (const [locale, labels] of Object.entries(rozLocales)) {
    expect(labels.followupSave, locale).toBe('Follow-up');
    expect(labels.followupSaved, locale).toBe('In Follow-ups');
  }
});

test('delivery keeps task controls together and aligns only the trailing bookmark on wider screens', async () => {
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response([]));
  const observation = createTaskObservation(new Map(), null, vi.fn());
  const workspace = { observation, toolbar: null, unread: false, selected: null, panelKey: '', explicitOpen: false, close: vi.fn() };
  const card = (body: string) => (
    <MemoryRouter>
      <RozWorkspaceContext.Provider value={workspace}>
        <FollowupsProvider session="one">
          <RozTaskEventCard
            event={{ id: 7, task: 't', title: 'Plan', run: 'r', kind: 'delivery', body, time: 1, artifacts: [], sessionId: 'exec' }}
            onReply={vi.fn()}
          />
        </FollowupsProvider>
      </RozWorkspaceContext.Provider>
    </MemoryRouter>
  );
  const view = render(card('Which plan?'));
  const bookmark = await view.findByRole('button', { name: 'Follow-up' });
  const reply = view.getByRole('button', { name: i18n.t('roz:reply') });
  const actions = () => Array.from(reply.parentElement!.children, el => el.textContent);
  const controls = [i18n.t('roz:reply'), i18n.t('roz:observe'), i18n.t('roz:fullPage')];
  expect(actions()).toEqual([...controls, 'Follow-up']);
  expect(reply.parentElement!.classList.contains('flex-wrap')).toBe(true);
  expect(bookmark.classList.contains('sm:ms-auto')).toBe(true);
  expect(bookmark.classList.contains('ms-auto')).toBe(false);
  view.rerender(card(''));
  expect(actions()).toEqual(controls);
  view.unmount();
});

test('delivery and message actions show membership only for their own anchor', async () => {
  const rows: Followup[] = [];
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => response(rows));
  const view = render(
    <FollowupsProvider session="one">
      <DeliveryFollowup
        event={{ id: 7, task: 't', title: 'Plan', run: 'r', kind: 'delivery', body: 'Which plan?', time: 1, artifacts: [] }}
      />
      <MessageFollowup
        message={{ type: 'user', content: 'Next?', timestamp: 2, hostEvent: { id: '8', anchorId: 'm', data: null } }}
      />
    </FollowupsProvider>,
  );
  const [delivery, message] = await screen.findAllByRole('button', { name: 'Follow-up' });
  expect([delivery.textContent, message.textContent]).toEqual(['Follow-up', 'Follow-up']);
  rows.push(item);
  emit({ kind: 'roz_followups_changed' });
  expect(await screen.findByRole('button', { name: 'In Follow-ups' })).toBe(delivery);
  expect(delivery.classList.contains('sm:ms-auto')).toBe(true);
  expect(delivery.classList.contains('text-teal-700')).toBe(true);
  expect(message.classList.contains('sm:ms-auto')).toBe(false);
  expect(message.textContent).toBe('Follow-up');
  rows.push({ ...item, id: 4, anchor: { kind: 'main_message', ref: '8' } });
  emit({ kind: 'roz_followups_changed' });
  await waitFor(() => expect(message.textContent).toBe('In Follow-ups'));
  expect(delivery.textContent).toBe('In Follow-ups');
  view.unmount();
});

test('keep slash commands and single-segment routes, but request edits for local paths', () => {
  const title = 'Sensor v1 与 /schedules 收敛';
  for (const point of ['要不要收敛并下线 /schedules？', '在 /roz 里直接处理吗？', 'Use /btw?']) {
    expect(extractFollowup(title + '。' + point)).toEqual({ title: title + '。', point, review: false });
  }
  for (const path of ['/private/path', '~/secret', './file', '../secret', 'C:\\keys', 'D:/secret', '\\\\host\\share']) {
    expect(extractFollowup('Check ' + path)).toEqual({ title: '', point: '', review: true });
  }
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
