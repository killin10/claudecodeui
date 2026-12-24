import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';
import type { RozDetail, RozTask, RozWorktree } from '@shared/roz';

vi.mock('@/shared/api', async load => ({
  ...await load<Record<string, unknown>>(),
  api: { roz: { previewWorktreeCleanup: vi.fn(), taskCommand: vi.fn() } },
}));
vi.mock('@/shared/utils', async load => ({ ...await load<Record<string, unknown>>(), copyTextToClipboard: vi.fn(async () => true) }));

const zh = i18n.cloneInstance();
const task: RozTask = {
  id: 'task', title: 'Work', updated: 1, revision: 3, status: 'completed', approval: 0,
  provider: 'pi', model: 'test', effort: 'high', permissionMode: 'default', cwd: '/repo/api',
  summary: '', question: '', questionId: '', requirement: '', criteria: '',
};
const tree: RozWorktree = {
  repoRoot: '/repo', commonDir: '/repo/.git', worktreePath: '/managed/task', relativeDir: 'api',
  effectiveCwd: '/managed/task/api', branch: 'feature/refund', branchMode: 'existing', branchOwned: false,
  generation: 2, state: 'ready', baseline: 'develop',
};
const ticket = { revision: 3, generation: 2, confirmation: 'first', fingerprint: '001', tip: 'abc123' };
const preview = { ...ticket, branch: tree.branch, worktreePath: tree.worktreePath, dirty: true, changes: ' M api/order.ts' };
const get = vi.mocked(api.roz.previewWorktreeCleanup);
const post = vi.mocked(api.roz.taskCommand);
const refresh = vi.fn(async () => {});
function detail(worktree: RozTask['worktree'], props: Partial<RozTask> = {}, overrides: Partial<RozDetail> = {}) {
  return <I18nextProvider i18n={zh}><MemoryRouter><TaskDetailView refresh={refresh} detail={{
    task: { ...task, worktree, ...props }, messages: [], artifacts: [], runs: [], ...overrides,
  }} /></MemoryRouter></I18nextProvider>;
}

beforeEach(async () => {
  vi.resetAllMocks();
  await zh.changeLanguage('zh-CN');
});

describe('managed task Worktree', () => {
  it.each(['completed', 'stopped', 'failed', 'interrupted'] as const)('previews and confirms cleanup separately for %s', async status => {
    get.mockResolvedValueOnce(Response.json(preview));
    post.mockResolvedValueOnce(Response.json(task));
    const view = render(detail(tree, { status }));
    fireEvent.click(view.getByRole('button', { name: '清理 Worktree' }));
    const dialog = within(await view.findByRole('dialog'));
    expect(get).toHaveBeenCalledWith('task');
    expect(post).not.toHaveBeenCalled();
    expect(dialog.getByText(/api\/order.ts/)).toBeTruthy();
    expect(dialog.getByText(/未提交.*忽略.*无法恢复/)).toBeTruthy();
    expect(dialog.getByText(/任务记录.*Artifact.*所有分支/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '确认清理 Worktree' }));
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
    expect(post).toHaveBeenCalledWith('task', { action: 'cleanWorktree', ...ticket, requestId: expect.any(String) });
    expect(post).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalled();
  });

  it('requires a new confirmation even if only file contents changed', async () => {
    get.mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json({ ...preview, confirmation: 'new', fingerprint: '002' }));
    post.mockResolvedValueOnce(Response.json({ error: 'changed' }, { status: 409 })).mockResolvedValueOnce(Response.json(task));
    const view = render(detail(tree));
    fireEvent.click(view.getByText('清理 Worktree'));
    fireEvent.click(await view.findByText('确认清理 Worktree'));
    expect(await view.findByText(/请重新确认/)).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByText('确认清理 Worktree'));
    await waitFor(() => expect(post).toHaveBeenLastCalledWith('task', expect.objectContaining({ confirmation: 'new', fingerprint: '002' })));
  });

  it('drops stale confirmations on a new generation, failed recheck or cancellation', async () => {
    get.mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json({ error: '目录忙' }, { status: 409 }));
    post.mockResolvedValueOnce(Response.json({}, { status: 409 }));
    const view = render(detail(tree));
    fireEvent.click(view.getByText('清理 Worktree'));
    fireEvent.click(await view.findByText('取消'));
    fireEvent.click(view.getByText('清理 Worktree'));
    await view.findByRole('dialog');
    view.rerender(detail({ ...tree, generation: 3 }));
    expect(view.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
    view.rerender(detail(tree));
    fireEvent.click(view.getByText('清理 Worktree'));
    fireEvent.click(await view.findByText('确认清理 Worktree'));
    expect(await view.findByText('目录忙')).toBeTruthy();
    expect(view.queryByRole('dialog')).toBeNull();
  });

  it('copies the checkout subdirectory, not the source, and only flags retained work', async () => {
    const view = render(detail({ ...tree, needsAttention: true }));
    expect(view.getByText('已有分支')).toBeTruthy();
    expect(view.getByText('develop')).toBeTruthy();
    expect(view.getByText('Worktree 可用')).toBeTruthy();
    expect(view.getByText(/14 天/)).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: '复制路径' }));
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(tree.effectiveCwd));
    view.rerender(detail({ ...tree, branchMode: 'create', branchOwned: true }));
    expect(view.getByText('Roz 自建分支')).toBeTruthy();
    expect(view.queryByText(/14 天/)).toBeNull();
  });

  it('keeps ordinary tasks unchanged and never offers cleanup while busy or unsafe', () => {
    const view = render(detail(null));
    expect(view.queryByText(/Worktree/)).toBeNull();
    expect(view.getByText(task.cwd)).toBeTruthy();
    const absent = () => expect(view.queryByRole('button', { name: '清理 Worktree' })).toBeNull();
    for (const state of ['pending', 'creating', 'removing', 'removed'] as const) {
      view.rerender(detail({ ...tree, state }));
      absent();
    }
    for (const state of ['queued', 'active'] as const) {
      view.rerender(detail(tree, {}, { runs: [{ ...task, state, session: '', submission: '', error: '' }] }));
      absent();
    }
    for (const props of [{ status: 'running' }, { deletion: 1 }, { activeSessionRole: 'reviewer' }, { latestSessionRunState: 'active' }] as const) {
      view.rerender(detail(tree, props));
      absent();
    }
    view.rerender(detail({ state: 'invalid', reason: '记录异常' }));
    expect(view.getByText('记录异常')).toBeTruthy();
    absent();
  });

  it.each([['重试', 'retryWorktree'], ['确认从基线新建', 'rebuildWorktree']])('binds %s to the blocked run', async (name, action) => {
    post.mockResolvedValueOnce(Response.json(task));
    const blocked = { ...tree, state: 'pending' as const, reason: '原分支不存在', blockedRunId: 'run', canRebuild: true };
    const view = render(detail(blocked, { status: 'queued' }));
    expect(view.getByText('原分支不存在')).toBeTruthy();
    expect(view.getByText(/Roz 本地分支.*刷新起点/)).toBeTruthy();
    fireEvent.click(view.getByText(name));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith('task', { action, revision: 3, blockedRunId: 'run', requestId: expect.any(String) });
    for (const override of [{ canRebuild: false }, { baseline: undefined }, { branchMode: 'create' as const }]) {
      view.rerender(detail({ ...blocked, ...override }, { status: 'queued' }));
      expect(view.queryByText('确认从基线新建')).toBeNull();
    }
  });

  it('labels only retired outputs and never opens a later generation at the same path', () => {
    const view = render(detail(tree, {}, { files: [
      { path: '/managed/task/old', change: 'created', unavailable: 'Worktree 已清理' }, { path: '/external', change: 'modified' },
    ] }));
    expect(view.getByText('Worktree 已清理')).toBeTruthy();
    expect(view.getByText('/managed/task/old').closest('a')).toBeNull();
    expect(view.getByText('/external').closest('a')).toBeTruthy();
  });
});
