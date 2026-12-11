import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import type { ChatExecutionOverride, CommandModalPayload, LLMProvider, Project, ProjectSession } from '@/shared/types';

const json = (data: unknown = null) => Promise.resolve({
  ok: true,
  json: async () => ({ success: true, data }),
});

const harness = vi.hoisted(() => ({
  setSessionActiveModel: vi.fn(async (_provider: LLMProvider, _sessionId: string, model: string) => ({
    ok: true,
    json: async () => ({ success: true, data: { model } }),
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

vi.mock('@/shared/api', () => ({
  api: {
    user: { savePreferences: () => json() },
    providers: {
      models: () => json(),
      capabilities: () => json(),
      sessionActiveModel: () => json(),
      projectSelection: () => json(),
      opencodeSessionAgent: () => json({ agent: 'build' }),
      setSessionActiveModel: (provider: LLMProvider, sessionId: string, model: string) =>
        harness.setSessionActiveModel(provider, sessionId, model),
      setSessionActiveEffort: () => json(),
      setSessionActivePermissionMode: () => json(),
    },
  },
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
const session: ProjectSession = { id: 'session-a', __provider: 'claude' };

beforeEach(() => {
  localStorage.clear();
  harness.setSessionActiveModel.mockClear();
});

test('selecting a model from /models modal under ChatHostExtensionContext routes through hostExecution.updateDefaults', async () => {
  const updateDefaults = vi.fn().mockResolvedValue(true);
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
  assert.equal(harness.setSessionActiveModel.mock.calls.length, 0);
  await screen.findByText('This session now uses claude-opus-4-6.');
});

test('selecting a model from /models modal surfaces an error notice when hostExecution.updateDefaults returns false', async () => {
  const updateDefaults = vi.fn().mockResolvedValue(false);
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
  await screen.findByText('Could not save the model selection for Roz.');
});

test('selecting a model from /models modal without hostExecution saves against the session API', async () => {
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

  await waitFor(() => assert.equal(harness.setSessionActiveModel.mock.calls.length, 1));
  assert.deepEqual(harness.setSessionActiveModel.mock.calls[0], ['claude', 'session-a', 'claude-opus-4-6']);
});
