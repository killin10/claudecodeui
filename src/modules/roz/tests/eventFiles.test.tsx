import { fireEvent, render, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { copyTextToClipboard } from '@/shared/utils';
import type { RozOutputFile, RozTaskEvent } from '@shared/roz';

vi.mock('@/shared/utils', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  copyTextToClipboard: vi.fn(),
}));

async function renderFiles(files: RozOutputFile[], diffCandidate?: number) {
  const zh = i18n.cloneInstance();
  await zh.changeLanguage('zh-CN');
  const open = vi.fn();
  const event: RozTaskEvent = {
    id: 1, task: 'fixture', run: 'run-1', title: 'Task', kind: 'delivery', body: '', time: 1,
    files, diffCandidate, artifacts: [{ id: 'a', title: 'Artifact', path: '/tmp/artifact' }],
  };
  return { open, ...render(<I18nextProvider i18n={zh}><MemoryRouter>
    <RozTaskEventCard event={event} onFileOpen={open} onReply={vi.fn()} />
  </MemoryRouter></I18nextProvider>) };
}

describe('delivered files disclosure', () => {
  it('summarizes both change kinds, toggles only files, and acts on the original paths', async () => {
    const path = '/tmp/project/shared-old/cs.json';
    const view = await renderFiles([{ path, change: 'created' }, { path: '/tmp/project/shared/en.json', change: 'modified' }]);
    const toggle = view.getByRole('button', { name: '变更文件 (2) · 新建 1 / 修改 1', expanded: false });
    expect(view.queryByTitle(path)).toBeNull();
    expect(view.getByText('Artifact')).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const file = view.getByRole('button', { name: 'shared-old/cs.json' });
    expect(file.title).toBe(path);
    fireEvent.click(file);
    fireEvent.click(within(file.parentElement!).getByRole('button', { name: /复制/ }));
    expect(view.open).toHaveBeenCalledWith(path);
    expect(copyTextToClipboard).toHaveBeenCalledWith(path);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(view.queryByTitle(path)).toBeNull();
    expect(view.getByText('Artifact')).toBeTruthy();
  });

  it.each([
    [['/a/b/c/d/file.ts'], ['c/d/file.ts']],
    [['/repo/src/a.ts', '/repo/src/b.ts'], ['a.ts', 'b.ts']],
    [['/one/file.ts', '/two/file.ts'], ['/one/file.ts', '/two/file.ts']],
  ])('displays unambiguous labels for %j', async (paths, labels) => {
    const view = await renderFiles(paths.map(path => ({ path, change: 'modified' })));
    fireEvent.click(view.getByRole('button', { name: `变更文件 (${paths.length}) · 修改 ${paths.length}` }));
    labels.forEach((name, i) => expect(view.getByRole('button', { name }).title).toBe(paths[i]));
  });

  it('marks retired files without linking to a replacement checkout', async () => {
    const view = await renderFiles([{ path: '/old', change: 'modified', unavailable: 'Worktree 已清理' }]);
    fireEvent.click(view.getByRole('button', { expanded: false }));
    expect(view.getByText('Worktree 已清理')).toBeTruthy();
    expect(view.getByTitle('/old').closest('button')).toBeNull();
  });

  it.each([0, undefined])('keeps an external preview accessible without inferring a Git diff (%s)', async candidate => {
    const path = '/home/user/.cloudcli/roz-data/previews/preview.html';
    const view = await renderFiles([{ path, change: 'created' }], candidate);
    expect(view.queryByRole('button', { name: '查看代码改动' })).toBeNull();
    fireEvent.click(view.getByRole('button', { expanded: false }));
    fireEvent.click(view.getByTitle(path));
    expect(view.open).toHaveBeenCalledWith(path);
  });

  it('omits the summary for an empty file list', async () => {
    const view = await renderFiles([]);
    expect(view.queryByRole('button', { expanded: false })).toBeNull();
  });
});
