import { fireEvent, render as mount, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n as appI18n } from '@/modules/i18n';
import { NeedsInput } from '@/modules/roz/NeedsInput';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import { TaskListRow } from '@/modules/roz/TaskListRow';
import { api } from '@/shared/api';
import { rozLocales } from '@shared/i18n/roz';
import type { RozDetail, RozTask, RozTaskEvent } from '@shared/roz';

// Do not invoke the app's preference writer while switching the fixture language.
const i18n = appI18n.cloneInstance();
const now = Date.parse('2026-03-08T04:30:00Z'); // Mar 7 in New York. DST changes before tomorrow at 09:00.
const timezone = 'America/New_York';
const cron = '*/5 * * * *';
const task: RozTask = {
  id: 'check', title: 'CI', revision: 4, provider: 'pi', model: 'example', permissionMode: 'default', effort: '',
  requirement: 'Watch', criteria: 'Green', status: 'running', displayStatus: 'scheduled', waitOnce: true,
  cwd: '', questionId: '', question: '', approval: 0, summary: '', updated: now,
  deadline: now + 3600000, nextCheck: now + 120000, trackingCron: cron, trackingZone: timezone,
};
const detail: RozDetail = {
  task, serverNow: now, runs: [], artifacts: [], messages: [], triggers: [
    { id: 'cron', kind: 'cron', enabled: false, cron, timezone, nextFireAt: 0, lastFiredAt: null, lastSucceededAt: null, lastError: null },
    { id: 'deadline', kind: 'deadline', enabled: false, cron: null, timezone, nextFireAt: 0, lastFiredAt: null, lastSucceededAt: null,
      lastError: null, waitStartedAt: now - 3600000, waitDeadline: now + 3600000 },
  ],
};
const timeout: RozTask = { ...task, status: 'waiting', displayStatus: 'waiting', question: 'Continue?', questionId: 'q',
  waitOutcome: 'timed_out', trackingCron: '', trackingZone: '', nextCheck: 0, deadline: 0 };
const event: RozTaskEvent = { id: 12, task: task.id, title: task.title, run: '', time: now, body: timeout.question, kind: 'question',
  interaction: { status: 'pending' }, artifacts: [], waitOutcome: 'timed_out', waitTimeoutActions: { revision: 4, timezone } };

beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(() => { vi.restoreAllMocks(); });

function render(view: React.ReactElement) {
  return mount(view, { wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider> });
}

it('shows waiting, retries, and a retained matched schedule without allowing edits after a hit', () => {
  const show = (data: RozDetail) => <MemoryRouter><TaskDetailView detail={data} refresh={vi.fn()} /></MemoryRouter>;
  const view = render(show(detail));
  expect(screen.getByText(/Wait-Once/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '立即检查' })).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  view.rerender(show({ ...detail, task: { ...task, sensorBound: true }, sensor: {
    config: { command: ['check'] }, failures: 2, alerted: true, probing: false, budgetBlocked: false, recent: [],
  } }));
  expect(screen.getByText(/未消耗等待机会/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '立即探测' })).toBeTruthy();
  view.rerender(show({ ...detail, task: { ...timeout, status: 'completed', displayStatus: 'completed',
    question: '', questionId: '', waitOutcome: 'matched' } }));
  expect(screen.getAllByText(/条件命中/).length).toBeGreaterThan(0);
  expect(screen.getByText(cron)).toBeTruthy();
  expect(screen.getByText(timezone)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /续等|延长截止|取消等待/ })).toBeNull();
});

it('shows the scheduled deadline and history outcome in list rows', () => {
  const command = { busy: false, error: '', clearError: vi.fn(), send: vi.fn() };
  render(<MemoryRouter>
    <TaskListRow command={command} task={task} group="scheduled" now={now} preview="" />
    <TaskListRow command={command} task={{ ...timeout, status: 'completed', displayStatus: 'completed', waitOutcome: 'matched' }}
      group="closed" now={now} preview="Done" />
  </MemoryRouter>);
  expect(screen.getAllByText(/Wait-Once/)).toHaveLength(2);
  expect(screen.getByText(/截止/)).toBeTruthy();
  expect(screen.getByText(/条件命中/)).toBeTruthy();
});

it.each(['detail', 'chat'])('uses revision-bound commands, not an executor reply, from the %s timeout view', async source => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const command = vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({ ...task, revision: 5 }));
  const refresh = vi.fn();
  render(<MemoryRouter>{source === 'chat' ? <>
    <NeedsInput items={[{ taskId: task.id, eventId: event.id, threadId: null, kind: 'question' }]} />
    <RozTaskEventCard event={event} onRefresh={refresh} />
  </> : <TaskDetailView detail={{ ...detail, task: timeout }} refresh={refresh} />}</MemoryRouter>);
  expect(screen.getAllByText(/截止超时/).length).toBeGreaterThan(0);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: source === 'chat' ? /明早/ : /续等/ }));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(command).toHaveBeenCalledWith(task.id, {
    action: 'reschedule', requestId: expect.any(String), revision: 4, timezone,
    deadline: source === 'chat' ? '2026-03-08T13:00:00.000Z' : '2026-03-08T06:30:00.000Z',
  });
  expect(screen.queryByRole('button', { name: /明早/ })).toBeNull();
});

it('ends directly from a timeout card and localizes all Wait-Once labels', async () => {
  await i18n.changeLanguage('en');
  const command = vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({}));
  render(<MemoryRouter><RozTaskEventCard event={event} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /Stop waiting/ }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /Stop waiting/ })).toBeNull());
  expect(command).toHaveBeenCalledWith(task.id, { action: 'stop', requestId: expect.any(String), revision: 4 });
  expect(Object.keys(rozLocales.en).sort()).toEqual(Object.keys(rozLocales['zh-CN']).sort());
  expect(JSON.stringify(rozLocales['zh-CN'])).not.toContain('一次性等待');
});
