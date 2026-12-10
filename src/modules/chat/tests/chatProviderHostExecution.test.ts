import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ChatExecutionOverride, Project, ProjectSession } from '@/shared/types';

const json = (data: unknown = null) => Promise.resolve({
  ok: true,
  json: async () => ({ success: true, data }),
});

const apiMocks = vi.hoisted(() => ({
  savePreferences: vi.fn(() => json()),
  sessionActiveModel: vi.fn(() => json({ model: 'server-model', effort: 'high', source: 'session' })),
  projectSelection: vi.fn(() => json()),
  setSessionActiveModel: vi.fn(() => json({ model: 'next-model' })),
  setSessionActiveEffort: vi.fn(() => json({ effort: 'high' })),
  setSessionActivePermissionMode: vi.fn(() => json()),
}));

vi.mock('@/shared/api', () => ({
  api: {
    user: { savePreferences: apiMocks.savePreferences },
    providers: {
      models: () => json(),
      capabilities: () => json(),
      sessionActiveModel: apiMocks.sessionActiveModel,
      projectSelection: apiMocks.projectSelection,
      opencodeSessionAgent: () => json({ agent: 'build' }),
      setSessionActiveModel: apiMocks.setSessionActiveModel,
      setSessionActiveEffort: apiMocks.setSessionActiveEffort,
      setSessionActivePermissionMode: apiMocks.setSessionActivePermissionMode,
    },
  },
}));

const assistantProject: Project = {
  projectId: 'assistant-proj',
  path: '/assistant',
  fullPath: '/assistant',
  displayName: 'Assistant',
};

const assistantSession: ProjectSession = {
  id: 'assistant-session-1',
  summary: 'Personal Assistant',
  __provider: 'pi',
  __projectId: 'assistant-proj',
};

describe('useChatProviderState under assistant WorkspaceHostContext', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUserPreferences();
    writeUserPreference('selectedProvider', 'claude');
    apiMocks.savePreferences.mockClear();
    apiMocks.sessionActiveModel.mockClear();
    apiMocks.projectSelection.mockClear();
    apiMocks.setSessionActiveModel.mockClear();
    apiMocks.setSessionActiveEffort.mockClear();
    apiMocks.setSessionActivePermissionMode.mockClear();
  });

  afterEach(() => {
    resetUserPreferences();
    localStorage.clear();
  });

  it('does not pollute global selectedProvider or fetch sessionActiveModel when assistant host is active', async () => {
    const execution: ChatExecutionOverride = {
      provider: 'pi',
      model: 'pi-default',
      effort: 'medium',
      permissionMode: 'default',
      updateDefaults: vi.fn().mockResolvedValue(true),
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(WorkspaceHostContext.Provider, { value: { mode: 'assistant', execution } }, children);

    const { result } = renderHook(
      () => useChatProviderState({ selectedSession: assistantSession, selectedProject: assistantProject }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));

    expect(result.current.provider).toBe('pi');
    expect(readSelectedProvider()).toBe('claude');
    expect(apiMocks.savePreferences).not.toHaveBeenCalled();
    expect(apiMocks.sessionActiveModel).not.toHaveBeenCalled();
    expect(apiMocks.projectSelection).not.toHaveBeenCalled();
  });

  it('routes model/effort updates through assistant.updateDefaults and blocks setProvider', async () => {
    const updateDefaults = vi.fn().mockResolvedValue(true);
    const execution: ChatExecutionOverride = {
      provider: 'codex',
      model: 'gpt-5',
      effort: 'medium',
      permissionMode: 'default',
      updateDefaults,
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(WorkspaceHostContext.Provider, { value: { mode: 'assistant', execution } }, children);

    const { result } = renderHook(
      () => useChatProviderState({ selectedSession: assistantSession, selectedProject: assistantProject }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));

    act(() => {
      result.current.setProvider('claude');
    });
    expect(result.current.provider).toBe('codex');

    const modelResult = await result.current.selectProviderModel('codex', 'gpt-5.4');
    expect(modelResult).toEqual({ scope: 'session', model: 'gpt-5.4' });
    expect(updateDefaults).toHaveBeenCalledWith({ model: 'gpt-5.4' });
    expect(apiMocks.setSessionActiveModel).not.toHaveBeenCalled();

    const effortResult = await result.current.selectProviderEffort('codex', 'default');
    expect(effortResult).toEqual({ scope: 'session', effort: '' });
    expect(updateDefaults).toHaveBeenCalledWith({ effort: '' });
    expect(apiMocks.setSessionActiveEffort).not.toHaveBeenCalled();

    updateDefaults.mockResolvedValueOnce(false);
    await expect(result.current.selectProviderModel('codex', 'gpt-5.4')).rejects.toThrow(
      'Could not save assistant model selection.',
    );
  });
});
