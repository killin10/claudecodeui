import { fireEvent, render, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { NeedsInput } from '@/modules/roz/NeedsInput';
import { RozTaskEventCard, replaceRozTaskReplyPrefix } from '@/modules/roz/RozTaskEventCard';
import { api } from '@/shared/api';
import type { RozTaskEvent } from '@shared/roz';

vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
const zh = i18n.cloneInstance();
const event: RozTaskEvent = { id: 51, kind: 'delivery', task: 'task', title: 'Task', body: 'Done', time: 1, run: 'r',
  artifacts: [{ id: 'doc', title: 'Design', version: 1 }], diffCandidate: 1 };
const body = '## 范围\n\n选择 **内容** 并复制\n\n- 条目\n\n~~~\ncode\n~~~\n\n| A |\n|---|\n| 1 |';
const reply = vi.fn();
function card(task = event.task) {
  return render(<I18nextProvider i18n={zh}><MemoryRouter>
    <RozTaskEventCard event={{ ...event, task }} onReply={reply} />
  </MemoryRouter></I18nextProvider>);
}
beforeEach(async () => {
  await zh.changeLanguage('zh-CN');
  vi.spyOn(api.roz, 'taskDetail').mockImplementation(async () => Response.json({ artifacts: [{ id: 'doc', body }] }));
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); sessionStorage.clear(); localStorage.clear(); });

it('keeps native selection, dismisses on Escape and can revert a quote to its block', async () => {
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  const bold = await view.findByText('内容');
  expect(view.getAllByRole('button', { name: '添加批注' })).toHaveLength(5);
  const range = document.createRange();
  range.setStart(bold.previousSibling!, 0);
  range.setEnd(bold.firstChild!, 2);
  range.getBoundingClientRect = () => new DOMRect(120, 150, 60, 25);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.mouseUp(bold);
  expect(view.getByText('批注所选内容')).toBeTruthy();
  expect(selection.toString()).toBe('选择 内容');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(view.queryByText('批注所选内容')).toBeNull();
  fireEvent.mouseUp(bold);
  fireEvent.click(view.getByText('批注所选内容'));
  expect(view.getByText('选择 内容')).toBeTruthy();
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '说明一下' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('预览并填入回复框'));
  expect(view.baseElement.querySelector('dialog pre')?.textContent).toContain('范围\n\n> 选择 内容\n\n修改意见：说明一下');
  fireEvent.click(view.getByText('取消'));
  fireEvent.click(view.getByLabelText('编辑批注'));
  fireEvent.click(view.getByLabelText('清除引用'));
  expect(view.queryByText('选择 内容')).toBeNull();
  fireEvent.click(view.getByText('保存'));
  fireEvent.click(view.getByText('清空'));
  fireEvent.click(view.getByText('确认'));
  expect(view.getByText('已暂存 0 条批注')).toBeTruthy();
  expect(reply).not.toHaveBeenCalled();
});

it('mixes versioned notes and old/new lines, restores only this task, and fills only on confirmation', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockImplementation(async () => Response.json({ status: 'ok', repo: '/repo', branch: 'dev', files: [
    { path: 'src/a.ts', added: 1, removed: 1, patch: '@@ -9 +12 @@\n-old\n+new\n' },
  ] }));
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  const save = (text: string) => {
    fireEvent.change(view.getByLabelText('批注内容'), { target: { value: text } });
    fireEvent.click(view.getByText('暂存批注'));
  };
  fireEvent.click(view.getAllByLabelText('添加批注')[1]);
  save('clarify');
  fireEvent.click(view.getByLabelText('编辑批注'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: 'revised' } });
  fireEvent.click(view.getByText('保存'));
  fireEvent.click(within(view.getByRole('dialog')).getByText('代码改动'));
  fireEvent.click(await view.findByLabelText('添加批注 · −9'));
  save('obsolete');
  fireEvent.click(view.getByLabelText('添加批注 · +12'));
  save('rename');
  fireEvent.click(view.getAllByLabelText('删除批注')[0]);
  expect(view.getByText('已暂存 2 条批注')).toBeTruthy();
  view.unmount();
  const other = card('other');
  fireEvent.click(other.getByTitle('Design'));
  await other.findByText('内容');
  expect(other.queryByText('revised')).toBeNull();
  other.unmount();
  const restored = card();
  fireEvent.click(restored.getByTitle('Design'));
  await restored.findByText('revised');
  fireEvent.click(restored.getByText('预览并填入回复框'));
  expect(reply).not.toHaveBeenCalled();
  fireEvent.click(restored.getByText('填入回复框'));
  expect(reply).toHaveBeenCalledWith(51, 'Task', expect.stringContaining('`src/a.ts:12`'));
  const md = reply.mock.calls[0][2];
  expect(md).toMatch(/范围[\s\S]+revised[\s\S]+new[\s\S]+rename/);
  expect(md).not.toContain('obsolete');
  const value = replaceRozTaskReplyPrefix('existing', 51, 'Task', md);
  expect(value).toContain('#roz-event-51');
  expect(value).toContain('existing\n\n' + md);
  expect(replaceRozTaskReplyPrefix(value, 51, 'Task', md)).toBe(value);
});

it('preserves an in-progress block editor when the other card entry is clicked', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', repo: '/repo', files: [] }));
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  fireEvent.click(view.getAllByLabelText('添加批注')[0]);
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '还没写完' } });
  fireEvent.click(view.getByText('查看代码改动'));
  expect(view.getByDisplayValue('还没写完')).toBeTruthy();
});

it('labels fixed history and its cleaned worktree source without offering an unrelated commit', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', repo: '/main', worktree: '/gone',
    mode: 'cleaned_worktree', base: 'abc123456', head: 'def567890', files: [] }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  await view.findByText('abc1234..def5678');
  expect(view.getByText(/Worktree 已清理.*主仓/)).toBeTruthy();
  expect(view.queryByText(/查看最近一次提交/)).toBeNull();
});

it('switches a clean checkout to the latest commit for line comments and back', async () => {
  const request = vi.spyOn(api.roz, 'taskDiff').mockImplementation(async (_id, options) =>
    Response.json(options?.scope === 'last_commit'
      ? { status: 'ok', mode: 'last_commit', repo: '/repo', base: 'abc123456', head: 'def567890', files: [
        { path: 'file', added: 1, removed: 0, patch: '@@ -0,0 +1 @@\n+line\n' },
      ] } : { status: 'ok', mode: 'workspace', repo: '/repo', base: 'def567890', head: 'def567890', files: [] }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  await view.findByText('当前工作区已提交且干净（HEAD def5678）');
  fireEvent.click(view.getByRole('button', { name: /查看最近一次提交.*HEAD~1\.\.HEAD/ }));
  await view.findByText('abc1234..def5678');
  fireEvent.click(view.getByLabelText('添加批注 · +1'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: 'review' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('返回工作区'));
  await view.findByText(/当前工作区已提交且干净/);
  expect(view.getByText('已暂存 1 条批注')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(3);
});

it('can leave the latest commit view when the checkout only has its initial commit', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockImplementation(async (_id, options) => Response.json(options?.scope
    ? { status: 'no_parent', mode: 'last_commit', repo: '/repo', head: 'abcdef123', files: [] }
    : { status: 'ok', mode: 'workspace', repo: '/repo', base: 'abcdef123', head: 'abcdef123', files: [] }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  fireEvent.click(await view.findByText(/查看最近一次提交/));
  await view.findByText(/没有可供比较的父提交/);
  expect(view.queryByText(/当前工作区已提交且干净/)).toBeNull();
  fireEvent.click(view.getByText('返回工作区'));
  await view.findByText(/当前工作区已提交且干净/);
});

it('shows a cleaned worktree without line controls', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'worktree_cleaned', repo: '/main', worktree: '/gone', files: [] }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  await view.findByText('Worktree 已清理');
  expect(view.queryByLabelText(/添加批注/)).toBeNull();
});

it('hides empty needs, cycles in priority order and jumps to the owning conversation', () => {
  function Location() { const { hash, search } = useLocation(); return <output>{search + hash}</output>; }
  const view = render(<I18nextProvider i18n={zh}><MemoryRouter><Location /><NeedsInput items={[]} />
    <NeedsInput items={[
      { taskId: 'issue', kind: 'issue', threadId: null, eventId: 5 },
      { taskId: 'draft', kind: 'draft', threadId: 'side', eventId: 8 },
      { taskId: 'question', kind: 'question', threadId: null, eventId: 3 },
    ]} /></MemoryRouter></I18nextProvider>);
  expect(view.getAllByText('待你处理')).toHaveLength(1);
  fireEvent.click(view.getByText('下一条'));
  expect(view.getByText('?thread=side#roz-event-8')).toBeTruthy();
  fireEvent.click(view.getByText('下一条'));
  expect(view.getByText('#roz-event-3')).toBeTruthy();
  fireEvent.click(view.getByText('下一条'));
  expect(view.getByText('#roz-event-5')).toBeTruthy();
});
