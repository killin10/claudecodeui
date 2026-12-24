import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { ActiveTaskStrip } from '@/modules/roz/ActiveTaskStrip';
import { deriveRozOverview } from '@/modules/roz/hooks/useRozOverview';
import type { RozTask } from '@shared/roz';

vi.mock('react-i18next', async (original) => ({
  ...await original<Record<string, unknown>>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
const tasks = [{ id: 'task', title: 'Build', latestSessionId: 'native', status: 'running', provider: 'pi', model: 'model' }] as RozTask[];

function strip(rows: RozTask[], observe?: () => void, selected: string | null = null, close = vi.fn()) {
  const observation = createTaskObservation(new Map(rows.map(task => [task.id, task])), selected, observe);
  return <MemoryRouter><RozWorkspaceContext.Provider value={{
    observation, selected, close, toolbar: null, unread: false, panelKey: 'roz:', explicitOpen: false,
  }}><ActiveTaskStrip tasks={rows} /></RozWorkspaceContext.Provider></MemoryRouter>;
}

describe('active task strip', () => {
  it('preserves native links on small screens and occupies no space when empty', () => {
    const ui = render(strip(tasks));
    expect(ui.getByRole('link', { name: /Build/ }).getAttribute('href')).toBe('/session/native');
    ui.rerender(strip([]));
    expect(ui.queryByRole('region')).toBeNull();
  });

  it('opens the first observable running task before newer tasks and falls back to waiting', () => {
    const observe = vi.fn();
    const newer: RozTask[] = [
      { ...tasks[0], id: 'failed', status: 'failed', latestSessionId: 'failure', updated: 5 },
      { ...tasks[0], id: 'queued', status: 'queued', latestSessionId: 'queue', updated: 4 },
      { ...tasks[0], id: 'waiting', status: 'waiting', latestSessionId: 'reply', updated: 3 },
    ];
    const running = { ...tasks[0], updated: 1 };
    const rows = [...newer, { ...running, id: 'starting', latestSessionId: null, updated: 2 }, running];
    const ui = render(strip(deriveRozOverview(rows).stripTasks, observe));
    fireEvent.click(ui.getByRole('button', { name: 'splitOff' }));
    expect(observe).toHaveBeenCalledWith('native', running);

    ui.rerender(strip(deriveRozOverview(newer).stripTasks, observe));
    fireEvent.click(ui.getByRole('button', { name: 'splitOff' }));
    expect(observe).toHaveBeenLastCalledWith('reply', newer[2]);
  });

  it('targets the active review from both the pill and split button', () => {
    const observe = vi.fn();
    const task = { ...tasks[0], activeSessionRole: 'reviewer', latestReviewSessionId: 'review' } as const;
    const ui = render(strip([{ ...tasks[0], id: 'empty', title: 'Pending', latestSessionId: null }, task], observe));
    fireEvent.click(ui.getByRole('button', { name: /Build/ }));
    fireEvent.click(ui.getByRole('button', { name: 'splitOff' }));
    expect(observe.mock.calls).toEqual([['review', task], ['review', task]]);
  });

  it('selects and toggles the inspector without leaving the conversation', () => {
    const observe = vi.fn(), close = vi.fn();
    const ui = render(strip(tasks, observe, 'native', close));
    const pill = ui.getByRole('button', { name: /Build/ });
    expect(pill.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pill);
    expect(observe).toHaveBeenCalledWith('native', tasks[0]);
    fireEvent.click(ui.getByRole('button', { name: 'splitOn' }));
    expect(close).toHaveBeenCalledOnce();
  });
});
