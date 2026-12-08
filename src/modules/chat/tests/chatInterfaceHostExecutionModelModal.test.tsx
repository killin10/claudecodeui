import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import type { ChatExecutionOverride, CommandModalPayload, LLMProvider, Project, ProjectSession } from '@/shared/types';

const harness = vi.hoisted(() => ({
  selectProviderModel: vi.fn(async (_provider: LLMProvider, model: string) => ({
    scope: 'session' as const,
    model,
  })),
  commandModalPayload: {
    kind: 'models',
    data: {
      current: {
        provider: 'claude',
        model: 'claude-sonnet-4-5',
      },
      availableModels: ['claude-sonnet-4-5', 'claude-opus-4-6'],
    },
  } as CommandModalPayload,
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({
    scheduledMessages: [],
    schedule: async () => true,
    cancel: async () => false,
  }),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({
    provider: 'claude',
    pendingPermissionRequests: [],
    providerModelCatalog: {},
    providerModelActions: {
      addCustomModel: async () => {},
      updateCustomModel: async () => {},
      deleteCustomModel: async () => {},
      setDefaultModel: async () => {},
    },
    currentProviderModel: 'claude-sonnet-4-5',
    savesPickOnSession: () => true,
    selectProviderModel: harness.selectProviderModel,
  }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: 'session-a',
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({
    input: '',
    setInput: () => {},
    textareaRef: { current: null },
    commandModalPayload: harness.commandModalPayload,
    closeCommandModal: () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: 'session-a', provider: 'claude' };

beforeEach(() => {
  harness.selectProviderModel.mockClear();
});

test('selecting a model from /models modal under ChatHostExtensionContext routes through hostExecution.updateDefaults', async () => {
  const updateDefaults = vi.fn();
  const execution: ChatExecutionOverride = {
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    effort: '',
    permissionMode: 'default',
    updateDefaults,
  };

  render(
    <ChatHostExtensionContext.Provider value={{ execution }}>
      <ChatInterface
        isActive
        selectedProject={project}
        selectedSession={session}
        ws={null}
        sendMessage={() => {}}
      />
    </ChatHostExtensionContext.Provider>,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Select model claude-opus-4-6' }));

  await waitFor(() => assert.equal(updateDefaults.mock.calls.length, 1));
  assert.deepEqual(updateDefaults.mock.calls[0], [{ model: 'claude-opus-4-6' }]);
  assert.equal(harness.selectProviderModel.mock.calls.length, 0);
  await screen.findByText('This session now uses claude-opus-4-6.');
});

test('selecting a model from /models modal without hostExecution delegates to selectProviderModel', async () => {
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
    />,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Select model claude-opus-4-6' }));

  await waitFor(() => assert.equal(harness.selectProviderModel.mock.calls.length, 1));
  assert.deepEqual(harness.selectProviderModel.mock.calls[0], ['claude', 'claude-opus-4-6']);
});
