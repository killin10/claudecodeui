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

const openFileInEditor = vi.hoisted(() => vi.fn());
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({ openFileInEditor }) }));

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
  it('omits the diff for a read-only delivery, even with an explicit empty file report', async () => {
    const view = await card({ artifacts: [], filesReported: 1, files: [], diffCandidate: 0 });
    expect(view.getByText('本次无文件交付')).toBeTruthy();
    expect(view.queryByRole('button', { name: '查看代码改动' })).toBeNull();
  });

  it('offers a diff for a managed worktree or changed commits without reported files', async () => {
    const diff = vi.spyOn(api.roz, 'taskDiff');
    const view = await card({ artifacts: [], files: [], diffCandidate: 1 });
    expect(view.getByRole('button', { name: '查看代码改动' })).toBeTruthy();
    expect(diff).not.toHaveBeenCalled();
  });

  it('uses the server candidate for in-repository files unless the task was deleted', async () => {
    const files: RozTaskEvent['files'] = [{ path: '/repo/file', change: 'modified' }];
    const view = await card({ files, diffCandidate: 1 });
    expect(view.getByRole('button', { name: '查看代码改动' })).toBeTruthy();
    view.unmount();
    const deleted = await card({ files, diffCandidate: 1, deleted: 1 });
    expect(deleted.queryByRole('button', { name: '查看代码改动' })).toBeNull();
  });

  it('opens delivery links in place and releases the reader for linked files, not blocked or web links', async () => {
    const body = '[浅色](file:///tmp/浅色.png) [blocked](data:text/plain,foo) [web](https://example.org)';
    vi.spyOn(api.roz, 'taskDetail').mockResolvedValue(Response.json({ artifacts: [{ ...artifact, body }] }));
    const view = await card({ body: '[打开交互原型](file:///tmp/demo.html) [unsafe](javascript:alert)' });
    expect(view.getByText('unsafe').tagName).toBe('SPAN');
    expect(fireEvent.click(view.getByText('打开交互原型'))).toBe(false);
    expect(openFileInEditor).toHaveBeenCalledWith('/tmp/demo.html', null);
    fireEvent.click(view.getByTitle(path));
    const panel = within(view.getByRole('dialog'));
    const blocked = await panel.findByText('blocked');
    expect(blocked.tagName).toBe('SPAN');
    fireEvent.click(blocked);
    expect(panel.getByText('web').getAttribute('target')).toBe('_blank');
    expect(fireEvent.click(panel.getByText('浅色'))).toBe(false);
    expect(openFileInEditor).toHaveBeenLastCalledWith('/tmp/浅色.png', null);
    expect(view.queryByRole('dialog')).toBeNull();
  });

  it('dismisses the modal on SPA navigation inside the reader', async () => {
    vi.spyOn(api.roz, 'taskDetail').mockResolvedValue(Response.json({ artifacts: [
      { ...artifact, body: '[任务](/roz/tasks/task)' },
    ] }));
    const view = await card();
    fireEvent.click(view.getByTitle(path));
    const link = await within(view.getByRole('dialog')).findByRole('link', { name: '任务' });
    // Stop jsdom's unsupported new-tab navigation after React handles the modified click.
    document.addEventListener('click', event => event.preventDefault(), { once: true });
    fireEvent.click(link, { ctrlKey: true });
    expect(view.queryByRole('dialog')).not.toBeNull();
    expect(fireEvent.click(link)).toBe(false);
    expect(view.queryByRole('dialog')).toBeNull();
  });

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

  it('keeps text and scrollable blocks in one centered column only inside the reader', async () => {
    const body = `正文\n\n- 要点\n\n> 摘要\n\n${markdown}`;
    vi.spyOn(api.roz, 'taskDetail').mockResolvedValue(Response.json({ artifacts: [{ ...artifact, body }] }));
    const view = await card({ body });
    const compact = view.getByText('正文').closest('.task-markdown');
    fireEvent.click(view.getByTitle(path));
    const reader = within(view.getByRole('article'));
    const column = (await reader.findByText('正文')).closest('.roz-artifact-document');
    expect(column?.classList.contains('mx-auto')).toBe(true);
    expect(column?.classList.contains('max-w-[52rem]')).toBe(true);
    for (const block of ['h1', 'ul', 'blockquote', 'pre.overflow-x-auto', '.overflow-x-auto > table']) {
      expect(column?.querySelector(block)).toBeTruthy();
    }
    expect(compact?.closest('.roz-artifact-document')).toBeNull();
    expect(compact?.classList.contains('prose-sm')).toBe(true);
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

  it('keeps inline tokens in reading paragraphs without constraining wide blocks to their measure', async () => {
    const view = await card({ body: '**结论** 见 `SessionInspector.tsx:85`\n\n' + markdown });
    const token = view.getByText('SessionInspector.tsx:85');
    const body = token.closest('.task-markdown');
    expect(token.matches('p > code')).toBe(true);
    expect(body?.querySelector('strong')?.textContent).toBe('结论');
    expect(body?.querySelector(':scope > pre.overflow-x-auto > code')?.textContent?.trim()).toBe('code');
    expect(body?.querySelector(':scope > .overflow-x-auto > table')).toBeTruthy();
  });

  it.each(['delivery', 'question', 'issue', 'progress'] as const)('uses a neutral %s surface around the quote body', async kind => {
    const view = await card({ kind });
    const quote = view.getByText('Conclusion').closest('[data-quote-body]');
    expect(quote?.closest('.bg-card')).toBeTruthy();
    expect(quote?.closest('[data-quote-ignore]')).toBeNull();
  });

  it('folds tall draft context but not the question, and reveals it for a quote jump', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(600);
    const question = 'Use this table?';
    const view = await card({ kind: 'question', question, body: '**Conclusion**\n\n| A |\n| - |\n| draft |\n\n' + question });
    const quote = view.getByText('draft').closest('[data-quote-body]');
    expect(quote?.getAttribute('data-quote-prefix')).toContain('#roz-event-12');
    expect(view.getByText(question).closest('[data-quote-body]')).toBe(quote);
    expect(view.getByText(question).closest('[style*="360px"]')).toBeNull();
    const button = view.getByRole('button', { name: '展开全文', expanded: false });
    expect(view.getByText('draft').closest('[style*="360px"]')).toBeTruthy();
    fireEvent.click(button);
    expect(view.getByText('draft').closest('[style*="360px"]')).toBeNull();
    fireEvent.click(button);
    fireEvent.click(view.getByText('Quote'));
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(view.getAllByText(question)).toHaveLength(1);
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
    const quote = view.container.querySelector<HTMLElement>('[data-quote-body]')!;
    expect(quote.style.maxHeight).toBe('360px');
    expect(quote.style.maskImage).toContain('linear-gradient');
    fireEvent.click(button);
    expect(quote.style.maxHeight).toBe('');
    expect(quote.style.maskImage).toBe('');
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
