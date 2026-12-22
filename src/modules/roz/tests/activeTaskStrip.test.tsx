import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { ActiveTaskStrip } from '@/modules/roz/ActiveTaskStrip';
import type { RozTask } from '@shared/roz';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const tasks = [{ id: 'task', title: 'Build', latestSessionId: 'native', status: 'running', provider: 'pi', model: 'model' }] as RozTask[];

describe('active task strip', () => {
  it('preserves native links on small screens and occupies no space when empty', () => {
    const ui = render(<MemoryRouter><ActiveTaskStrip tasks={tasks} /></MemoryRouter>);
    expect(ui.getByRole('link', { name: /Build/ }).getAttribute('href')).toBe('/session/native');
    ui.rerender(<MemoryRouter><ActiveTaskStrip tasks={[]} /></MemoryRouter>);
    expect(ui.queryByRole('region')).toBeNull();
  });
  it('targets the active review from both the pill and split button', () => {
    const observe = vi.fn();
    const ui = render(<MemoryRouter><ActiveTaskStrip onObserve={observe}
      tasks={[{ ...tasks[0], activeSessionRole: 'reviewer', latestReviewSessionId: 'review' }]} /></MemoryRouter>);
    fireEvent.click(ui.getByRole('button', { name: /Build/ }));
    fireEvent.click(ui.getByRole('button', { name: 'splitOff' }));
    expect(observe.mock.calls).toEqual([['review'], ['review']]);
  });

  it('selects and toggles the inspector without leaving the conversation', () => {
    const observe = vi.fn(), close = vi.fn();
    const ui = render(<MemoryRouter><ActiveTaskStrip tasks={tasks} selected="native" onObserve={observe} onClose={close} /></MemoryRouter>);
    const pill = ui.getByRole('button', { name: /Build/ });
    expect(pill.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pill);
    expect(observe).toHaveBeenCalledWith('native');
    fireEvent.click(ui.getByRole('button', { name: 'splitOn' }));
    expect(close).toHaveBeenCalledOnce();
  });
});
