import { fireEvent, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { TaskGroupChip } from '@/modules/roz/TaskGroupChip';
import { TaskSessionIdentity } from '@/modules/roz/TaskSessionControls';
import type { RozTask, RozTaskSessionContext } from '@shared/roz';

vi.mock('@/shared/context/WebSocketContext', () => ({ useOptionalWebSocket: () => null }));
vi.mock('@/shared/api', () => ({ api: { roz: {} } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const waiting = { id: 't1', title: 'Approve', provider: 'pi', model: 'test-model', status: 'waiting', latestSessionId: 'session1', questionEvent: 9 } as RozTask;

function group(tasks: RozTask[], label: string, observe?: () => void, selected: string | null = null, close = vi.fn()) {
  const observation = createTaskObservation(new Map(tasks.map(task => [task.id, task])), selected, observe);
  return <MemoryRouter><RozWorkspaceContext.Provider value={{
    observation, selected, close, toolbar: null, unread: false, panelKey: 'roz:', explicitOpen: false,
  }}><TaskGroupChip tasks={tasks} label={label} tone="" /></RozWorkspaceContext.Provider></MemoryRouter>;
}

describe('task headers', () => {
  it.each([
    ['reviewer', 'reviewerRole', 'executorRole', 'exec/1', '/session/exec%2F1'],
    ['executor', 'executorRole', 'reviewerRole', 'review', '/session/review'],
  ] as const)('marks the current %s segment and links only the other session', (role, current, other, otherSessionId, href) => {
    const context = { taskId: 't1', taskTitle: 'Review', provider: 'pi', model: 'model', role, otherSessionId,
      runNumber: 2, status: 'running', displayStatus: 'running', questionEvent: 9 } as RozTaskSessionContext;
    const ui = render(<MemoryRouter><TaskSessionIdentity context={context} refresh={vi.fn()} /></MemoryRouter>);
    const segments = within(ui.getByRole('group', { name: 'taskSession' }));
    expect(segments.getByText(current).getAttribute('aria-current')).toBe('page');
    expect(segments.getAllByRole('link')).toHaveLength(1);
    expect(segments.getByRole('link', { name: other }).getAttribute('href')).toBe(href);
    expect(ui.getByRole('link', { name: 'taskDetails' }).getAttribute('href')).toBe('/roz/tasks/t1');
    expect(ui.container.querySelector('a[href="/roz#roz-event-9"]')).toBeTruthy();
  });

  it('exposes the executor, metadata and run in the full-page identity', () => {
    const context = { taskId: 't1', taskTitle: 'Approve', provider: 'pi', model: 'test-model', cwd: '/fixture', role: 'executor', otherSessionId: null, runNumber: 3, displayStatus: 'running', status: 'running', runState: 'active' } as RozTaskSessionContext;
    const ui = render(<MemoryRouter><TaskSessionIdentity context={context} refresh={vi.fn()} /></MemoryRouter>);
    expect(ui.getByRole('img', { name: 'Pi' }).getAttribute('title')).toContain('/fixture');
    expect(ui.getByRole('heading', { name: 'Approve' })).toBeTruthy();
    expect(ui.queryByRole('group')).toBeNull();
    expect(ui.queryByText('executorRole')).toBeNull();
    expect(ui.getByText('runNumber')).toBeTruthy();
    expect(ui.getByRole('button', { name: 'chat:input.stop' })).toBeTruthy();
  });

  it('opens the group in place and dismisses on observe, Escape, toggle and outside click', () => {
    const observe = vi.fn();
    const task = { ...waiting, activeSessionRole: 'reviewer', latestReviewSessionId: 'review' } as const;
    const ui = render(group([task], 'Attention', observe));
    const chip = ui.getByRole('button', { name: 'Attention' });
    const open = () => fireEvent.click(chip);
    open();
    const list = within(ui.getByRole('dialog', { name: 'Attention' }));
    expect(list.getByRole('link', { name: 'taskDetails' }).getAttribute('href')).toBe('/roz/tasks/t1');
    expect(list.getByRole('link', { name: 'replyInChat' }).getAttribute('href')).toBe('/roz#roz-reply-9');
    fireEvent.click(list.getByRole('button', { name: 'inspectOnRight' }));
    expect(observe).toHaveBeenCalledWith('review', task);
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    open(); fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(chip);
    open(); open();
    expect(ui.queryByRole('dialog')).toBeNull();
    open(); fireEvent.pointerDown(document.body);
    expect(ui.queryByRole('dialog')).toBeNull();
    open(); fireEvent.focusIn(document.body);
    expect(ui.queryByRole('dialog')).toBeNull();
  });

  it('ignores transcript and panel scrolling but closes when the chip’s header scrolls', () => {
    const ui = render(<>
      <header>{group([waiting], 'Attention')}</header>
      <main />
      <aside />
    </>);
    fireEvent.click(ui.getByRole('button', { name: 'Attention' }));
    const panel = ui.getByRole('dialog');
    fireEvent.scroll(ui.getByRole('complementary'));
    fireEvent.scroll(ui.getByRole('main'));
    fireEvent.scroll(panel);
    expect(ui.queryByRole('dialog')).toBe(panel);

    fireEvent.scroll(ui.getByRole('banner'));
    expect(ui.queryByRole('dialog')).toBeNull();
  });

  it('closes the group on document or window scroll', () => {
    const ui = render(group([waiting], 'Attention'));
    const chip = ui.getByRole('button', { name: 'Attention' });
    for (const target of [document, window]) {
      fireEvent.click(chip);
      expect(ui.getByRole('dialog')).toBeTruthy();
      fireEvent.scroll(target);
      expect(ui.queryByRole('dialog')).toBeNull();
    }
  });

  it('toggles the selected task, switches to a live review and restores focus without bubbling', () => {
    const observe = vi.fn(), close = vi.fn(), bubble = vi.fn();
    const running = { ...waiting, status: 'running', questionEvent: null } as const;
    const review = { ...running, id: 't2', title: 'Review', latestSessionId: 'session2',
      activeSessionRole: 'reviewer', latestReviewSessionId: 'review' } as const;
    const queued = { ...running, id: 't3', title: 'Pending', status: 'queued', latestSessionId: null } as const;
    const ui = render(<div onClick={bubble}>{group([running, review, queued], 'Active', observe, 'session1', close)}</div>);
    const chip = ui.getByRole('button', { name: 'Active' });
    fireEvent.click(chip);
    bubble.mockClear();
    const list = within(ui.getByRole('dialog'));
    const selected = list.getByRole('button', { name: 'closeRightPane', description: 'Approve' });
    expect(selected.getAttribute('aria-pressed')).toBe('true');
    expect(list.getByRole('button', { name: 'inspectOnRight', description: 'Pending' }).hasAttribute('disabled')).toBe(true);
    expect(list.getAllByRole('link', { name: 'taskDetails' })).toHaveLength(3);
    fireEvent.click(selected);
    expect(close).toHaveBeenCalledOnce();
    expect(observe).not.toHaveBeenCalled();
    expect(bubble).not.toHaveBeenCalled();
    expect(ui.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(chip);

    fireEvent.click(chip);
    const other = ui.getByRole('button', { name: 'inspectOnRight', description: 'Review' });
    expect(other.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(other);
    expect(observe.mock.calls).toEqual([['review', review]]);
    expect(close).toHaveBeenCalledOnce();
    expect(ui.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(chip);
  });

  it('uses a native session link without an inspector, and keeps tasks without sessions actionable', () => {
    const ui = render(group([{ ...waiting, latestSessionId: null }, { ...waiting, id: 't2' }], 'Group'));
    fireEvent.click(ui.getByRole('button', { name: 'Group' }));
    const list = within(ui.getByRole('dialog'));
    expect(list.queryByRole('button')).toBeNull();
    expect(list.getByRole('link', { name: 'openSession' }).getAttribute('href')).toBe('/session/session1');
    expect(list.getAllByRole('link', { name: 'taskDetails' })).toHaveLength(2);
  });
});
