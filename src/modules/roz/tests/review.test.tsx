import { act, fireEvent, render, within } from '@testing-library/react';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { RozReviewPage } from '@/modules/roz/RozReviewPage';
import { NeedsInput } from '@/modules/roz/NeedsInput';
import { RozTaskEventCard, replaceRozTaskReplyPrefix } from '@/modules/roz/RozTaskEventCard';
import { api } from '@/shared/api';
import * as utils from '@/shared/utils';
import type { RozTaskEvent } from '@shared/roz';

vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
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

function SplitCard() {
  // Mirror the workspace's portal target and single active card.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // Opening a card creates the slot before its content can mount.
  const [id, select] = useState<string>();
  return <RozWorkspaceContext.Provider value={{ toolbar: null, selected: null, unread: false,
    panelKey: 'main', explicitOpen: false, close: vi.fn(), review: { slot, id, select } }}>
    <RozTaskEventCard event={event} onReply={reply} />
    {id && <aside ref={setSlot} />}
  </RozWorkspaceContext.Provider>;
}

it('keeps the selection action in viewport coordinates and only portals into the expanded dialog', async () => {
  const view = render(<I18nextProvider i18n={zh}><MemoryRouter><SplitCard /></MemoryRouter></I18nextProvider>);
  fireEvent.click(view.getByTitle('Design'));
  const bold = await view.findByText('内容');
  const checkAction = (parent: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(bold);
    range.getBoundingClientRect = () => new DOMRect(620, 150, 60, 25);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(bold);
    const button = view.getByText('批注所选内容');
    expect(button.parentElement === parent).toBe(true);
    expect([button.style.left, button.style.top]).toEqual(['620px', '110px']);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(view.queryByText('批注所选内容')).toBeNull();
  };
  checkAction(document.body);
  fireEvent.click(view.getByTitle('全页展开'));
  checkAction(view.getByRole('dialog'));
  expect(view.getByTitle('恢复侧栏')).toBeTruthy();
  fireEvent.click(view.getByTitle('恢复侧栏'));
  checkAction(document.body);
});

it('ignores a click retargeted to the dialog after dragging text onto its backdrop', async () => {
  const view = render(<I18nextProvider i18n={zh}><MemoryRouter><SplitCard /></MemoryRouter></I18nextProvider>);
  fireEvent.click(view.getByTitle('Design'));
  const bold = await view.findByText('内容');
  fireEvent.click(view.getByTitle('全页展开'));
  const dialog = view.getByRole('dialog');
  fireEvent.pointerDown(bold);
  fireEvent.pointerUp(dialog);
  fireEvent.click(dialog);
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  fireEvent.pointerDown(dialog);
  fireEvent.pointerUp(dialog);
  fireEvent.click(dialog);
  expect(dialog.getAttribute('aria-modal')).toBe('false');
});

it('expands the workspace in place, preserves drafts and the selected patch, and only fills on confirmation', async () => {
  const diff = vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', repo: '/repo', files: [
    { path: 'a.ts', added: 1, removed: 0, patch: '@@ -0,0 +1 @@\n+first' },
    { path: 'b.ts', added: 1, removed: 0, patch: '@@ -0,0 +2 @@\n+second' },
  ] }));
  const view = render(<I18nextProvider i18n={zh}><MemoryRouter><SplitCard /></MemoryRouter></I18nextProvider>);
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  const article = view.getByRole('article');
  article.scrollTop = 230;
  // Reflow moves the visible block up by 80px in the wider layout.
  const table = view.getByRole('table').parentElement!;
  // Simulate a browser clamping the table to its new right edge on expansion.
  let left = 320;
  Object.defineProperty(table, 'scrollLeft', {
    get: () => { if (article.closest('[aria-modal="true"]')) left = 0; return left; },
    set: (value: number) => { left = value; },
  });
  const block = article.querySelector('.roz-review-block')!;
  vi.spyOn(block, 'getBoundingClientRect').mockImplementation(() =>
    new DOMRect(0, (article.closest('[aria-modal="true"]') ? 150 : 230) - article.scrollTop, 300, 50));
  fireEvent.click(view.getByTitle('全页展开'));
  expect(view.getByRole('dialog', { name: 'Design' }).contains(article)).toBe(true);
  expect(article.scrollTop).toBe(150);
  expect(table.scrollLeft).toBe(0);
  fireEvent.click(view.getAllByLabelText('添加批注')[1]);
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '补充背景' } });
  fireEvent.click(view.getByTitle('恢复侧栏'));
  expect(view.getByRole('article')).toBe(article);
  expect(article.scrollTop).toBe(230);
  expect(table.scrollLeft).toBe(320);
  expect(view.getByDisplayValue('补充背景')).toBeTruthy();
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByTitle('全页展开'));
  fireEvent.click(view.getByText('代码改动'));
  fireEvent.click(await view.findByTitle('b.ts'));
  const split = view.getByTitle('b.ts').closest('.roz-review-expanded .roz-diff-body')!;
  expect(split.querySelector(':scope > .roz-diff-files')).toBeTruthy();
  expect(split.querySelector(':scope > .roz-diff-patch')?.textContent).toContain('second');
  const link = view.getByRole('link', { name: '新标签页打开' });
  expect(link.getAttribute('href')).toBe('/roz/tasks/task/review?tab=diff&artifactId=doc&file=b.ts');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(view.getByRole('dialog').getAttribute('aria-modal')).toBe('false');
  expect(view.getByTitle('b.ts').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(view.getByTitle('全页展开'));
  fireEvent.click(view.getByLabelText('添加批注 · +2'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '修改命名' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('预览并填入回复框'));
  expect(reply).not.toHaveBeenCalled();
  fireEvent.click(view.getByText('填入回复框'));
  expect(view.queryByRole('complementary')).toBeNull();
  expect(reply).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledWith(51, 'Task', expect.stringMatching(/补充背景[\s\S]+b.ts:2[\s\S]+修改命名/));
  expect(diff).toHaveBeenCalledTimes(1);
});

it('restores the standalone drawer before dismissing it on Escape or backdrop click', async () => {
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  const drawer = view.getByRole('dialog');
  for (const dismiss of [() => fireEvent.keyDown(document, { key: 'Escape' }), () => fireEvent.click(drawer.previousElementSibling!)]) {
    fireEvent.click(view.getByLabelText('全页展开'));
    expect(view.getByLabelText('恢复侧栏')).toBeTruthy();
    dismiss();
    expect(view.getByRole('dialog')).toBe(drawer);
  }
  fireEvent.click(drawer.previousElementSibling!);
  expect(view.queryByRole('dialog')).toBeNull();
  expect(api.roz.taskDetail).toHaveBeenCalledTimes(1);
});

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
  expect(view.baseElement.querySelector('dialog pre')?.textContent).toContain('范围\n\n> 选择 内容\n\n**修改意见**：说明一下');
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

it('fences a removed, indented diff line without turning it into a quoted list', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', files: [
    { path: 'src/Config.java', added: 0, removed: 1, patch: '@@ -9 +8,0 @@\n-     @Value("${timeout}")' },
  ] }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  fireEvent.click(await view.findByLabelText('添加批注 · −9'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '保留默认值' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('预览并填入回复框'));
  const markdown = view.baseElement.querySelector('dialog pre')?.textContent;
  expect(markdown).toBe([
    '**评审反馈**', '**1.** `src/Config.java:9`', '```java\n@Value("${timeout}")\n```', '**修改意见**：保留默认值',
  ].join('\n\n'));
});

it('keeps saved snippets literal and artifact text in a single flat quote', async () => {
  const sources = [
    { path: 'View.TSX', line: 4, code: '+    if (ok) {\n+      log("```");\n+    }' },
    { path: 'unknown.xyz', line: 2, code: ' ---flag' },
    { title: 'Design', section: '范围', excerpt: '    - alpha\n* beta\n1. gamma\n    delta\n> nested' },
  ];
  localStorage.setItem('roz:notes:v1::task', JSON.stringify(sources.map((source, i) => ({
    id: String(i), anchor: String(i), source, body: '修改 ' + i,
  }))));
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  fireEvent.click(view.getByText('预览并填入回复框'));
  fireEvent.click(view.getByText('填入回复框'));
  const md = reply.mock.calls[0][2];
  expect(md).toContain('````ts\nif (ok) {\n  log("```");\n}\n````');
  expect(md).toContain('**2.** `unknown.xyz:2`\n\n```\n---flag\n```');
  expect(md).toContain('**3.** Design · 范围');
  const { container } = render(<ReactMarkdown remarkPlugins={[remarkGfm]}>{md}</ReactMarkdown>);
  expect(container.querySelectorAll('blockquote')).toHaveLength(1);
  expect(container.querySelector('blockquote')?.textContent?.trim()).toBe('- alpha\n* beta\n1. gamma\ndelta\n> nested');
  expect(container.querySelector('h2,h3,ul,ol,blockquote pre')).toBeNull();
  expect(container.querySelectorAll('pre')).toHaveLength(2);
});

it('retains the preview on a failed fill and clears saved notes only after retry succeeds', async () => {
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  fireEvent.click(view.getAllByLabelText('添加批注')[1]);
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: '重试后清空' } });
  fireEvent.click(view.getByText('暂存批注'));
  const key = 'roz:notes:v1::task';
  const saved = localStorage.getItem(key);
  expect(saved).toContain('重试后清空');
  fireEvent.click(view.getByText('预览并填入回复框'));
  reply.mockReturnValueOnce(false);
  fireEvent.click(view.getByText('填入回复框'));
  expect(view.getByRole('alert', { hidden: true })).toBeTruthy();
  expect(localStorage.getItem(key)).toBe(saved);
  fireEvent.click(view.getByText('填入回复框'));
  expect(reply.mock.calls[1]).toEqual(reply.mock.calls[0]);
  expect(localStorage.getItem(key)).toBeNull();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  expect(view.getByText('已暂存 0 条批注')).toBeTruthy();
});

it('leaves modified Enter and IME confirmation to the editor until plain Enter saves the note', async () => {
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  fireEvent.click((await view.findAllByLabelText('添加批注'))[1]);
  const editor = view.getByLabelText('批注内容');
  fireEvent.change(editor, { target: { value: '第一行' } });
  // jsdom does not insert a newline. An uncancelled keydown lets the browser do it.
  for (const keys of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true },
    { isComposing: true }, { keyCode: 229 }]) {
    expect(fireEvent.keyDown(editor, { key: 'Enter', ...keys })).toBe(true);
    expect(view.getByLabelText('批注内容')).toBe(editor);
  }
  fireEvent.change(editor, { target: { value: '第一行\n第二行' } });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  fireEvent.compositionEnd(editor);
  expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(true);
  clock.mockReturnValue(200);
  expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(false);
  expect(view.queryByLabelText('批注内容')).toBeNull();
  expect(view.getByText('第一行 第二行').textContent).toBe('第一行\n第二行');
  expect(reply).not.toHaveBeenCalled();
});

it('keeps blank notes open on Enter and cancels only the editor on Escape', async () => {
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  fireEvent.click((await view.findAllByLabelText('添加批注'))[1]);
  const editor = view.getByLabelText('批注内容');
  for (const value of ['', '  \n ']) {
    fireEvent.change(editor, { target: { value } });
    expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(false);
    expect(view.getByLabelText('批注内容')).toBe(editor);
  }
  fireEvent.change(editor, { target: { value: '放弃这条批注' } });
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(view.queryByLabelText('批注内容')).toBeNull();
  expect(view.getByText('已暂存 0 条批注')).toBeTruthy();
});

it('mixes versioned notes and old/new lines, restores only this task, and fills only on confirmation', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockImplementation(async () => Response.json({ status: 'ok', repo: '/repo', branch: 'dev', files: [
    { path: 'src/a.ts', added: 1, removed: 1, patch: '@@ -9 +12 @@\n-old\n+new\n' },
  ] }));
  const view = card();
  fireEvent.click(view.getByTitle('Design'));
  await view.findByText('内容');
  const save = (text: string) => {
    const editor = view.getByLabelText('批注内容');
    fireEvent.change(editor, { target: { value: text } });
    expect(fireEvent.keyDown(editor, { key: 'Enter' })).toBe(false);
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
  expect(md).toContain('**修改意见**：revised\n\n**2.** `src/a.ts:12`\n\n```ts\nnew\n```\n\n**修改意见**：rename');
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

function reviewRoute(query: string) {
  function Location() {
    const { pathname, search, state } = useLocation();
    return <output data-testid="location">{pathname + search + (state?.reviewToken ?? '')}</output>;
  }
  return render(<I18nextProvider i18n={zh}><MemoryRouter initialEntries={['/roz/tasks/task/review?' + query]}>
    <Location /><Routes>
      <Route path="/roz/tasks/:taskId/review" element={<RozReviewPage />} />
      <Route path="/roz" element={<div>chat</div>} />
    </Routes>
  </MemoryRouter></I18nextProvider>);
}

const contextLines = Array.from({ length: 120 }, (_, index) => `line-${index + 1}`);
const contextFile = { path: 'src/a.ts', added: 1, removed: 1, patch: [
  '@@ -26,7 +26,8 @@', ' line-26', ' line-27', ' line-28', '+line-29', ' line-30', ' line-31', ' line-32', ' line-33',
  '@@ -86,8 +87,7 @@', ' line-87', ' line-88', ' line-89', ' line-90', '-removed', ' line-91', ' line-92', ' line-93', '',
].join('\n') };

it('lazily expands both edges of gaps, caches the file and anchors notes to new line numbers', async () => {
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', files: [contextFile] }));
  const read = vi.spyOn(api.roz, 'taskDiffFile').mockResolvedValue(Response.json({ lines: contextLines }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  await view.findByText('line-26');
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(view.getAllByText('向上展开 20 行')[0]);
  await view.findByText('line-6');
  expect(view.queryByText('line-5')).toBeNull();
  fireEvent.click(view.getByText('展开 5 行'));
  expect(view.getByText('line-1')).toBeTruthy();
  fireEvent.click(view.getAllByText('向下展开 20 行')[0]);
  expect(view.getByText('line-53')).toBeTruthy();
  expect(view.queryByText('line-54')).toBeNull();
  fireEvent.click(view.getByText('向上展开 20 行'));
  expect(view.getByText('line-67')).toBeTruthy();
  fireEvent.click(view.getByText('展开 13 行'));
  fireEvent.click(view.getByText('向下展开 20 行'));
  expect(view.getByText('line-113')).toBeTruthy();
  expect(view.getByText('展开 7 行')).toBeTruthy();
  const row = view.getByText('line-54').closest('.roz-diff-line')!;
  expect(Array.from(row.querySelectorAll('span'), span => span.textContent)).toEqual(['53', '54', ' ']);
  fireEvent.click(within(row as HTMLElement).getByText('54'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: 'context note' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('展开全文'));
  expect(view.getByText('line-120')).toBeTruthy();
  expect(view.getByLabelText('添加批注 · +29')).toBeTruthy();
  expect(view.getByLabelText('添加批注 · −90')).toBeTruthy();
  expect(view.getByText('line-100').closest('.roz-diff-line')?.textContent).toContain('100100');
  fireEvent.click(view.getByText('仅看改动'));
  expect(view.queryByText('line-54')).toBeNull();
  fireEvent.click(view.getByText('展开全文'));
  expect(view.getByText('context note')).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByText('预览并填入回复框'));
  expect(view.getByText(/src\/a.ts:54/).textContent).toContain('line-54');
});

it('offers the exact short tail on first paint, excludes EOF and never fabricates truncated context', async () => {
  const files = [{ ...contextFile, newLines: 96 }, { ...contextFile, path: 'end', newLines: 93 },
    { path: 'new', patch: '@@ -0,0 +1 @@\n+first\n', added: 1, removed: 0 }];
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', files }));
  const read = vi.spyOn(api.roz, 'taskDiffFile').mockResolvedValueOnce(Response.json({ lines: contextLines.slice(0, 96) }))
    .mockResolvedValueOnce(Response.json({ lines: contextLines.slice(0, 40), truncated: true }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  fireEvent.click(await view.findByText('展开 3 行'));
  await view.findByText('line-96');
  expect(view.queryByText('line-97')).toBeNull();
  fireEvent.click(view.getByTitle('end'));
  expect(view.getAllByText('向下展开 20 行')).toHaveLength(1);
  fireEvent.click(view.getByText('展开全文'));
  await view.findByText(/文件过大/);
  expect(view.getByText('line-40')).toBeTruthy();
  expect(view.queryByText('line-41')).toBeNull();
  expect(view.getByText('line-93')).toBeTruthy();
  fireEvent.click(view.getByTitle('new'));
  expect(view.queryByText('展开全文')).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([20, 40])('does not expand upward from a truncated prefix of %i lines instead of the hunk', async count => {
  const file = { path: 'large.ts', added: 1, removed: 1, patch: '@@ -87,2 +87,2 @@\n line-87\n-old\n+line-88\n' };
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', files: [file] }));
  const read = vi.spyOn(api.roz, 'taskDiffFile').mockResolvedValue(Response.json({ lines: contextLines.slice(0, count), truncated: true }));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  fireEvent.click(await view.findByText('向上展开 20 行'));
  await view.findByText(/文件过大/);
  expect(view.queryByText(`line-${count}`)).toBeNull();
  expect(view.queryByText('向上展开 20 行')).toBeNull();
  expect(view.getByText('展开全文')).toBeTruthy();
  fireEvent.click(view.getByText(count === 20 ? '展开 20 行' : '向下展开 20 行'));
  expect(view.getByText('line-1')).toBeTruthy();
  expect(view.getByText('line-20')).toBeTruthy();
  expect(view.queryByText('line-21')).toBeNull();
  expect(view.getByText('@@ -87,2 +87,2 @@')).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
});

it('refuses to annotate a changed working copy and aborts the retry on file switch', async () => {
  const files = [{ ...contextFile, newLines: 120 }, { ...contextFile, path: 'other' }];
  vi.spyOn(api.roz, 'taskDiff').mockResolvedValue(Response.json({ status: 'ok', files }));
  const read = vi.spyOn(api.roz, 'taskDiffFile').mockResolvedValueOnce(Response.json({ lines: [...contextLines, 'appended'] }))
    .mockImplementationOnce(() => new Promise(() => {}));
  const view = card();
  fireEvent.click(view.getByText('查看代码改动'));
  fireEvent.click(await view.findByText('展开全文'));
  await view.findByText(/无法加载上下文/);
  expect(view.queryByText('line-1')).toBeNull();
  fireEvent.click(view.getByText('展开全文'));
  fireEvent.click(view.getByTitle('other'));
  expect(read.mock.calls[1][2]?.signal?.aborted).toBe(true);
  expect(view.queryByText(/无法加载上下文/)).toBeNull();
});

it('keeps the patch after a failed read and isolates standalone file and scope changes', async () => {
  vi.mocked(api.roz.taskDetail).mockResolvedValue(Response.json({ task: { id: 'task', cwd: '/repo' }, artifacts: [] }));
  vi.spyOn(api.roz, 'taskDiff').mockImplementation(async () => Response.json({ status: 'ok', files: [contextFile,
    { ...contextFile, path: 'other' }] }));
  const read = vi.spyOn(api.roz, 'taskDiffFile').mockRejectedValueOnce(new Error('offline'))
    .mockImplementation(async () => Response.json({ lines: contextLines }));
  const view = reviewRoute('tab=diff&scope=last_commit');
  fireEvent.click(await view.findByText('展开全文'));
  await view.findByText(/无法加载上下文/);
  expect(view.getByText('removed')).toBeTruthy();
  fireEvent.click(view.getByText('展开全文'));
  await view.findByText('line-120');
  expect(read).toHaveBeenCalledWith('task', contextFile.path, expect.objectContaining({ scope: 'last_commit' }));
  fireEvent.click(view.getByTitle('other'));
  expect(view.queryByText('line-120')).toBeNull();
  fireEvent.click(view.getByText('展开全文'));
  await view.findByText('line-120');
  fireEvent.click(view.getByText('返回工作区'));
  await view.findByText('展开全文');
  expect(view.queryByText('line-120')).toBeNull();
  fireEvent.click(view.getByText('展开全文'));
  await view.findByText('line-120');
  expect(read).toHaveBeenCalledTimes(4);
  expect(read).toHaveBeenLastCalledWith('task', contextFile.path, expect.objectContaining({ scope: undefined }));
});

it('restores the exact review URL, synchronizes saved notes and hands off only on request', async () => {
  vi.mocked(api.roz.taskDetail).mockImplementation(async () => Response.json({
    task: { id: 'task', title: 'Task', cwd: '/repo', originThreadId: 'side' },
    artifacts: [{ id: 'new', title: 'New', body: 'not this' }, { ...event.artifacts[0], body }],
  }));
  vi.spyOn(api.roz, 'presence').mockImplementation(async () => Response.json({ threads: [{ threadId: 'side' }] }));
  const diff = vi.spyOn(api.roz, 'taskDiff').mockImplementation(async () => Response.json({ status: 'ok', files: [
    { path: 'a', patch: '', added: 0, removed: 0 },
    { path: 'b.ts', patch: '@@ -0,0 +2 @@\n+second', added: 1, removed: 0 },
  ] }));
  const view = reviewRoute('tab=diff&scope=last_commit&file=b.ts');
  expect((await view.findByText('second')).closest('.roz-review-expanded .roz-diff-patch')).toBeTruthy();
  expect(diff).toHaveBeenCalledWith('task', expect.objectContaining({ scope: 'last_commit' }));
  fireEvent.click(view.getByLabelText('添加批注 · +2'));
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: 'rename' } });
  fireEvent.click(view.getByText('暂存批注'));
  const key = 'roz:notes:v1:7:task';
  const saved = localStorage.getItem(key)!;
  expect(saved).toContain('rename');
  expect(within(view.getByTitle('b.ts')).getByLabelText('已暂存 1 条批注')).toBeTruthy();
  localStorage.removeItem(key);
  fireEvent(window, new StorageEvent('storage', { key }));
  expect(view.queryByText('rename')).toBeNull();
  localStorage.setItem(key, saved);
  fireEvent(window, new StorageEvent('storage', { key, newValue: saved }));
  expect(view.getByText('rename')).toBeTruthy();
  fireEvent.click(view.getByTitle('Design'));
  expect(view.getByTestId('location').textContent).toMatch(/tab=artifact.*artifactId=doc/);
  expect(view.getByText('内容')).toBeTruthy();
  const query = view.getByTestId('location').textContent!.split('?')[1];
  view.unmount();
  const again = reviewRoute(query);
  await again.findByText('内容');
  fireEvent.click(again.getByText('预览并填入回复框'));
  const copy = vi.spyOn(utils, 'copyTextToClipboard').mockResolvedValue(true);
  await act(async () => { fireEvent.click(again.getByText('复制反馈 Markdown')); });
  expect(copy).toHaveBeenCalledWith(expect.stringContaining('rename'));
  expect(localStorage.getItem(key)).toBe(saved);
  expect(again.queryByText('chat')).toBeNull();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
  fireEvent.click(again.getByText('带回原对话填入回复框'));
  expect(again.getByRole('alert', { hidden: true })).toBeTruthy();
  expect(localStorage.getItem(key)).toBe(saved);
  fireEvent.click(again.getByText('带回原对话填入回复框'));
  expect(again.getByTestId('location').textContent).toMatch(/^\/roz\?thread=side[a-f0-9]{32}$/);
  expect(localStorage.getItem(key)).toBeNull();
  expect(reply).not.toHaveBeenCalled();
});

it('pins the default artifact version for bookmarks and keeps an archived origin read-only', async () => {
  vi.mocked(api.roz.taskDetail).mockImplementation(async () => Response.json({
    task: { id: 'task', title: 'Archived', cwd: '/repo', originThreadId: 'closed' },
    artifacts: [{ ...event.artifacts[0], body }],
  }));
  vi.spyOn(api.roz, 'presence').mockResolvedValue(Response.json({ threads: [] }));
  const view = reviewRoute('tab=artifact');
  await view.findByText('内容');
  expect(view.getByTestId('location').textContent).toContain('artifactId=doc');
  fireEvent.click(view.getAllByLabelText('添加批注')[1]);
  fireEvent.change(view.getByLabelText('批注内容'), { target: { value: 'draft' } });
  fireEvent.click(view.getByText('暂存批注'));
  fireEvent.click(view.getByText('预览并填入回复框'));
  expect(view.getByText('复制反馈 Markdown')).toBeTruthy();
  expect(view.getByText('此对话只读').hasAttribute('disabled')).toBe(true);
  expect(view.queryByText('带回原对话填入回复框')).toBeNull();
});

it('rejects unavailable tasks before loading any patch or draft', async () => {
  vi.mocked(api.roz.taskDetail).mockResolvedValue(Response.json({}, { status: 403 }));
  const diff = vi.spyOn(api.roz, 'taskDiff');
  const view = reviewRoute('tab=diff');
  await view.findByRole('alert');
  expect(diff).not.toHaveBeenCalled();
  expect(view.queryByText(/已暂存/)).toBeNull();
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
