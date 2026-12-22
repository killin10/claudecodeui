import { fireEvent, render, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';
import type { RozTaskEvent } from '@shared/roz';

vi.mock('@/shared/utils', async load => ({
  ...(await load<Record<string, unknown>>()),
  copyTextToClipboard: vi.fn(async () => true),
}));

const path = '/Users/example/.cloudcli-roz/artifacts/task-uuid/2.md';
const artifact = { id: 'a2', version: 2, title: 'Findings', path };
const markdown = '# Results\n\n|A|B|\n|-|-|\n|1|2|\n\n~~~\ncode\n~~~\n\n[unsafe](javascript:alert) <img src="/bad">';

async function card(overrides: Partial<RozTaskEvent> = {}) {
  const zh = i18n.cloneInstance();
  await zh.changeLanguage('zh-CN');
  const open = vi.fn();
  const event: RozTaskEvent = {
    id: 12, task: 'task', run: 'r', title: 'Task', kind: 'delivery', time: 1, body: '**Conclusion**',
    artifacts: [artifact], ...overrides,
  };
  return { open, ...render(<I18nextProvider i18n={zh}><MemoryRouter>
    <Link to="/roz#roz-event-12" state={{ rozQuote: 'Conclusion' }}>Quote</Link>
    <RozTaskEventCard event={event} onFileOpen={open} onReply={vi.fn()} />
  </MemoryRouter></I18nextProvider>) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('Roz artifact reader', () => {
  it('keeps paths out of the text, loads on demand, copies the selected Markdown and opens its file only on request', async () => {
    const detail = vi.spyOn(api.roz, 'taskDetail').mockResolvedValue(Response.json({ artifacts: [
      { id: 'other', body: 'Wrong version' }, { ...artifact, body: markdown },
    ] }));
    const view = await card();
    expect(view.container.textContent).not.toContain(path);
    expect(view.getByText('v2')).toBeTruthy();
    expect(detail).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: '复制路径' }));
    expect(copyTextToClipboard).toHaveBeenCalledWith(path);
    fireEvent.click(view.getByTitle(path));
    expect(view.open).not.toHaveBeenCalled();
    const dialog = view.getByRole('dialog', { name: /Findings/ });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const panel = within(dialog);
    expect(panel.getByRole('status')).toBeTruthy();
    expect(panel.getByRole('button', { name: '复制正文' }).hasAttribute('disabled')).toBe(true);
    await panel.findByRole('heading', { name: 'Results' });
    expect(detail.mock.calls[0][0]).toBe('task');
    expect(panel.getByRole('table').parentElement?.classList.contains('overflow-x-auto')).toBe(true);
    expect(dialog.querySelector('pre')?.classList.contains('overflow-x-auto')).toBe(true);
    expect(dialog.querySelector('img, [href^="javascript:"]')).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: '复制正文' }));
    expect(copyTextToClipboard).toHaveBeenLastCalledWith(markdown);
    await panel.findByRole('status');
    fireEvent.click(panel.getByRole('button', { name: '在编辑器打开' }));
    expect(view.open).toHaveBeenCalledWith(path);
    expect(view.queryByRole('dialog')).toBeNull();
  });

  it('handles missing and failed reads without paths, and closes by Escape, backdrop and button', async () => {
    const detail = vi.spyOn(api.roz, 'taskDetail')
      .mockRejectedValueOnce(new Error(path))
      .mockResolvedValueOnce(Response.json({ artifacts: [] }))
      .mockResolvedValueOnce(Response.json({ artifacts: [{ ...artifact, body: markdown }] }));
    const view = await card({ artifacts: [{ id: artifact.id, title: artifact.title }] });
    const trigger = view.getByText('Findings');
    fireEvent.click(trigger);
    expect((await view.findByRole('alert')).textContent).not.toContain(path);
    expect(view.queryByRole('button', { name: '在编辑器打开' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(view.queryByRole('dialog')).toBeNull();
    fireEvent.click(trigger);
    await view.findByRole('alert');
    fireEvent.click(view.getByRole('dialog').previousElementSibling!);
    expect(view.queryByRole('dialog')).toBeNull();
    fireEvent.click(trigger);
    await view.findByText('Results');
    fireEvent.click(view.getByRole('button', { name: '关闭' }));
    expect(view.queryByRole('dialog')).toBeNull();
    expect(detail).toHaveBeenCalledTimes(3);
  });

  it('cancels a pending read on close, and keeps retained files accessible after task deletion', async () => {
    const detail = vi.spyOn(api.roz, 'taskDetail').mockReturnValue(new Promise<Response>(() => {}));
    const view = await card();
    fireEvent.click(view.getByTitle(path));
    expect(view.getByRole('status')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(detail.mock.calls[0][1]?.signal?.aborted).toBe(true);
    view.unmount();

    const deleted = await card({ deleted: 1 });
    fireEvent.click(deleted.getByTitle(path));
    expect(detail).toHaveBeenCalledTimes(1);
    expect(deleted.getByRole('alert').textContent).toContain('任务已删除');
    fireEvent.click(deleted.getByRole('button', { name: '在编辑器打开' }));
    expect(deleted.open).toHaveBeenCalledWith(path);
  });

  it('folds only tall deliveries and reveals quoted passages without excluding the body from selection', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(360);
    const short = await card();
    expect(short.queryByText('展开全文')).toBeNull();
    short.unmount();
    height.mockReturnValue(361);
    const question = await card({ kind: 'question' });
    expect(question.queryByText('展开全文')).toBeNull();
    question.unmount();
    const view = await card();
    const button = view.getByRole('button', { name: '展开全文', expanded: false });
    expect(button.closest('[data-quote-ignore]')).toBeTruthy();
    fireEvent.click(button);
    expect(view.getByRole('button', { name: '收起', expanded: true })).toBeTruthy();
    const text = view.getByText('Conclusion');
    expect(text.closest('[data-quote-ignore]')).toBeNull();
    expect(text.closest('[data-quote-body]')?.getAttribute('data-quote-prefix')).toContain('#roz-event-12');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(view.getByText('Quote'));
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });
});
