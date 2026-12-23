import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import * as providerCapabilities from '@/shared/hooks/useProviderCapabilities';
import {
  invalidateProviderModelCatalog,
  resetProviderModelCatalogCacheForTests,
} from '@/shared/hooks/useProviderModelCatalog';
import type { Schedule, ScheduleRun } from '@/shared/types';
import { ScheduleForm } from '@/modules/schedules/ScheduleForm';
import { ScheduleHistory } from '@/modules/schedules/ScheduleHistory';
import { ScheduleLink } from '@/modules/schedules/ScheduleNavigation';
import { ScheduleSessionPicker } from '@/modules/schedules/ScheduleSessionPicker';
import { SchedulesPage } from '@/modules/schedules/SchedulesPage';

// Keys instead of copy, so assertions do not depend on wording; the rest of the
// module stays real because the websocket context's import graph initialises i18n.
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
const task: Schedule = {
  scheduleId: 'task',
  sessionId: 'session',
  userId: 1,
  name: 'Daily review',
  message: 'Inspect',
  cron: '0 9 * * 1-5',
  runAt: null,
  timezone: 'Asia/Shanghai',
  misfirePolicy: 'skip',
  model: null,
  permissionMode: null,
  revision: 2,
  enabled: true,
  deleted: false,
  nextRunAt: '2030-01-01T01:00:00Z',
  createdAt: '2029-01-01T00:00:00Z',
  updatedAt: '2029-01-01T00:00:00Z',
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const expandTiming = () => fireEvent.click(screen.getByRole('button', { name: /advancedTiming/ }));
const editTask = () => fireEvent.click(screen.getByRole('button', { name: 'edit' }));
// Only secondary actions remain behind the overflow menu.
const openMenuItem = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'more' }));
  fireEvent.click(screen.getByRole('menuitem', { name }));
};
beforeEach(() => {
  resetProviderModelCatalogCacheForTests();
  vi.spyOn(api.providers, 'capabilities').mockImplementation(async () => json({ success: true, data: { providers: [] } }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  vi.spyOn(api.schedules, 'preview').mockImplementation(async () =>
    json({
      times: [
        '2030-01-01T01:00:00Z',
        '2030-01-02T01:00:00Z',
        '2030-01-03T01:00:00Z',
        '2030-01-04T01:00:00Z',
        '2030-01-07T01:00:00Z',
      ],
    }),
  );
  vi.spyOn(api.schedules, 'list').mockResolvedValue(json({ items: [task], nextToken: null }));
  vi.mocked(api.schedules.list).mockImplementation(async () =>
    json({ items: [task], nextToken: null }),
  );
  vi.spyOn(api.schedules, 'sessions').mockImplementation(async () =>
    json({
      items: [
        { sessionId: 'session', title: 'Target', provider: 'codex', projectPath: '/project' },
      ],
      nextToken: null,
    }),
  );
  vi.spyOn(api.schedules, 'session').mockImplementation(async () =>
    json({ sessionId: 'session', title: 'Target', provider: 'codex', projectPath: '/project' }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('create binds an existing session, previews timezone, and sends named configuration with an idempotency token', async () => {
  const create = vi.spyOn(api.schedules, 'create').mockResolvedValue(json(task));
  vi.spyOn(api.schedules, 'preview').mockResolvedValue(json({ times: ['2030-01-01T01:00:00Z'] }));
  const saved = vi.fn();
  render(
    <ScheduleForm task={null} initialSessionId="session" onSaved={saved} onClose={() => {}} />,
  );
  await screen.findByText('Target');
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'My task' } });
  fireEvent.change(screen.getByLabelText('message'), {
    target: { value: 'Review this project' },
  });
  fireEvent.change(screen.getByLabelText('timezone'), {
    target: { value: 'Asia/Shanghai' },
  });
  await screen.findByRole('listitem');
  expect(screen.queryByText(/Monday through Friday/)).toBeNull();
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(create.mock.calls[0][0]).toMatchObject({
    name: 'My task',
    sessionId: 'session',
    message: 'Review this project',
    cron: '0 9 * * 1-5',
    runAt: null,
    timezone: 'Asia/Shanghai',
  });
  expect(create.mock.calls[0][0]).toHaveProperty('clientToken');
});

test('editing preserves captured revision and reports stale-write errors without losing draft', async () => {
  const update = vi
    .spyOn(api.schedules, 'update')
    .mockResolvedValue(
      json({ error: { code: 'REVISION_CONFLICT', message: 'Reload changed task' } }, 409),
    );
  render(<ScheduleForm task={task} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  fireEvent.change(screen.getByLabelText('message'), {
    target: { value: 'Unsaved draft' },
  });
  fireEvent.submit(screen.getByRole('form'));
  await screen.findByText('Reload changed task');
  expect(update.mock.calls[0]).toEqual([
    'task',
    expect.objectContaining({ message: 'Unsaved draft', revision: 2 }),
  ]);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
    'Unsaved draft',
  );
});

test('a preview response for an outdated draft cannot restore stale timing', async () => {
  let resolve!: (response: Response) => void;
  vi.spyOn(api.schedules, 'preview').mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  render(<ScheduleForm task={task} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  await waitFor(() => expect(api.schedules.preview).toHaveBeenCalledTimes(1));
  expandTiming();
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '* * * * *' } });
  await act(async () => resolve(json({ times: ['2030-01-01T01:00:00Z'] })));
  expect(screen.queryByRole('listitem')).toBeNull();
});

test('history shows each run\'s state and failure reason, offers cancellation, and no stored output', async () => {
  const run: ScheduleRun = {
    runId: 'r',
    scheduleId: 'task',
    sessionId: 'prior/session',
    scheduledFor: '2030-01-01T00:00:00Z',
    source: 'scheduled',
    state: 'waiting-for-input',
    reason: 'Provider stopped',
    submissionId: 'sub',
    createdAt: '2030-01-01T00:00:00Z',
    snapshot: task,
  };
  vi.spyOn(api.schedules, 'runs').mockImplementation(async () =>
    json({ items: [run], nextToken: null }),
  );
  const cancel = vi
    .spyOn(api.schedules, 'cancel')
    .mockResolvedValue(json({ ...run, state: 'cancelled' }));
  render(
    <MemoryRouter>
      <ScheduleHistory scheduleId="task" onCollapse={() => {}} />
    </MemoryRouter>,
  );
  await screen.findByText('states.waiting-for-input');
  expect(screen.getByText('Provider stopped')).toBeTruthy();
  // The reply is read in the session, linked from the row; there is no separate result view.
  expect(screen.getByText('openSession').getAttribute('href')).toBe('/session/prior%2Fsession');
  expect(screen.queryByRole('button', { name: 'result' })).toBeNull();
  fireEvent.click(screen.getByText('cancelRun'));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith('task', 'r'));
});

test('page pauses a task without cancelling submissions and shows API errors', async () => {
  const action = vi
    .spyOn(api.schedules, 'action')
    .mockResolvedValue(json({ error: { message: 'Task changed' } }, 409));
  const cancel = vi.spyOn(api.schedules, 'cancel');
  render(
    <MemoryRouter>
      <SchedulesPage />
    </MemoryRouter>,
  );
  await screen.findByText('Daily review');
  fireEvent.click(screen.getByRole('switch', { checked: true }));
  await screen.findByText('Task changed');
  expect(action).toHaveBeenCalledWith('task', 'pause', {});
  expect(cancel).not.toHaveBeenCalled();
});

test('session search failure is visible and selected sessions outside page one are retained', async () => {
  vi.mocked(api.schedules.sessions).mockRejectedValue(new Error('Catalog unavailable'));
  render(<ScheduleSessionPicker initialId="session" disabled={false} />);
  await screen.findByText('Target');
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  await screen.findByText('Catalog unavailable');
  expect(screen.getByRole('combobox', { name: 'session' }).textContent).toContain(
    'Target',
  );
});

test('session pagination prevents duplicate requests and ignores errors from an outdated search', async () => {
  let rejectPage!: (error: Error) => void;
  vi.mocked(api.schedules.sessions).mockImplementation(async (search, token) => {
    if (token)
      return new Promise<Response>((_, reject) => {
        rejectPage = reject;
      });
    return json({
      items: [{ sessionId: search || 'first', title: search || 'First', provider: 'codex' }],
      nextToken: search ? null : 'next',
    });
  });
  render(<ScheduleSessionPicker initialId="" disabled={false} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  const more = await screen.findByText('loadMore');
  fireEvent.click(more);
  fireEvent.click(more);
  expect(api.schedules.sessions).toHaveBeenCalledTimes(2);
  fireEvent.change(screen.getByLabelText('searchSessions'), {
    target: { value: 'New search' },
  });
  await screen.findByRole('option', { name: /New search/ });
  await act(async () => rejectPage(new Error('Old page failed')));
  expect(screen.queryByText('Old page failed')).toBeNull();
});

test('HTTP browsers without randomUUID can open and create a task, retaining the token on retry', async () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const create = vi
    .spyOn(api.schedules, 'create')
    .mockRejectedValueOnce(new Error('Response lost'))
    .mockResolvedValue(json(task));
  try {
    render(
      <MemoryRouter>
        <SchedulesPage />
      </MemoryRouter>,
    );
    await screen.findByText('Daily review');
    fireEvent.click(screen.getByText('create'));
    const form = screen.getByRole('form');
    fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
    fireEvent.click(await screen.findByRole('option', { name: /Target/ }));
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'HTTP task' } });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: 'Inspect' } });
    fireEvent.submit(form);
    await screen.findByText('Response lost');
    fireEvent.submit(form);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    const first = create.mock.calls[0][0] as { clientToken: string };
    const second = create.mock.calls[1][0] as { clientToken: string };
    expect(first.clientToken).toMatch(/^[\w.:-]{1,128}$/);
    expect(second.clientToken).toBe(first.clientToken);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('HTTP browsers without randomUUID can manually trigger a task', async () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const action = vi.spyOn(api.schedules, 'action').mockResolvedValue(json({}));
  vi.spyOn(api.schedules, 'runs').mockResolvedValue(json({ items: [], nextToken: null }));
  try {
    render(
      <MemoryRouter>
        <SchedulesPage />
      </MemoryRouter>,
    );
    await screen.findByText('Daily review');
    fireEvent.click(screen.getByText('runNow'));
    await waitFor(() =>
      expect(action).toHaveBeenCalledWith('task', 'run', {
        clientToken: expect.stringMatching(/^[\w.:-]{1,128}$/),
      }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test('timing preview updates automatically, shows five dates without repeating the rule, and survives unrelated edits', async () => {
  render(<ScheduleForm task={task} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  const preview = screen.getByRole('region', { name: 'preview' });
  await waitFor(() => expect(within(preview).getAllByRole('listitem')).toHaveLength(5));
  expect(screen.queryByRole('button', { name: 'preview' })).toBeNull();
  expect(screen.queryByLabelText('Cron')).toBeNull();
  expect(within(preview).queryByText(/Monday through Friday/)).toBeNull();
  expandTiming();
  fireEvent.change(screen.getByLabelText('message'), {
    target: { value: 'New message' },
  });
  expect(within(preview).getAllByRole('listitem')).toHaveLength(5);
  expect(api.schedules.preview).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 10 * * *' } });
  fireEvent.change(screen.getByLabelText('timezone'), { target: { value: 'UTC' } });
  await waitFor(() =>
    expect(api.schedules.preview).toHaveBeenLastCalledWith({
      cron: '0 10 * * *',
      runAt: null,
      timezone: 'UTC',
    }),
  );
  expect(api.schedules.preview).toHaveBeenCalledTimes(2);
});

test('invalid timing shows an inline error and recovers when the draft is corrected', async () => {
  vi.mocked(api.schedules.preview).mockRejectedValueOnce(new Error('Invalid cron'));
  render(<ScheduleForm task={task} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  await screen.findByText('Invalid cron');
  expandTiming();
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 10 * * *' } });
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(5));
  expect(screen.queryByText('Invalid cron')).toBeNull();
});

test('session dropdown selects with the keyboard, closes on Escape, and retains the selection', async () => {
  render(<ScheduleSessionPicker initialId="" disabled={false} />);
  const trigger = screen.getByRole('combobox', { name: 'session' });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('option', { name: /Target/ });
  fireEvent.keyDown(screen.getByLabelText('searchSessions'), { key: 'Enter' });
  await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
  expect(trigger.textContent).toContain('Target');
  expect((document.querySelector('input[name="sessionId"]') as HTMLInputElement).value).toBe(
    'session',
  );
  fireEvent.click(trigger);
  fireEvent.keyDown(screen.getByLabelText('searchSessions'), { key: 'Escape' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
});

test('editing rebinds without clearing overrides or changing a precise one-time instant', async () => {
  const update = vi.spyOn(api.schedules, 'update').mockResolvedValue(json(task));
  vi.mocked(api.schedules.sessions).mockResolvedValue(json({
    items: [{ sessionId: 'other', title: 'Other', provider: 'claude', projectPath: '/other' }],
    nextToken: null,
  }));
  const once = { ...task, cron: null, runAt: '2030-01-01T01:00:19.300Z', model: 'saved', permissionMode: 'plan' as const };
  render(<ScheduleForm task={once} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  await screen.findByText('Target');
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.click(await screen.findByRole('option', { name: /Other/ }));
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(update).toHaveBeenCalledWith('task', expect.objectContaining({
    revision: 2, sessionId: 'other', model: 'saved', permissionMode: 'plan', runAt: once.runAt,
  })));
});

test('a legacy explicit model is not silently erased when changing the session', async () => {
  const update = vi.spyOn(api.schedules, 'update').mockResolvedValue(json(task));
  vi.mocked(api.schedules.sessions).mockResolvedValue(json({
    items: [{ sessionId: 'other', title: 'Other', provider: 'claude', projectPath: '/other' }],
    nextToken: null,
  }));
  render(<ScheduleForm task={{ ...task, model: 'pi-default' }} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  await screen.findByText('Target');
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.click(await screen.findByRole('option', { name: /Other/ }));
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(update).toHaveBeenCalledWith('task', expect.objectContaining({ model: 'pi-default' })));
});

test('rotation keeps the conflict dialog open and retries without archiving', async () => {
  const action = vi.spyOn(api.schedules, 'action')
    .mockResolvedValueOnce(json({ error: { code: 'SESSION_SHARED', message: 'shared' } }, 409))
    .mockResolvedValueOnce(json({ previousSessionArchived: false }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText('Daily review');
  openMenuItem('rotate');
  const dialog = screen.getByRole('dialog');
  const checkbox = within(dialog).getByRole('checkbox') as HTMLInputElement;
  expect(checkbox.checked).toBe(true);
  const confirm = within(dialog).getByRole('button', { name: 'rotate' });
  fireEvent.click(confirm);
  await within(dialog).findByText('rotateShared');
  expect(action).toHaveBeenCalledWith('task', 'rotate-session', {
    revision: 2, archivePrevious: true, clientToken: expect.any(String),
  });
  fireEvent.click(checkbox);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(action.mock.calls[1][2]).toMatchObject({ revision: 2, archivePrevious: false });
  expect(action.mock.calls[1][2]).not.toEqual(expect.objectContaining({
    clientToken: (action.mock.calls[0][2] as { clientToken: string }).clientToken,
  }));
  expect(screen.getByText('feedback.rotated')).toBeTruthy();
});

test('deleting uses the themed confirmation dialog and preserves the task when cancelled', async () => {
  const remove = vi.spyOn(api.schedules, 'remove').mockResolvedValue(json({}));
  render(
    <MemoryRouter>
      <SchedulesPage />
    </MemoryRouter>,
  );
  await screen.findByText('Daily review');
  openMenuItem('delete');
  let dialog = screen.getByRole('dialog');
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'common:buttons.cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(remove).not.toHaveBeenCalled();
  openMenuItem('delete');
  dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'delete' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('task'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('creating without selecting a session reports validation instead of sending an empty target', async () => {
  const create = vi.spyOn(api.schedules, 'create');
  render(<ScheduleForm task={null} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  fireEvent.submit(screen.getByRole('form'));
  expect(screen.getByRole('alert').textContent).toBe('chooseSession');
  expect(create).not.toHaveBeenCalled();
});

test.each(['success', 'failure'])('a late initial session lookup (%s) cannot replace a newer selection', async (outcome) => {
  let resolveInitial!: (response: Response) => void;
  let rejectInitial!: (error: Error) => void;
  vi.mocked(api.schedules.session).mockImplementation(() => new Promise((resolve, reject) => {
    resolveInitial = resolve;
    rejectInitial = reject;
  }));
  const other = { sessionId: 'other', title: 'Other target', provider: 'codex', projectPath: '/other' };
  vi.mocked(api.schedules.sessions).mockImplementation(async () => json({ items: [other], nextToken: null }));
  const { container } = render(<ScheduleSessionPicker initialId="session" disabled={false} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.click(await screen.findByRole('option', { name: /Other target/ }));
  await act(async () => {
    if (outcome === 'success') {
      resolveInitial(json({ sessionId: 'session', title: 'Original target', provider: 'codex' }));
    } else {
      rejectInitial(new Error('Old lookup failed'));
    }
  });
  expect(screen.getByRole('combobox', { name: 'session' }).textContent).toContain('Other target');
  expect((container.querySelector('input[name="sessionId"]') as HTMLInputElement).value).toBe('other');
  expect(screen.queryByText('Old lookup failed')).toBeNull();
});

test('search Enter chooses a matching session and an empty search result preserves the current target', async () => {
  const other = { sessionId: 'other', title: 'Other target', provider: 'codex' };
  vi.mocked(api.schedules.sessions).mockImplementation(async (search) => json({
    items: search === 'missing' ? [] : [other], nextToken: null,
  }));
  const { container } = render(<ScheduleSessionPicker initialId="session" disabled={false} />);
  await screen.findByText('Target');
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.change(screen.getByLabelText('searchSessions'), { target: { value: 'Other' } });
  await screen.findByRole('option', { name: /Other target/ });
  fireEvent.keyDown(screen.getByLabelText('searchSessions'), { key: 'Enter', code: 'Enter' });
  expect(screen.getByRole('combobox', { name: 'session' }).textContent).toContain('Other target');
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.change(screen.getByLabelText('searchSessions'), { target: { value: 'missing' } });
  await screen.findByText('noSessions');
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  fireEvent.keyDown(screen.getByLabelText('searchSessions'), { key: 'Enter', code: 'Enter' });
  expect((container.querySelector('input[name="sessionId"]') as HTMLInputElement).value).toBe('other');
});

test('schedule timestamps use 24-hour time in the rule timezone, including midnight', async () => {
  const { ScheduleTime } = await import('@/modules/schedules/ScheduleTime');
  const { rerender } = render(<ScheduleTime value="2030-01-01T05:07:00Z" timezone="Asia/Shanghai" />);
  expect(screen.getByText(/13:07/)).toBeTruthy();
  expect(screen.queryByText(/AM|PM/)).toBeNull();
  rerender(<ScheduleTime value="2030-01-01T16:00:00Z" timezone="Asia/Shanghai" />);
  expect(screen.getByText(/00:00/)).toBeTruthy();
  expect(screen.queryByText(/24:00|AM|PM/)).toBeNull();
});

test('edit opens the selected task in a dialog and cancelling preserves the list position', async () => {
  const update = vi.spyOn(api.schedules, 'update');
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText('Daily review');
  const list = screen.getByRole('article').closest('.overflow-y-auto')!;
  list.scrollTop = 800;
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  editTask();
  const dialog = screen.getByRole('dialog', { name: 'edit' });
  expect(within(dialog).getByLabelText('name')).toHaveProperty('value', task.name);
  expect(list.contains(within(dialog).getByRole('form'))).toBe(false);
  fireEvent.change(within(dialog).getByLabelText('message'), { target: { value: 'Unsaved draft' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(list.scrollTop).toBe(800);
  expect(update).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith('discardChanges');
  editTask();
  expect(screen.getByLabelText('message')).toHaveProperty('value', task.message);
});

test('session picker Escape closes the dropdown before the creation dialog', async () => {
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'create' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  await screen.findByRole('option', { name: /Target/ });
  fireEvent.keyDown(screen.getByLabelText('searchSessions'), { key: 'Escape' });
  expect(screen.getByRole('dialog', { name: 'create' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /Target/ })).toBeNull();
  fireEvent.keyDown(screen.getByLabelText('name'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('save keeps the dialog open while pending, retains failed drafts, and closes after success', async () => {
  let rejectSave!: (reason: Error) => void;
  const update = vi.spyOn(api.schedules, 'update').mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText('Daily review');
  editTask();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'Updated prompt' } });
  fireEvent.submit(screen.getByRole('form'));
  fireEvent.keyDown(screen.getByLabelText('name'), { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  await act(async () => rejectSave(new Error('Save failed')));
  expect(screen.getByRole('alert').textContent).toBe('Save failed');
  expect(screen.getByLabelText('message')).toHaveProperty('value', 'Updated prompt');
  update.mockResolvedValueOnce(json(task));
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('feedback.saved')).toBeTruthy();
  expect(update).toHaveBeenLastCalledWith('task', expect.objectContaining({ message: 'Updated prompt', revision: 2 }));
});

function Navigation() {
  const location = useLocation();
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>{location.search}</button>;
}

test('attention is independent of enabled status, synced with navigation and compatible with session preselection', async () => {
  const items: Schedule[] = [task,
    { ...task, scheduleId: 'a', name: 'Interrupted', lastState: 'interrupted', enabled: false },
    { ...task, scheduleId: 'b', name: 'Blocked', lastState: 'waiting-for-input', projectPath: '/demo' },
    { ...task, scheduleId: 'c', name: 'Failure', lastState: 'failed' },
  ];
  vi.mocked(api.schedules.list).mockImplementation(async () => json({ items, nextToken: null }));
  render(<MemoryRouter initialEntries={['/schedules?status=attention&sessionId=session&other=1']}>
    <Navigation /><SchedulesPage />
  </MemoryRouter>);
  await screen.findByText('Target');
  fireEvent.click(screen.getByText('close'));
  expect(screen.getByText('?status=attention&other=1')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'filters.attention 3', pressed: true })).toBeTruthy();
  expect(screen.getAllByRole('article')).toHaveLength(3);
  expect(screen.queryByText(task.name)).toBeNull();
  fireEvent.click(screen.getByText('filters.paused'));
  expect(screen.getAllByRole('article')).toHaveLength(1);
  fireEvent.click(screen.getByText('?status=paused&other=1'));
  expect(screen.getAllByRole('article')).toHaveLength(3);
  const search = screen.getByLabelText('filterPlaceholder');
  fireEvent.change(search, { target: { value: '/DEMO' } });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'clearSearch' }));
  expect(screen.getAllByRole('article')).toHaveLength(3);
  fireEvent.change(search, { target: { value: 'absent' } });
  fireEvent.click(screen.getByText('resetFilters'));
  expect(screen.getByText('?other=1')).toBeTruthy();
  expect(search).toHaveProperty('value', '');
  expect(screen.getAllByRole('article')).toHaveLength(4);
});

test('prioritizes failures and active runs, strips markup, shows only foreign zones and warns on overrides', async () => {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const foreign = local === 'UTC' ? 'Asia/Tokyo' : 'UTC';
  const items: Schedule[] = [{ ...task, timezone: local },
    { ...task, name: 'Queued', scheduleId: 'q', lastState: 'queued', timezone: local },
    { ...task, name: 'Failed', scheduleId: 'f', lastState: 'failed', timezone: foreign,
      model: 'big-model', permissionMode: 'bypass-permissions', message: '## **Inspect**\n- [report](https://example.org) `task_id`' },
  ];
  vi.mocked(api.schedules.list).mockResolvedValue(json({ items, nextToken: null }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  const [failed, queued, normal] = await screen.findAllByRole('article');
  expect(within(failed).getByText('Inspect report task_id')).toBeTruthy();
  expect(within(failed).getByText('big-model')).toBeTruthy();
  expect(within(failed).getByText(/bypass-permissions/).className).toContain('amber');
  expect(within(failed).getByText(foreign)).toBeTruthy();
  expect(screen.queryByText(local)).toBeNull();
  expect(queued.querySelector('.animate-pulse')).toBeTruthy();
  expect(within(queued).getByRole('button', { name: 'runNow' })).toHaveProperty('disabled', true);
  expect(within(normal).getByText(task.name)).toBeTruthy();
});

test('concurrent switches lock only their own row and refresh counters independently', async () => {
  const other = { ...task, scheduleId: 'other', name: 'Other', enabled: false };
  let items = [task, other];
  vi.mocked(api.schedules.list).mockImplementation(async () => json({ items, nextToken: null }));
  let finish!: (response: Response) => void;
  const action = vi.spyOn(api.schedules, 'action')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(async () => {
      items = [task, { ...other, enabled: true }];
      return json({});
    });
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  const first = await screen.findByRole('switch', { checked: true });
  fireEvent.click(first);
  expect(first).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('switch', { checked: false }));
  await screen.findByText('feedback.resume');
  expect(action).toHaveBeenLastCalledWith('other', 'resume', {});
  expect(first).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: 'filters.enabled 2' })).toBeTruthy();
  await act(async () => finish(json({})));
  expect(first).toHaveProperty('disabled', false);
  expect(screen.getByText('feedback.pause')).toBeTruthy();
});

test('manual run reloads an open drawer, highlights failed and interrupted runs and can collapse', async () => {
  const run = { snapshot: task, scheduledFor: task.nextRunAt, sessionId: task.sessionId, source: 'manual' };
  vi.spyOn(api.schedules, 'runs')
    .mockResolvedValueOnce(json({ items: [], nextToken: null }))
    .mockResolvedValueOnce(json({ items: ['failed', 'interrupted'].map(state => ({
      ...run, runId: state, state, reason: state + ' reason',
    })), nextToken: null }));
  vi.spyOn(api.schedules, 'action').mockResolvedValue(json({}));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  const toggle = await screen.findByTitle('history');
  fireEvent.click(toggle);
  await screen.findByText('noRuns');
  fireEvent.click(screen.getByText('runNow'));
  expect((await screen.findByText('failed reason')).className).toContain('bg-red');
  expect(screen.getByText('interrupted reason').className).toContain('bg-red');
  expect(screen.getByText('feedback.run')).toBeTruthy();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(screen.getByText('collapse'));
  expect(screen.queryByText('historyRetention')).toBeNull();
});

test('manual retry keeps history reachable when another issue remains in the attention filter', async () => {
  const other = { ...task, scheduleId: 'other', name: 'Other issue', lastState: 'failed' };
  let state = 'failed';
  vi.mocked(api.schedules.list).mockImplementation(async () => json({
    items: [{ ...task, lastState: state }, other], nextToken: null,
  }));
  vi.spyOn(api.schedules, 'action').mockImplementation(async () => {
    state = 'queued';
    return json({});
  });
  vi.spyOn(api.schedules, 'runs').mockImplementation(async () => json({ items: [], nextToken: null }));
  render(<MemoryRouter initialEntries={['/schedules?status=attention&source=test']}>
    <Navigation /><SchedulesPage />
  </MemoryRouter>);
  fireEvent.click((await screen.findAllByText('runNow'))[0]);
  await screen.findByText('?source=test');
  expect(screen.getByRole('region', { name: 'history' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'filters.attention 1' })).toBeTruthy();
});

test('late manual run cannot steal a newer history selection', async () => {
  const items = [task, { ...task, scheduleId: 'other', name: 'Other' }];
  vi.mocked(api.schedules.list).mockImplementation(async () => json({ items, nextToken: null }));
  let finish!: (response: Response) => void;
  vi.spyOn(api.schedules, 'action').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(api.schedules, 'runs').mockImplementation(async () => json({ items: [], nextToken: null }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  const [first, second] = await screen.findAllByRole('article');
  fireEvent.click(within(first).getByText('runNow'));
  fireEvent.click(within(second).getByTitle('history'));
  await within(second).findByText('noRuns');
  await act(async () => finish(json({})));
  expect(within(second).getByText('historyRetention')).toBeTruthy();
});

test('dirty create protects overlay and Escape, but a reverted draft closes immediately', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  fireEvent.click(screen.getByText('create'));
  const message = screen.getByLabelText('message');
  fireEvent.change(message, { target: { value: 'Draft' } });
  fireEvent.keyDown(message, { key: 'Escape' });
  fireEvent.click(screen.getByRole('dialog').previousElementSibling!);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(message).toHaveProperty('value', 'Draft');
  fireEvent.change(message, { target: { value: '' } });
  fireEvent.click(screen.getByText('close'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(confirm).toHaveBeenCalledTimes(2);
});

test('editing an existing custom rule never hides the input mid-edit and guards a timing-only change', async () => {
  vi.mocked(api.schedules.list).mockResolvedValue(json({
    items: [{ ...task, cron: '*/20 * * * *' }], nextToken: null,
  }));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText(task.name);
  editTask();
  const cron = screen.getByLabelText('Cron');
  fireEvent.change(cron, { target: { value: '0 12 * * *' } });
  expect(cron.isConnected).toBe(true);
  fireEvent.click(screen.getByText('close'));
  expect(confirm).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('Cron')).toHaveProperty('value', '0 12 * * *');
});

test('custom expands raw cron and policy; once defaults to an hour ahead in the chosen zone and retains edits', () => {
  render(<ScheduleForm task={null} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  expect(screen.queryByLabelText('misfire')).toBeNull();
  expect(screen.getByRole('button', { name: /advancedTiming.*skip/ }).textContent).toContain('0 9 * * 1-5');
  fireEvent.change(screen.getByLabelText('helper.frequency'), { target: { value: '' } });
  expect(screen.getByLabelText('Cron')).toHaveProperty('value', '0 9 * * 1-5');
  fireEvent.change(screen.getByLabelText('misfire'), { target: { value: 'latest' } });
  fireEvent.change(screen.getByLabelText('timezone'), { target: { value: 'UTC' } });
  fireEvent.click(screen.getByText('once'));
  const value = (screen.getByLabelText('runAt') as HTMLInputElement).value;
  expect(Math.abs(Date.parse(value + 'Z') - Date.now() - 3600000)).toBeLessThan(61000);
  expect(screen.queryByText('runAtInvalid')).toBeNull();
  fireEvent.change(screen.getByLabelText('runAt'), { target: { value: '2031-01-01T09:00' } });
  fireEvent.click(screen.getByText('recurring'));
  expect(screen.getByLabelText('misfire')).toHaveProperty('value', 'latest');
  fireEvent.click(screen.getByText('once'));
  expect(screen.getByLabelText('runAt')).toHaveProperty('value', '2031-01-01T09:00');
});

test('session navigation opens the creation dialog with its session preselected', async () => {
  render(<MemoryRouter initialEntries={['/schedules?sessionId=session']}><SchedulesPage /></MemoryRouter>);
  const dialog = screen.getByRole('dialog', { name: 'create' });
  await within(dialog).findByText('Target');
  expect(within(dialog).getByRole('combobox', { name: 'session' }).textContent).toContain('Target');
});

test('the list is flat with each card naming its session, filters by status and text, and shows fired one-time tasks as completed', async () => {
  const fired: Schedule = {
    ...task, scheduleId: 'once', name: 'Release notes', sessionId: 'other', sessionTitle: 'Other session',
    cron: null, runAt: '2029-06-01T01:00:00Z', enabled: false, nextRunAt: null, lastState: 'succeeded',
  };
  vi.mocked(api.schedules.list).mockImplementation(async () => json({ items: [task, fired], nextToken: null }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText('Daily review');
  expect(screen.queryByText('intro')).toBeNull();
  expect(screen.queryByText('filters.attention')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Other session' })).toBeNull();
  const cards = screen.getAllByRole('article');
  expect(within(cards[0]).getByText('Daily review')).toBeTruthy();
  expect(within(cards[0]).getByText('enabled')).toBeTruthy();
  expect(within(cards[1]).getByText('Other session')).toBeTruthy();
  expect(within(cards[1]).getByText('completed')).toBeTruthy();
  expect(within(cards[1]).queryByRole('switch')).toBeNull();
  expect(cards[0].querySelector('.animate-pulse')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'filters.completed 1' }));
  expect(screen.queryByText('Daily review')).toBeNull();
  expect(screen.getByText('Release notes')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'filters.all 2' }));
  fireEvent.change(screen.getByLabelText('filterPlaceholder'), { target: { value: 'daily' } });
  expect(screen.getByText('Daily review')).toBeTruthy();
  expect(screen.queryByText('Release notes')).toBeNull();
  fireEvent.change(screen.getByLabelText('filterPlaceholder'), { target: { value: 'nothing here' } });
  expect(screen.getByText('noMatches')).toBeTruthy();
});

test('run now is unavailable while the previous run is still in progress', async () => {
  vi.mocked(api.schedules.list).mockImplementation(async () => json({ items: [{ ...task, lastState: 'running' }], nextToken: null }));
  render(<MemoryRouter><SchedulesPage /></MemoryRouter>);
  await screen.findByText('Daily review');
  const runNow = screen.getByText('runNow').closest('button') as HTMLButtonElement;
  expect(runNow.disabled).toBe(true);
  expect(runNow.title).toBe('runNowBusy');
});

test('a one-time task is picked as wall-clock time in the chosen zone and sent as one instant', async () => {
  const create = vi.spyOn(api.schedules, 'create').mockResolvedValue(json(task));
  const saved = vi.fn();
  render(<ScheduleForm task={null} initialSessionId="session" onSaved={saved} onClose={() => {}} />);
  await screen.findByText('Target');
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Once' } });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'Ship it' } });
  fireEvent.click(screen.getByRole('button', { name: 'once' }));
  fireEvent.change(screen.getByLabelText('timezone'), { target: { value: 'Asia/Shanghai' } });
  fireEvent.change(screen.getByLabelText('runAt'), { target: { value: '2031-03-05T09:30' } });
  await waitFor(() => expect(api.schedules.preview).toHaveBeenLastCalledWith({
    cron: null, runAt: '2031-03-05T01:30:00.000Z', timezone: 'Asia/Shanghai',
  }));
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(create.mock.calls[0][0]).toMatchObject({ cron: null, runAt: '2031-03-05T01:30:00.000Z', timezone: 'Asia/Shanghai', misfirePolicy: 'skip' });
});

test('the cron helper only writes the cron field, and reads back rules it can show', async () => {
  render(<ScheduleForm task={null} initialSessionId="" onSaved={() => {}} onClose={() => {}} />);
  expandTiming();
  const cronField = () => (screen.getByLabelText('Cron') as HTMLInputElement).value;
  const frequency = screen.getByLabelText('helper.frequency') as HTMLSelectElement;
  expect(frequency.value).toBe('weekdays');
  expect(cronField()).toBe('0 9 * * 1-5');

  fireEvent.change(screen.getByLabelText('helper.time'), { target: { value: '18:30' } });
  expect(cronField()).toBe('30 18 * * 1-5');
  fireEvent.change(frequency, { target: { value: 'daily' } });
  expect(cronField()).toBe('30 18 * * *');

  fireEvent.change(frequency, { target: { value: 'weekly' } });
  expect(cronField()).toBe('30 18 * * 1');
  fireEvent.click(screen.getByRole('button', { name: 'helper.weekdayNames.3' }));
  expect(cronField()).toBe('30 18 * * 1,3');

  fireEvent.change(frequency, { target: { value: 'monthly' } });
  fireEvent.change(screen.getByLabelText('helper.dayOfMonth'), { target: { value: '15' } });
  expect(cronField()).toBe('30 18 15 * *');

  fireEvent.change(frequency, { target: { value: 'hourly' } });
  fireEvent.change(screen.getByLabelText('helper.minute'), { target: { value: '5' } });
  expect(cronField()).toBe('5 * * * *');

  // A typed rule the helper can show selects it; one it cannot is left as typed.
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 7 * * 6,0' } });
  expect(frequency.value).toBe('weekly');
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '*/15 9-17 * * 1-5' } });
  expect(frequency.value).toBe('');
  expect(cronField()).toBe('*/15 9-17 * * 1-5');
  // Switching back starts from the last rule the helper could show (07:00), not an older one.
  fireEvent.change(frequency, { target: { value: 'daily' } });
  expect(cronField()).toBe('0 7 * * *');
});

test('switching target session across providers clears incompatible model and unsupported permission mode', async () => {
  vi.spyOn(providerCapabilities, 'useProviderCapabilities').mockReturnValue({
    claude: {
      provider: 'claude',
      permissionModes: ['default', 'acceptEdits', 'plan'],
      defaultPermissionMode: 'default',
      supportsImages: true,
      supportsFiles: true,
      supportsAbort: true,
      supportsPermissionRequests: true,
      supportsTokenUsage: true,
    },
    codex: {
      provider: 'codex',
      permissionModes: ['default', 'bypassPermissions'],
      defaultPermissionMode: 'default',
      supportsImages: true,
      supportsFiles: true,
      supportsAbort: true,
      supportsPermissionRequests: true,
      supportsTokenUsage: true,
    },
  });
  vi.spyOn(api.providers, 'models').mockImplementation(async (provider) =>
    json({
      data: {
        models: {
          OPTIONS:
            provider === 'claude'
              ? [{ value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }]
              : [{ value: 'gpt-5-codex', label: 'GPT-5 Codex' }],
        },
      },
    }),
  );
  const claudeSession = { sessionId: 's-claude', title: 'Claude Session', provider: 'claude', projectPath: '/repo' };
  const codexSession = { sessionId: 's-codex', title: 'Codex Session', provider: 'codex', projectPath: '/repo' };
  vi.mocked(api.schedules.session).mockResolvedValue(json(claudeSession));
  vi.mocked(api.schedules.sessions).mockResolvedValue(json({ items: [claudeSession, codexSession], nextToken: null }));

  render(<ScheduleForm task={null} initialSessionId="s-claude" onSaved={() => {}} onClose={() => {}} />);
  await screen.findByText('Claude Session');
  fireEvent.click(screen.getByRole('button', { name: 'overrides' }));

  await waitFor(() => expect(screen.getByRole('option', { name: 'Claude Sonnet 4.5' })).toBeTruthy());
  fireEvent.change(screen.getByLabelText('model'), { target: { value: 'claude-sonnet-4-5' } });
  fireEvent.change(screen.getByLabelText('permission'), { target: { value: 'accept-edits' } });
  expect((screen.getByLabelText('model') as HTMLSelectElement).value).toBe('claude-sonnet-4-5');
  expect((screen.getByLabelText('permission') as HTMLSelectElement).value).toBe('accept-edits');

  // Switch to a Codex session (different provider): model clears and unsupported accept-edits resets.
  fireEvent.click(screen.getByRole('combobox', { name: 'session' }));
  fireEvent.click(await screen.findByRole('option', { name: /Codex Session/ }));

  await waitFor(() => expect((screen.getByLabelText('model') as HTMLSelectElement).value).toBe(''));
  await waitFor(() => expect((screen.getByLabelText('permission') as HTMLSelectElement).value).toBe(''));
});

test('ScheduleLink forwards aria-label separately from title', () => {
  render(
    <MemoryRouter>
      <ScheduleLink title="Schedules tooltip" aria-label="Open schedules">
        Icon
      </ScheduleLink>
    </MemoryRouter>,
  );
  const link = screen.getByRole('link', { name: 'Open schedules' });
  expect(link.getAttribute('title')).toBe('Schedules tooltip');
});

test('create reuses clientToken for identical retries and mints a fresh token after editing fields', async () => {
  const create = vi
    .spyOn(api.schedules, 'create')
    .mockRejectedValueOnce(new Error('First attempt failed'))
    .mockRejectedValueOnce(new Error('Second attempt failed'))
    .mockResolvedValueOnce(json(task));
  const saved = vi.fn();

  render(<ScheduleForm task={null} initialSessionId="session" onSaved={saved} onClose={() => {}} />);
  await screen.findByText('Target');

  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Nightly check' } });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'Run diagnostics' } });

  const form = screen.getByRole('form');
  fireEvent.submit(form);
  await screen.findByText('First attempt failed');

  // Retrying the exact same payload must reuse the first clientToken.
  fireEvent.submit(form);
  await screen.findByText('Second attempt failed');

  // Editing any field before retrying must mint a fresh clientToken.
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'Run updated diagnostics' } });
  fireEvent.submit(form);
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));

  expect(create).toHaveBeenCalledTimes(3);
  const firstToken = (create.mock.calls[0][0] as { clientToken: string }).clientToken;
  const secondToken = (create.mock.calls[1][0] as { clientToken: string }).clientToken;
  const thirdToken = (create.mock.calls[2][0] as { clientToken: string }).clientToken;

  expect(secondToken).toBe(firstToken);
  expect(thirdToken).not.toBe(firstToken);
  expect(create.mock.calls[2][0]).toMatchObject({ message: 'Run updated diagnostics' });
});

test('counts and searches all pages without re-fetching earlier cursors', async () => {
  const page1Task: Schedule = { ...task, scheduleId: 'task-1', name: 'Page 1 task' };
  const page2Task: Schedule = { ...task, scheduleId: 'task-2', name: 'Page 2 task' };
  const page3Task: Schedule = { ...task, scheduleId: 'task-3', name: 'Page 3 task' };

  const listSpy = vi.mocked(api.schedules.list);
  listSpy.mockImplementation(async (token?: string) => {
    if (!token) return json({ items: [page1Task], nextToken: 'cursor-2' });
    if (token === 'cursor-2') return json({ items: [page2Task], nextToken: 'cursor-3' });
    if (token === 'cursor-3') return json({ items: [page3Task], nextToken: null });
    throw new Error(`Unexpected cursor: ${token}`);
  });

  render(
    <MemoryRouter>
      <SchedulesPage />
    </MemoryRouter>,
  );

  await screen.findByText('Page 3 task');
  expect(screen.getByRole('button', { name: 'filters.all 3' })).toBeTruthy();
  expect(listSpy.mock.calls.map(([token]) => token)).toEqual([undefined, 'cursor-2', 'cursor-3']);
  expect(screen.getByText('Page 1 task')).toBeTruthy();
  expect(screen.getByText('Page 2 task')).toBeTruthy();
  expect(listSpy).toHaveBeenCalledTimes(3);
  expect(listSpy).toHaveBeenLastCalledWith('cursor-3');
  expect(screen.queryByRole('button', { name: 'loadMore' })).toBeNull();
});

test('ScheduleForm filters CLI-default sentinels and presetFor options and normalizes sentinel task.model to inherit', async () => {
  vi.spyOn(api.schedules, 'session').mockResolvedValue(
    json({ sessionId: 'session', title: 'Target', provider: 'antigravity', projectPath: '/project' }),
  );
  vi.spyOn(api.providers, 'models').mockResolvedValue(
    json({
      success: true,
      data: {
        models: {
          DEFAULT: 'acp-default',
          OPTIONS: [
            { value: 'acp-default', label: 'Antigravity CLI default' },
            { value: 'pi-default', label: 'Pi CLI default' },
            { value: 'neon', label: 'Neon' },
            { value: 'neon-high', label: 'Neon (high)', presetFor: 'neon' },
          ],
        },
      },
    }),
  );
  const update = vi.spyOn(api.schedules, 'update').mockResolvedValue(json(task));
  const saved = vi.fn();

  render(
    <ScheduleForm
      task={{ ...task, model: 'acp-default' }}
      initialSessionId=""
      onSaved={saved}
      onClose={() => {}}
    />,
  );

  await screen.findByText('Target');
  const modelSelect = (await screen.findByLabelText('model')) as HTMLSelectElement;
  await waitFor(() => {
    const optionValues = Array.from(modelSelect.options).map((option) => option.value);
    expect(optionValues).toEqual(['', 'neon']);
  });
  expect(modelSelect.value).toBe('');

  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  expect(update.mock.calls[0][1]).toMatchObject({ model: null });
});

test('ScheduleForm refreshes model options immediately when invalidateProviderModelCatalog fires', async () => {
  let includeCustom = false;
  vi.spyOn(api.schedules, 'session').mockResolvedValue(
    json({ sessionId: 'session', title: 'Target', provider: 'claude', projectPath: '/project' }),
  );
  vi.spyOn(api.providers, 'models').mockImplementation(async () =>
    json({
      success: true,
      data: {
        models: {
          DEFAULT: 'claude-sonnet-4-6',
          OPTIONS: includeCustom
            ? [
              { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
              { value: 'custom/nightly-claude', label: 'Nightly Custom Claude', isCustom: true },
            ]
            : [{ value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
        },
      },
    }),
  );

  render(<ScheduleForm task={null} initialSessionId="session" onSaved={() => {}} onClose={() => {}} />);
  await screen.findByText('Target');
  fireEvent.click(screen.getByRole('button', { name: 'overrides' }));
  await waitFor(() => expect(screen.getByRole('option', { name: 'Claude Sonnet 4.6' })).toBeTruthy());
  expect(screen.queryByRole('option', { name: 'Nightly Custom Claude' })).toBeNull();

  includeCustom = true;
  act(() => {
    invalidateProviderModelCatalog('claude');
  });

  await waitFor(() => expect(screen.getByRole('option', { name: 'Nightly Custom Claude' })).toBeTruthy());
});
