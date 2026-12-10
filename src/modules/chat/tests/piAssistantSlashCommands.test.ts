import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { Project } from '@/shared/types';

const listSkills = vi.fn();
const loadCapabilities = vi.fn();

vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  loadCapabilities: () => loadCapabilities(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      commands: { list: vi.fn(async () => ({ ok: true, json: async () => ({ builtIn: [], custom: [] }) })) },
      providers: { skills: (...args: unknown[]) => listSkills(...args) },
      files: { list: vi.fn(async () => ({ ok: true, json: async () => ({ files: [] }) })) },
    },
  };
});

const project: Project = {
  projectId: 'assistant-project',
  displayName: 'Assistant',
  fullPath: '/assistant',
  path: '/assistant',
};

describe('Personal Agent Pi slash commands', () => {
  beforeEach(() => {
    listSkills.mockReset();
    loadCapabilities.mockReset();
    loadCapabilities.mockResolvedValue({
      pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
    });
    listSkills.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          invocations: [
            { name: '/compact', description: 'Compact Pi context', kind: 'command' },
            { name: '/skill:review', description: 'Review PR', kind: 'skill' },
          ],
        },
      }),
    });
  });

  const renderComposer = (isAssistantHost: boolean) =>
    renderHook(() =>
      useChatComposerState({
        selectedProject: project,
        selectedSession: null,
        currentSessionId: null,
        provider: 'pi',
        permissionMode: 'default',
        cyclePermissionMode: vi.fn(),
        resolvePermissionModeForProvider: () => 'default',
        currentProviderModel: 'pi-default',
        currentProviderEffort: 'default',
        isLoading: false,
        canAbortSession: false,
        tokenBudget: null,
        sendMessage: vi.fn(),
        scrollToBottom: vi.fn(),
        addMessage: vi.fn(),
        setIsUserScrolledUp: vi.fn(),
        setPendingPermissionRequests: vi.fn(),
        usesNativeSlashCommands: true,
        isAssistantHost,
      }),
    );

  it('hides Pi /compact when hosted inside Personal Agent', async () => {
    const { result } = renderComposer(true);
    await waitFor(() => expect(result.current.slashCommandsCount).toBe(3));
    expect(result.current.filteredCommands.map((cmd) => cmd.name)).toEqual(['/btw', '/clear', '/skill:review']);
  });

  it('keeps Pi /compact in regular workspace chat', async () => {
    const { result } = renderComposer(false);
    await waitFor(() => expect(result.current.slashCommandsCount).toBe(4));
    expect(result.current.filteredCommands.map((cmd) => cmd.name)).toEqual([
      '/btw',
      '/clear',
      '/compact',
      '/skill:review',
    ]);
  });

  it('uses WorkspaceHostContext.excludedSlashCommands as the single source of truth in assistant mode', async () => {
    const wrapper = ({ children }: { children: ReactNode }) => createElement(
      WorkspaceHostContext.Provider,
      {
        value: {
          mode: 'assistant',
          excludedSlashCommands: ['/skill:review'],
        },
      },
      children,
    );
    const { result } = renderHook(
      () =>
        useChatComposerState({
          selectedProject: project,
          selectedSession: null,
          currentSessionId: null,
          provider: 'pi',
          permissionMode: 'default',
          cyclePermissionMode: vi.fn(),
          resolvePermissionModeForProvider: () => 'default',
          currentProviderModel: 'pi-default',
          currentProviderEffort: 'default',
          isLoading: false,
          canAbortSession: false,
          tokenBudget: null,
          sendMessage: vi.fn(),
          scrollToBottom: vi.fn(),
          addMessage: vi.fn(),
          setIsUserScrolledUp: vi.fn(),
          setPendingPermissionRequests: vi.fn(),
          usesNativeSlashCommands: true,
          isAssistantHost: true,
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.slashCommandsCount).toBe(3));
    expect(result.current.filteredCommands.map((cmd) => cmd.name)).toEqual(['/btw', '/clear', '/compact']);
  });
});
