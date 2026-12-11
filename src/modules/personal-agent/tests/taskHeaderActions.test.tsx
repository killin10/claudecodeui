import { fireEvent, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { TaskGroupChip } from '@/modules/personal-agent/TaskGroupChip';
import { TaskSessionIdentity } from '@/modules/personal-agent/TaskSessionControls';
import type { AgentTask, AgentTaskSessionContext } from '@shared/personal-agent';

vi.mock('@/shared/context/WebSocketContext', () => ({ useOptionalWebSocket: () => null }));
vi.mock('@/shared/api', () => ({ api: { personalAgent: {} } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const waiting = { id: 't1', title: 'Approve', provider: 'pi', model: 'test-model', status: 'waiting', latestSessionId: 'session1', questionEvent: 9 } as AgentTask;

describe('task headers', () => {
  it('exposes the executor, metadata and run in the full-page identity', () => {
    const context = { taskId: 't1', taskTitle: 'Approve', provider: 'pi', model: 'test-model', cwd: '/fixture', runNumber: 3, displayStatus: 'running', status: 'running', runState: 'active' } as AgentTaskSessionContext;
    const ui = render(<MemoryRouter><TaskSessionIdentity context={context} refresh={vi.fn()} /></MemoryRouter>);
    expect(ui.getByRole('img', { name: 'Pi' }).getAttribute('title')).toContain('/fixture');
    expect(ui.getByRole('heading', { name: 'Approve' })).toBeTruthy();
    expect(ui.getByRole('button', { name: 'chat:input.stop' })).toBeTruthy();
  });

  it('opens the group in place and dismisses on observe, Escape, toggle and outside click', () => {
    const observe = vi.fn();
    const ui = render(<MemoryRouter><TaskGroupChip tasks={[waiting]} label="Attention" tone="" observe={observe} /></MemoryRouter>);
    const chip = ui.getByRole('button', { name: 'Attention' });
    const open = () => fireEvent.click(chip);
    open();
    const list = within(ui.getByRole('dialog', { name: 'Attention' }));
    expect(list.getByRole('link', { name: 'taskDetails' }).getAttribute('href')).toBe('/assistant/tasks/t1');
    expect(list.getByRole('link', { name: 'replyInChat' }).getAttribute('href')).toBe('/assistant#assistant-reply-9');
    fireEvent.click(list.getByRole('button', { name: 'observe' }));
    expect(observe).toHaveBeenCalledWith('session1');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    open(); fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(chip);
    open(); open();
    expect(ui.queryByRole('dialog')).toBeNull();
    open(); fireEvent.pointerDown(document.body);
    expect(ui.queryByRole('dialog')).toBeNull();
  });

  it('uses a native session link without an inspector, and keeps tasks without sessions actionable', () => {
    const ui = render(<MemoryRouter><TaskGroupChip tasks={[{ ...waiting, latestSessionId: null }, { ...waiting, id: 't2' }]} label="Group" tone="" /></MemoryRouter>);
    fireEvent.click(ui.getByRole('button', { name: 'Group' }));
    const list = within(ui.getByRole('dialog'));
    expect(list.getAllByRole('link', { name: 'viewSession' })).toHaveLength(1);
    expect(list.getAllByRole('link', { name: 'taskDetails' })).toHaveLength(2);
  });
});
