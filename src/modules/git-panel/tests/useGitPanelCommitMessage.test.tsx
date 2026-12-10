import assert from 'node:assert/strict';

import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { ChatExecutionOverride, Project, ProjectSession } from '@/shared/types';
import { getProviderModelStorageKey } from '@/shared/utils';

const gitApi = vi.hoisted(() => ({
  status: vi.fn(),
  diff: vi.fn(),
  branches: vi.fn(),
  remoteStatus: vi.fn(),
  commits: vi.fn(),
  generateCommitMessage: vi.fn(),
}));

vi.mock('@/shared/api', () => ({
  api: { git: gitApi },
}));

vi.mock('@/shared/hooks/useSelectedProvider', () => ({
  useSelectedProvider: () => 'claude',
}));

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

const project: Project = {
  projectId: 'proj-1',
  name: 'demo',
  displayName: 'Demo',
  fullPath: '/work/demo',
};

const session: ProjectSession = {
  id: 'sess-1',
  __provider: 'codex',
  __projectId: 'proj-1',
};

describe('useGitPanelController generateCommitMessage', () => {
  beforeEach(() => {
    localStorage.clear();
    gitApi.status.mockReset().mockResolvedValue(json({ branch: 'main', modified: [], added: [], deleted: [], untracked: [] }));
    gitApi.diff.mockReset().mockResolvedValue(json({ diff: '' }));
    gitApi.branches.mockReset().mockResolvedValue(json({ branches: ['main'], localBranches: ['main'], remoteBranches: [], remoteRefs: [] }));
    gitApi.remoteStatus.mockReset().mockResolvedValue(json({ hasRemote: false }));
    gitApi.commits.mockReset().mockResolvedValue(json({ commits: [] }));
    gitApi.generateCommitMessage.mockReset().mockResolvedValue(json({ message: 'feat: commit' }));
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('uses hostExecution provider and model under WorkspaceHostContext instead of raw localStorage', async () => {
    localStorage.setItem(getProviderModelStorageKey('opencode'), 'stale-local-model');
    localStorage.setItem(getProviderModelStorageKey('codex'), 'stale-codex-model');

    const execution: ChatExecutionOverride = {
      provider: 'opencode',
      model: 'openai/gpt-5',
      effort: 'high',
      permissionMode: 'default',
      updateDefaults: () => {},
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(WorkspaceHostContext.Provider, { value: { mode: 'assistant', execution } }, children);

    const { result } = renderHook(
      () => useGitPanelController({ selectedProject: project, selectedSession: session, activeView: 'changes' }),
      { wrapper },
    );

    await waitFor(() => assert.equal(gitApi.status.mock.calls.length, 1));
    let generated: string | null = null;
    await act(async () => {
      generated = await result.current.generateCommitMessage(['src/app.ts']);
    });

    assert.equal(generated, 'feat: commit');
    assert.deepEqual(gitApi.generateCommitMessage.mock.calls[0], [
      'proj-1',
      ['src/app.ts'],
      'opencode',
      'sess-1',
      'openai/gpt-5',
    ]);
  });

  it('passes null model when hostExecution leaves model empty instead of leaking localStorage', async () => {
    localStorage.setItem(getProviderModelStorageKey('codex'), 'stale-codex-model');

    const execution: ChatExecutionOverride = {
      provider: 'codex',
      model: '',
      effort: '',
      permissionMode: 'default',
      updateDefaults: () => {},
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(WorkspaceHostContext.Provider, { value: { mode: 'assistant', execution } }, children);

    const { result } = renderHook(
      () => useGitPanelController({ selectedProject: project, selectedSession: session, activeView: 'changes' }),
      { wrapper },
    );

    await waitFor(() => assert.equal(gitApi.status.mock.calls.length, 1));
    await act(async () => {
      await result.current.generateCommitMessage(['src/app.ts']);
    });

    assert.deepEqual(gitApi.generateCommitMessage.mock.calls[0], [
      'proj-1',
      ['src/app.ts'],
      'codex',
      'sess-1',
      null,
    ]);
  });

  it('falls back to localStorage model outside WorkspaceHostContext', async () => {
    localStorage.setItem(getProviderModelStorageKey('codex'), 'gpt-5-codex');

    const { result } = renderHook(
      () => useGitPanelController({ selectedProject: project, selectedSession: session, activeView: 'changes' }),
    );

    await waitFor(() => assert.equal(gitApi.status.mock.calls.length, 1));
    await act(async () => {
      await result.current.generateCommitMessage(['src/app.ts']);
    });

    assert.deepEqual(gitApi.generateCommitMessage.mock.calls[0], [
      'proj-1',
      ['src/app.ts'],
      'codex',
      'sess-1',
      'gpt-5-codex',
    ]);
  });
});
