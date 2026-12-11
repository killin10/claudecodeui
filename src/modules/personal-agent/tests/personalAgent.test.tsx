import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat';
import { AssistantPage } from '@/modules/personal-agent/AssistantPage';
import { AssistantHeaderChip, AssistantSidebarCard } from '@/modules/personal-agent/AssistantSidebarCard';
import { AssistantSettings } from '@/modules/personal-agent/AssistantSettings';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';
import { AssistantTasksView } from '@/modules/personal-agent/AssistantTasksView';
import { TaskSessionIdentity } from '@/modules/personal-agent/TaskSessionControls';
import { TaskDetailView } from '@/modules/personal-agent/TaskDetailView';
import {
  AssistantTaskEventCard,
  formatAssistantTaskReplyPrefix,
  replaceAssistantTaskReplyPrefix,
} from '@/modules/personal-agent/AssistantTaskEventCard';
import { deriveAssistantOverview, useAssistantOverview } from '@/modules/personal-agent/hooks/useAssistantOverview';
import { useArchivedMainTurns } from '@/modules/personal-agent/hooks/useArchivedMainTurns';
import { useTaskSession } from '@/modules/personal-agent/hooks/useTaskSession';
import { useAssistantSession } from '@/modules/personal-agent/hooks/useAssistantSession';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import {
  invalidateProviderModelCatalog,
  resetProviderModelCatalogCacheForTests,
} from '@/shared/hooks/useProviderModelCatalog';
import type { ChatHostExtension } from '@/shared/types';
import type { AgentTask, AgentTaskEvent, AgentTaskSessionContext } from '@shared/personal-agent';

const personalAgentApi = vi.hoisted(() => ({
  workspace: vi.fn(),
  previewWorkspaceMove: vi.fn(),
  moveWorkspace: vi.fn(),
  settings: vi.fn(),
  digestStatus: vi.fn(),
  digestBackfill: vi.fn(),
  saveSettings: vi.fn(),
  tasks: vi.fn(),
  taskCommand: vi.fn(),
  taskDetail: vi.fn(),
  taskSession: vi.fn(),
  models: vi.fn(),
  openSession: vi.fn(),
  events: vi.fn(),
  archive: vi.fn(),
}));

const wsListeners = vi.hoisted(() => new Set<(event: { kind?: string; executionChanged?: boolean }) => void>());

const providerAuthStatusApi = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', () => ({
  api: {
    personalAgent: personalAgentApi,
    providers: { authStatus: providerAuthStatusApi },
  },
  readApiJson: async (response: Response) => {
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.error?.message ?? data?.error ?? 'Request failed');
    }
    return data;
  },
}));

vi.mock('@/modules/provider-auth', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/modules/provider-auth');
  return {
    ...actual,
    ProviderLoginModal: ({ isOpen, provider, onClose }: { isOpen: boolean; provider?: string; onClose: () => void }) =>
      isOpen ? (
        <div data-testid="provider-login-modal">
          <span>login:{provider}</span>
          <button type="button" onClick={onClose}>close-login</button>
        </div>
      ) : null,
  };
});

vi.mock('@/shared/hooks/useProviderCapabilities', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useProviderCapabilities: () => ({
      codex: { provider: 'codex', permissionModes: ['default', 'bypassPermissions'], defaultPermissionMode: 'bypassPermissions' },
      opencode: { provider: 'opencode', permissionModes: ['default', 'plan'], defaultPermissionMode: 'plan' },
      antigravity: { provider: 'antigravity', permissionModes: ['default', 'plan'], defaultPermissionMode: 'default' },
      pi: { provider: 'pi', permissionModes: ['default', 'plan'], defaultPermissionMode: 'default' },
    }),
  };
});

const wsSubscribe = vi.hoisted(() => (listener: (event: { kind?: string }) => void) => {
  wsListeners.add(listener);
  return () => wsListeners.delete(listener);
});

vi.mock('@/shared/context/WebSocketContext', () => ({
  useOptionalWebSocket: () => ({
    isConnected: true,
    subscribe: wsSubscribe,
  }),
}));

const openFileInEditorSpy = vi.hoisted(() => vi.fn());

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor: openFileInEditorSpy }),
}));

vi.mock('@/modules/chat', async () => {
  const { createContext } = await import('react');
  return {
    ChatHostExtensionContext: createContext<ChatHostExtension | undefined>(undefined),
  };
});

vi.mock('@/modules/project-creation-wizard', () => ({
  WorkspacePathField: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <input aria-label="workspace-path" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const mockT = vi.hoisted(() => (key: string) => key);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT, i18n: { language: 'en' } }),
}));

function renderSettings(section = '') {
  return render(<MemoryRouter initialEntries={['/assistant/settings' + section]}><AssistantSettings /></MemoryRouter>);
}

describe('personal-agent UI', () => {
  beforeEach(() => {
    resetProviderModelCatalogCacheForTests();
    personalAgentApi.workspace.mockReset();
    personalAgentApi.previewWorkspaceMove.mockReset();
    personalAgentApi.moveWorkspace.mockReset();
    personalAgentApi.settings.mockReset();
    personalAgentApi.digestStatus.mockImplementation(async () => Response.json({readyCount:0,pendingCount:0,failedCount:0,skippedCount:0,hourlyUsed:0,maxPerHour:20}));
    personalAgentApi.saveSettings.mockReset();
    personalAgentApi.tasks.mockReset();
    personalAgentApi.models.mockReset();
    personalAgentApi.openSession.mockReset();
    personalAgentApi.events.mockReset();
    personalAgentApi.archive.mockImplementation(async () => Response.json({ turns: [], before: null }));
    providerAuthStatusApi.mockReset();
    providerAuthStatusApi.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ data: { authenticated: true, installed: true, email: 'u@example.com', method: 'oauth' } })),
      ),
    );
    openFileInEditorSpy.mockReset();
    wsListeners.clear();
  });

  it('keeps a task read-only through slow navigation and failed lookups; only 404 unlocks normal chat', async () => {
    let resolve!: (response: Response) => void;
    personalAgentApi.taskSession.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
      .mockResolvedValueOnce(Response.json({ taskId: 'B' }))
      .mockResolvedValueOnce(Response.json({ error: 'offline' }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const { result, rerender } = renderHook(({ id }) => useTaskSession(id), { initialProps: { id: 'A' } });
    assert.equal(result.current.checking, true);
    rerender({ id: 'B' });
    await waitFor(() => assert.equal(result.current.context?.taskId, 'B'));
    await act(async () => { resolve(new Response(null, { status: 404 })); });
    assert.equal(result.current.context?.taskId, 'B');
    rerender({ id: 'ordinary' });
    await waitFor(() => assert.equal(result.current.error, 'offline'));
    assert.equal(result.current.checking, true);
    await act(() => result.current.refresh());
    assert.equal(result.current.checking, false);
    assert.equal(result.current.context, null);
  });

  it('formats and replaces assistant event reply prefixes safely', () => {
    assert.equal(
      formatAssistantTaskReplyPrefix(42, 'Deploy [v2]\ncheck'),
      '[Deploy [v2］ check](/assistant#assistant-event-42) ',
    );
    assert.equal(
      replaceAssistantTaskReplyPrefix('[Old](/assistant#assistant-event-1) follow up', 9, 'New'),
      '[New](/assistant#assistant-event-9) follow up',
    );
  });

  it('renders task event cards with artifact/file open callbacks and hides reply for deleted tasks', () => {
    const opened: string[] = [];
    const replied: Array<[number, string]> = [];
    const activeEvent: AgentTaskEvent = {
      id: 12,
      task: 'task-1',
      title: 'Weekly Report',
      kind: 'delivery',
      body: '**主服务实测**：真实模型 `zai-coding-cn/glm-5.3`。',
      time: 1000,
      run: 'run-1', sessionId: 'session-1', provider: 'pi', model: 'fixture-model',
      artifacts: [{ id: 'a1', title: 'Summary', path: '/tmp/summary.md' }],
      files: [{ path: '/tmp/report.md', change: 'created' }],
    };

    const { getByText, getByRole, rerender, queryByText } = render(
      <MemoryRouter>
        <AssistantTaskEventCard
          event={activeEvent}
          onFileOpen={(filePath) => opened.push(filePath)}
          onReply={(id, title) => replied.push([id, title])}
        />
      </MemoryRouter>,
    );

    assert.equal(getByText('主服务实测').tagName, 'STRONG');
    assert.equal(getByText('zai-coding-cn/glm-5.3').tagName, 'CODE');
    assert.equal(getByText('assistant:openSession').closest('a')?.pathname, '/session/session-1');
    getByText('Pi · fixture-model');
    fireEvent.click(getByText('Summary'));
    fireEvent.click(getByRole('button', { expanded: false }));
    fireEvent.click(getByText('/tmp/report.md'));
    fireEvent.click(getByText('assistant:reply'));
    assert.deepEqual(opened, ['/tmp/summary.md', '/tmp/report.md']);
    assert.deepEqual(replied, [[12, 'Weekly Report']]);

    rerender(
      <MemoryRouter>
        <AssistantTaskEventCard
          event={{ ...activeEvent, deleted: 1 }}
          onFileOpen={(filePath) => opened.push(filePath)}
          onReply={(id, title) => replied.push([id, title])}
        />
      </MemoryRouter>,
    );
    assert.equal(queryByText('assistant:reply'), null);
    assert.equal(queryByText('assistant:openSession'), null);
    getByText('Weekly Report · assistant:deletedTask');
  });

  it('WorkspaceDirectory refreshes immediately on assistant_settings_changed websocket events', async () => {
    personalAgentApi.workspace
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/old', directory: '/old', target: '/new', error: '' })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/new', directory: '/new', target: '', error: '' })),
      );

    const { findByText } = render(<WorkspaceDirectory />);
    await findByText('movePending');
    assert.equal(personalAgentApi.workspace.mock.calls.length, 1);

    for (const listener of wsListeners) {
      listener({ kind: 'assistant_settings_changed' });
    }

    await waitFor(() => assert.equal(personalAgentApi.workspace.mock.calls.length, 2));
    await findByText('currentDirectory');
  });

  it('WorkspaceDirectory ignores stale out-of-order HTTP responses', async () => {
    let resolveFirst!: (response: Response) => void;
    personalAgentApi.workspace
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/newest', directory: '/newest', target: '', error: '' })),
      );

    const { findByText, queryByText } = render(<WorkspaceDirectory />);
    for (const listener of wsListeners) {
      listener({ kind: 'assistant_settings_changed' });
    }
    await findByText('/newest');

    await act(async () => {
      resolveFirst(
        new Response(JSON.stringify({ displayDirectory: '/stale', directory: '/stale', target: '', error: '' })),
      );
    });
    await findByText('/newest');
    assert.equal(queryByText('/stale'), null);
  });

  it('AssistantSettings retains idempotency requestId across retries and derives provider default permission mode', async () => {
    personalAgentApi.workspace.mockResolvedValue(
      new Response(JSON.stringify({ displayDirectory: '/ws', directory: '/ws', target: '', error: '' })),
    );
    personalAgentApi.settings.mockResolvedValue(
      new Response(
        JSON.stringify({
          provider: 'codex',
          model: '',
          effort: '',
          permissionMode: 'default',
          instructions: 'Initial',
          profile: '',
          memory: '',
        }),
      ),
    );
    personalAgentApi.models.mockResolvedValue(
      new Response(JSON.stringify({ DEFAULT: 'gpt-5', OPTIONS: [{ value: 'gpt-5', label: 'GPT-5' }] })),
    );
    personalAgentApi.saveSettings
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Temporary failure' }), { status: 500 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            provider: 'opencode',
            model: '',
            effort: '',
            permissionMode: 'plan',
            instructions: 'Initial',
            profile: '',
            memory: '',
          }),
        ),
      );

    const { findByLabelText, getByRole, findByText } = renderSettings('?section=execution');
    const executorSelect = await findByLabelText('executor');
    fireEvent.change(executorSelect, { target: { value: 'opencode' } });

    const submitButton = getByRole('button', { name: 'saveSettings' });
    fireEvent.click(submitButton);
    await findByText('Temporary failure');

    // Retry without changing inputs: must keep identical requestId and derived defaultPermissionMode ('plan').
    fireEvent.click(submitButton);
    await waitFor(() => assert.equal(personalAgentApi.saveSettings.mock.calls.length, 2));
    const firstPayload = personalAgentApi.saveSettings.mock.calls[0][0] as {
      requestId: string;
      permissionMode: string;
      provider: string;
    };
    const secondPayload = personalAgentApi.saveSettings.mock.calls[1][0] as {
      requestId: string;
      permissionMode: string;
      provider: string;
    };
    assert.equal(firstPayload.provider, 'opencode');
    assert.equal(firstPayload.permissionMode, 'plan');
    assert.equal(secondPayload.requestId, firstPayload.requestId);
  });

  it('selects an Antigravity model and permission mode only when the settings are saved', async () => {
    const initial = { provider: 'opencode', model: '', effort: '', permissionMode: 'default', instructions: '', profile: '', memory: '' };
    const saved = { ...initial, provider: 'antigravity', model: 'agy-test', permissionMode: 'plan' };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async (provider: string) => Response.json({
      DEFAULT: 'acp-default', OPTIONS: provider === 'antigravity' ? [{ value: 'agy-test', label: 'AGY test' }] : [],
    }));
    personalAgentApi.saveSettings.mockResolvedValue(Response.json(saved));
    const view = renderSettings('?section=execution');
    const executor = await view.findByLabelText('executor');
    assert.equal((executor as HTMLSelectElement).value, 'opencode');
    fireEvent.change(executor, { target: { value: 'antigravity' } });
    await view.findByRole('option', { name: 'AGY test' });
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'agy-test' } });
    fireEvent.change(view.getByLabelText('chat:codex.permissionMode'), { target: { value: 'plan' } });
    assert.equal(personalAgentApi.saveSettings.mock.calls.length, 0);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(personalAgentApi.saveSettings.mock.calls.length, 1));
    expect(personalAgentApi.saveSettings.mock.calls[0][0]).toMatchObject(saved);
  });

  it('saves Pi with a qualified model only after the user changes the assistant executor', async () => {
    const initial = { provider: 'codex', model: '', effort: '', permissionMode: 'default', instructions: '', profile: '', memory: '' };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'pi-default', OPTIONS: [{ value: 'example/test', label: 'example/test' }],
    }));
    personalAgentApi.saveSettings.mockResolvedValue(Response.json({ ...initial, provider: 'pi', model: 'example/test' }));
    const view = renderSettings('?section=execution');
    const executor = await view.findByLabelText('executor');
    assert.equal((executor as HTMLSelectElement).value, 'codex');
    fireEvent.change(executor, { target: { value: 'pi' } });
    await view.findByRole('option', { name: 'example/test' });
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'example/test' } });
    assert.equal(personalAgentApi.saveSettings.mock.calls.length, 0);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => expect(personalAgentApi.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'pi', model: 'example/test', permissionMode: 'default' }),
    ));
  });

  it('task management saves a Pi override to that task without changing assistant defaults', async () => {
    const task = {
      id: 'task-pi', revision: 3, title: 'Choose executor', criteria: '', requirement: '', updated: 1,
      status: 'waiting' as const, model: 'old', provider: 'codex' as const, effort: '', permissionMode: 'default',
      approval: 0, cwd: '', summary: '', question: '', questionId: '',
    };
    personalAgentApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'pi-default', OPTIONS: [{ value: 'service/test', label: 'service/test' }],
    }));
    personalAgentApi.taskCommand.mockResolvedValue(Response.json({ accepted: true }));
    const view = render(<MemoryRouter><TaskDetailView detail={{ task, artifacts: [], runs: [], messages: [] }} refresh={async () => {}} /></MemoryRouter>);
    fireEvent.click(view.getByRole('button', { name: 'taskManagement' }));
    fireEvent.change(view.getByLabelText('executor'), { target: { value: 'pi' } });
    await view.findByRole('option', { name: 'service/test' });
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'service/test' } });
    fireEvent.click(view.getByRole('button', { name: 'saveExecution' }));
    await waitFor(() => expect(personalAgentApi.taskCommand).toHaveBeenCalledWith('task-pi', expect.objectContaining({
      revision: 3, action: 'execution', provider: 'pi', model: 'service/test',
    })));
    expect(personalAgentApi.saveSettings).not.toHaveBeenCalled();
  });

  it('keeps paged archive turns exactly once across retry and a late previous-session settlement', async () => {
    const page = (ids: number[], before: number | null) => Response.json({
      turns: ids.map(id => ({ id, time: id, role: 'assistant', body: 'same reply' })), before,
    });
    personalAgentApi.archive
      .mockResolvedValueOnce(page([3, 4], 3))
      .mockResolvedValueOnce(Response.json({ error: 'temporarily unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(page([1, 2], null))
      .mockResolvedValueOnce(page([4, 5], 4));
    const { result } = renderHook(() => useArchivedMainTurns('mounted-pi'));
    await waitFor(() => expect(result.current.archive.before).toBe(3));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.failed).toBe(true));
    act(() => result.current.loadOlder());
    await waitFor(() => expect(result.current.archive.turns.map(turn => turn.id)).toEqual([1, 2, 3, 4]));
    act(() => wsListeners.forEach(listener => listener({ kind: 'assistant_main_turn_settled' })));
    await waitFor(() => expect(result.current.archive.turns.map(turn => turn.id)).toEqual([1, 2, 3, 4, 5]));
    expect(result.current.archive.before).toBeNull();
    expect(personalAgentApi.archive.mock.calls.map(call => call[1])).toEqual([undefined, 3, 3, undefined]);
  });

  it('useAssistantSession updates displayTitle without reopening the generation or replacing initialTitle', async () => {
    let name = '';
    personalAgentApi.tasks.mockImplementation(async () => Response.json([]));
    personalAgentApi.settings.mockImplementation(async () => Response.json({ name }));
    personalAgentApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 'assistant-1',
          initialTitle: 'Personal Assistant',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Assistant', fullPath: '/assistant' },
            summary: 'Personal Assistant',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );

    const { result } = renderHook(() => useAssistantSession(true, wsSubscribe));
    await waitFor(() => assert.equal(result.current.ready, true));
    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'assistant_settings_changed', executionChanged: false })));
      await waitFor(() => assert.equal(result.current.execution?.displayTitle, next || 'assistant:title'));
      assert.equal(result.current.execution?.initialTitle, 'Personal Assistant');
      assert.equal(personalAgentApi.openSession.mock.calls.length, 1);
    }
  });

  it('AssistantPage exposes generic hostEvent timeline items and syncs React Router hash on transform apply', async () => {
    const taskEvent: AgentTaskEvent = {
      id: 77,
      task: 'task-77',
      title: 'Nightly Check',
      kind: 'question',
      body: 'Approve deploy?',
      time: 2000,
      run: 'run-77',
      artifacts: [],
    };
    personalAgentApi.events.mockResolvedValue(new Response(JSON.stringify([taskEvent])));

    let name = '';
    personalAgentApi.settings.mockImplementation(async () => Response.json({ name }));
    personalAgentApi.tasks.mockImplementation(async () => Response.json([]));
    let capturedExtension: ChatHostExtension | undefined;
    let capturedHash = '';
    function Probe({ onInspect }: { onInspect: (ext: ChatHostExtension | undefined, hash: string) => void }) {
      const extension = useContext(ChatHostExtensionContext);
      const { hash } = useLocation();
      useEffect(() => {
        onInspect(extension, hash);
      }, [extension, hash, onInspect]);
      return <div>probe</div>;
    }

    render(
      <MemoryRouter initialEntries={['/assistant#assistant-reply-77']}>
        <AssistantPage
          sessionState={{
            sessionId: 'fixture-session',
            hasSession: true,
            ready: true,
            error: '',
            execution: {
              provider: 'codex',
              model: 'gpt-5',
              effort: '',
              permissionMode: 'default',
              updateDefaults: () => {},
            },
            retry: () => {},
          }}
        >
          <Probe
            onInspect={(ext, hash) => {
              capturedExtension = ext;
              capturedHash = hash;
            }}
          />
        </AssistantPage>
      </MemoryRouter>,
    );

    await waitFor(() => assert.equal(capturedExtension?.timelineEvents?.length, 1));
    const injected = capturedExtension!.timelineEvents![0];
    assert.deepEqual(injected.hostEvent, {
      id: '77',
      anchorId: 'assistant-event-77',
      authorLabel: 'assistant:title',
      data: taskEvent,
    });
    assert.equal(capturedExtension?.pendingComposerTransform?.id, '77');

    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'assistant_settings_changed' })));
      await waitFor(() => {
        const expected = next || 'assistant:title';
        assert.equal(capturedExtension?.assistantAuthorLabel, expected);
        assert.equal(capturedExtension?.timelineEvents?.[0].hostEvent?.authorLabel, expected);
        assert.equal(capturedExtension?.execution?.displayTitle, expected);
      });
    }
    act(() => {
      capturedExtension?.onComposerTransformApplied?.('77');
    });
    await waitFor(() => assert.equal(capturedHash, '#assistant-event-77'));
    assert.equal(capturedExtension?.pendingComposerTransform, null);
  });

  it('AssistantTaskEventCard scrolls into view when its hash anchor matches', async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const activeEvent: AgentTaskEvent = {
        id: 12,
        task: 'task-1',
        title: 'Weekly Report',
        kind: 'delivery',
        body: 'Draft is ready.',
        time: 1000,
        run: 'run-1',
        artifacts: [],
      };
      render(
        <MemoryRouter initialEntries={['/assistant#assistant-event-12']}>
          <AssistantTaskEventCard event={activeEvent} onReply={() => {}} />
        </MemoryRouter>,
      );
      await waitFor(() => assert.equal(scrollIntoView.mock.calls.length, 1));
      assert.deepEqual(scrollIntoView.mock.calls[0], [{ block: 'center' }]);
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('AssistantPage opens assistantOutputPath in editor when ready and clears location state', async () => {
    personalAgentApi.events.mockResolvedValue(new Response(JSON.stringify([])));
    let currentState: unknown = 'initial';
    function StateProbe({ onState }: { onState: (state: unknown) => void }) {
      const location = useLocation();
      useEffect(() => {
        onState(location.state);
      }, [location.state, onState]);
      return null;
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: '/assistant', state: { assistantOutputPath: '/tmp/report.md' } }]}>
        <AssistantPage
          sessionState={{
            sessionId: 'fixture-session',
            hasSession: true,
            ready: true,
            error: '',
            execution: {
              provider: 'codex',
              model: 'gpt-5',
              effort: '',
              permissionMode: 'default',
              updateDefaults: () => {},
            },
            retry: () => {},
          }}
        >
          <StateProbe onState={(state) => { currentState = state; }} />
        </AssistantPage>
      </MemoryRouter>,
    );
    await waitFor(() => assert.deepEqual(openFileInEditorSpy.mock.calls, [['/tmp/report.md']]));
    await waitFor(() => assert.equal(currentState, null));
  });

  it('useAssistantSession returns a memoized object reference across unrelated re-renders', async () => {
    personalAgentApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 'assistant-1',
          initialTitle: 'Personal Assistant',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Assistant', fullPath: '/assistant' },
            summary: 'Personal Assistant',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );
    const { result, rerender } = renderHook(() => useAssistantSession(true, wsSubscribe));
    await waitFor(() => assert.equal(result.current.ready, true));
    const firstReference = result.current;
    rerender();
    assert.equal(result.current, firstReference);
  });

  it('useAssistantSession never enters ready state when sessionId is empty', async () => {
    personalAgentApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: '',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Assistant', fullPath: '/assistant' },
            summary: 'Personal Assistant',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );
    const { result } = renderHook(() => useAssistantSession(true, wsSubscribe));
    await waitFor(() => assert.ok(result.current.error.length > 0));
    assert.equal(result.current.ready, false);
    assert.equal(result.current.id, '');
  });

  it.each(['scheduled', 'queued', 'running'] as const)('shows the same %s label on list and detail after loading', async (displayStatus) => {
    const task = {
      id: 'reminder', title: 'Reminder', status: 'running', displayStatus,
      updated: Date.now(), nextCheck: 0,
    };
    personalAgentApi.tasks.mockImplementation(async () => Response.json([task]));
    personalAgentApi.taskDetail.mockImplementation(async () => Response.json({ task, runs: [], messages: [], artifacts: [] }));
    const list = render(<MemoryRouter initialEntries={['/assistant/tasks']}><AssistantTasksView /></MemoryRouter>);
    await list.findByText(displayStatus);
    list.unmount();
    const detail = render(<MemoryRouter initialEntries={['/assistant/tasks/reminder']}><AssistantTasksView /></MemoryRouter>);
    await detail.findByText(displayStatus);
  });

  it('deriveAssistantOverview prioritizes paused, attention, active, and upcoming schedule states', () => {
    const baseTask: AgentTask = {
      id: 't1',
      title: 'Weekly Digest',
      requirement: 'req',
      criteria: 'done',
      approval: 0,
      revision: 1,
      status: 'running',
      summary: '',
      question: '',
      questionId: '',
      updated: 1000,
      cwd: '/tmp',
      provider: 'opencode',
      model: 'm1',
      effort: '',
      permissionMode: 'default',
    };

    const idle = deriveAssistantOverview([], { paused: false }, 5000);
    assert.equal(idle.visualState, 'idle');
    assert.equal(idle.attentionCount, 0);

    const activeWithNext = deriveAssistantOverview(
      [{ ...baseTask, nextCheck: 10_000 }],
      { paused: false },
      5000,
    );
    assert.equal(activeWithNext.visualState, 'active');
    assert.equal(activeWithNext.activeCount, 1);
    assert.deepEqual(activeWithNext.nextTrigger, { at: 10_000, title: 'Weekly Digest' });

    const oneSlot = deriveAssistantOverview([
      { ...baseTask, displayStatus: 'scheduled', nextCheck: 10_000 },
      { ...baseTask, id: 'queued', displayStatus: 'queued' },
      { ...baseTask, id: 'active', displayStatus: 'running' },
    ], null, 5000);
    assert.equal(oneSlot.activeCount, 1);
    assert.equal(oneSlot.scheduledCount, 1);

    const attention = deriveAssistantOverview(
      [
        { ...baseTask, id: 't1', status: 'running' },
        { ...baseTask, id: 't2', title: 'Approve Release', status: 'running', question: 'Ship now?', updated: 2000 },
      ],
      { paused: false },
      5000,
    );
    assert.equal(attention.visualState, 'attention');
    assert.equal(attention.attentionCount, 1);
    assert.equal(attention.activeCount, 1);
    assert.equal(attention.latestAttentionTitle, 'Approve Release');

    const paused = deriveAssistantOverview(
      [{ ...baseTask, id: 't2', title: 'Approve Release', status: 'waiting' }],
      { paused: true },
      5000,
    );
    assert.equal(paused.visualState, 'paused');
    assert.equal(paused.paused, true);

    const combined = (tasks: AgentTask[], paused = false, mainSessionRunning = true, unread = true) =>
      deriveAssistantOverview(tasks, { paused }, 5000, { mainSessionRunning, unread }).visualState;
    assert.equal(combined(attention.groups.attention, true), 'paused');
    assert.equal(combined(attention.groups.attention), 'attention');
    assert.equal(combined(activeWithNext.groups.active), 'replying');
    assert.equal(combined(activeWithNext.groups.active, false, false), 'unread');
    assert.equal(combined([{ ...baseTask, displayStatus: 'scheduled', nextCheck: 10_000 }], false, false, false), 'scheduled');
  });

  it('updates all assistant navigation labels on rename and reset without remounting', async () => {
    let name = '';
    personalAgentApi.tasks.mockImplementation(async () => Response.json([]));
    personalAgentApi.settings.mockImplementation(async () => Response.json({ name }));
    const context = { taskId: 't1', taskTitle: 'Independent task', provider: 'pi',
      displayStatus: 'running', runNumber: 1 } as AgentTaskSessionContext;
    const ui = render(<MemoryRouter initialEntries={['/assistant']}>
      <AssistantSidebarCard />
      <AssistantSidebarCard variant="collapsed" />
      <AssistantHeaderChip />
      <TaskSessionIdentity context={context} refresh={vi.fn()} />
      <AssistantPage>chat</AssistantPage>
    </MemoryRouter>);
    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'assistant_settings_changed' })));
      const expected = next || 'assistant:title';
      await waitFor(() => {
        const [card, collapsed, chip, back] = ui.getAllByRole('link', { name: expected });
        expect(card.textContent).toContain(expected);
        expect(collapsed.title).toContain(expected + ' · ');
        expect(chip.title).toBe(expected);
        expect(chip.textContent).toBe(expected);
        expect(back.title).toBe(expected);
        expect(ui.getByRole('navigation', { name: expected })).toBeTruthy();
        expect(ui.getByRole('heading', { name: expected, level: 1 }).title).toBe(expected);
      });
    }
  });

  it('AssistantSidebarCard, AssistantHeaderChip, and AssistantPage reflect live attention and paused banners', async () => {
    personalAgentApi.tasks.mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 't-ask',
            title: 'Approve Release',
            requirement: 'req',
            criteria: 'done',
            approval: 0,
            revision: 1,
            status: 'waiting',
            summary: '',
            question: 'Ship now?',
            questionId: 'q1',
            updated: 2000,
            cwd: '/tmp',
            provider: 'opencode',
            model: 'm1',
            effort: '',
            permissionMode: 'default',
          },
        ]),
      ),
    );
    personalAgentApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: true })));

    const { findByText, getAllByRole } = render(
      <MemoryRouter initialEntries={['/assistant']}>
        <AssistantSidebarCard />
        <AssistantSidebarCard variant="collapsed" />
        <AssistantHeaderChip />
        <AssistantPage>
          <div>chat-body</div>
        </AssistantPage>
      </MemoryRouter>,
    );

    await findByText('pausedBanner');
    await findByText('pausedSubtitle');
    assert.ok(getAllByRole('link').some((link) => link.getAttribute('href') === '/assistant'));
    assert.ok(getAllByRole('link').some((link) => link.getAttribute('href') === '/assistant/settings'));
  });

  it('ExecutionSelect deduplicates Antigravity sentinel defaults, filters presets, handles installed=false/authenticated=null, and forwards workspacePath', async () => {
    personalAgentApi.models.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            DEFAULT: 'acp-default',
            OPTIONS: [
              { value: 'acp-default', label: 'Antigravity CLI default' },
              { value: 'neon', label: 'Neon', effort: { values: [{ value: 'low' }, { value: 'high' }] } },
              { value: 'neon-low', label: 'Neon (low)', presetFor: 'neon', effort: { default: 'low', values: [{ value: 'low' }, { value: 'high' }] } },
              { value: 'neon-high', label: 'Neon (high)', presetFor: 'neon', effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }] } },
            ],
          }),
        ),
      ),
    );
    // 1. Installed but not signed in -> shows warning + Login button + deduplicated options.
    providerAuthStatusApi.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              authenticated: false,
              installed: true,
              email: null,
              method: null,
              error: 'Sign in required.',
            },
          }),
        ),
      ),
    );

    const onChange = vi.fn();
    const view = render(
      <ExecutionSelect
        value={{ provider: 'antigravity', model: 'neon', effort: 'high', permissionMode: 'default' }}
        change={onChange}
        workspacePath="/tmp/task-cwd"
      />,
    );

    await view.findByText('Sign in required.');
    expect(personalAgentApi.models).toHaveBeenCalledWith('antigravity', { workspacePath: '/tmp/task-cwd' });
    const modelSelect = view.getByLabelText('model') as HTMLSelectElement;
    const modelValues = Array.from(modelSelect.options).map((opt) => opt.value);
    assert.deepEqual(modelValues, ['', 'neon']);
    assert.equal(modelSelect.options[0]?.textContent, 'Antigravity CLI default');

    const effortSelect = view.getByLabelText('effort') as HTMLSelectElement;
    assert.equal(effortSelect.disabled, false);

    fireEvent.click(await view.findByText('settings:agents.login.button'));
    assert.equal(view.getByTestId('provider-login-modal').textContent?.includes('login:antigravity'), true);

    fireEvent.click(await view.findByText('close-login'));
    assert.equal(view.queryByTestId('provider-login-modal'), null);
    view.unmount();

    // 2. Saved sentinel value (`acp-default`) still deduplicates without rendering a duplicate default option.
    const savedSentinel = render(
      <ExecutionSelect
        value={{ provider: 'antigravity', model: 'acp-default', effort: '', permissionMode: 'default' }}
        change={onChange}
      />,
    );
    await waitFor(() => {
      const select = savedSentinel.getByLabelText('model') as HTMLSelectElement;
      assert.deepEqual(Array.from(select.options).map((opt) => opt.value), ['', 'neon']);
      assert.equal(select.value, '');
    });
    savedSentinel.unmount();

    // 3. CLI not installed (even when authenticated is true and error is null) -> shows dedicated CLI-not-installed message WITHOUT Login button.
    providerAuthStatusApi.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              authenticated: true,
              installed: false,
              email: null,
              method: 'api_key',
              error: null,
            },
          }),
        ),
      ),
    );
    const missingCli = render(
      <ExecutionSelect
        value={{ provider: 'opencode', model: '', effort: '', permissionMode: 'default' }}
        change={onChange}
      />,
    );
    await missingCli.findByText('settings:agents.cli.notInstalled');
    assert.equal(missingCli.queryByText('settings:agents.login.button'), null);
    missingCli.unmount();

    // 3. Antigravity authenticated === null with verification error -> surfaces warning + Login CTA.
    providerAuthStatusApi.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              authenticated: null,
              installed: true,
              email: null,
              method: null,
              error: 'Could not verify the Antigravity account with agy usage.',
            },
          }),
        ),
      ),
    );
    const indeterminate = render(
      <ExecutionSelect
        value={{ provider: 'antigravity', model: '', effort: '', permissionMode: 'default' }}
        change={onChange}
      />,
    );
    await indeterminate.findByText('Could not verify the Antigravity account with agy usage.');
    await indeterminate.findByText('settings:agents.login.button');
    indeterminate.unmount();
  });

  it('AssistantPage attaches event.provider onto timelineEvents for provider-specific task card avatars', async () => {
    const taskEvent: AgentTaskEvent = {
      id: 42,
      task: 'task-pi-1',
      title: 'Daily Pi Digest',
      run: 'run-1',
      kind: 'delivery',
      body: 'Done',
      time: 1_700_000_000_000,
      provider: 'pi',
      model: 'openai/gpt-5',
      artifacts: [],
    };
    personalAgentApi.events.mockResolvedValue(new Response(JSON.stringify([taskEvent])));
    personalAgentApi.tasks.mockResolvedValue(new Response(JSON.stringify([])));
    personalAgentApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: false })));

    let capturedExtension: ChatHostExtension | undefined;
    function Inspector() {
      const ext = useContext(ChatHostExtensionContext);
      useEffect(() => {
        capturedExtension = ext;
      }, [ext]);
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/assistant']}>
        <AssistantPage
          sessionState={{
            sessionId: 'fixture-session',
            hasSession: true,
            ready: true,
            error: '',
            execution: {
              provider: 'pi',
              model: 'pi-default',
              effort: '',
              permissionMode: 'default',
              updateDefaults: () => {},
            },
            retry: () => {},
          }}
        >
          <Inspector />
        </AssistantPage>
      </MemoryRouter>,
    );

    await waitFor(() => {
      assert.equal(capturedExtension?.timelineEvents?.length, 1);
    });
    assert.equal(capturedExtension?.timelineEvents?.[0]?.provider, 'pi');
    assert.equal(capturedExtension?.timelineEvents?.[0]?.model, 'openai/gpt-5');
  });

  it('AssistantPage suppresses CLI-default sentinel event.model values on timelineEvents', async () => {
    const sentinelEvents: AgentTaskEvent[] = [
      {
        id: 43,
        task: 'task-agy-1',
        title: 'Antigravity Run',
        run: 'run-2',
        kind: 'delivery',
        body: 'Done with default',
        time: 1_700_000_000_001,
        provider: 'antigravity',
        model: 'acp-default',
        artifacts: [],
      },
      {
        id: 44,
        task: 'task-pi-2',
        title: 'Pi Run',
        run: 'run-3',
        kind: 'delivery',
        body: 'Done with Pi default',
        time: 1_700_000_000_002,
        provider: 'pi',
        model: 'pi-default',
        artifacts: [],
      },
    ];
    personalAgentApi.events.mockResolvedValue(new Response(JSON.stringify(sentinelEvents)));
    personalAgentApi.tasks.mockResolvedValue(new Response(JSON.stringify([])));
    personalAgentApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: false })));

    let capturedExtension: ChatHostExtension | undefined;
    function Inspector() {
      const ext = useContext(ChatHostExtensionContext);
      useEffect(() => {
        capturedExtension = ext;
      }, [ext]);
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/assistant']}>
        <AssistantPage
          sessionState={{
            sessionId: 'fixture-session',
            hasSession: true,
            ready: true,
            error: '',
            execution: {
              provider: 'antigravity',
              model: 'acp-default',
              effort: '',
              permissionMode: 'default',
              updateDefaults: () => {},
            },
            retry: () => {},
          }}
        >
          <Inspector />
        </AssistantPage>
      </MemoryRouter>,
    );

    await waitFor(() => {
      assert.equal(capturedExtension?.timelineEvents?.length, 2);
    });
    assert.equal(capturedExtension?.timelineEvents?.[0]?.model, undefined);
    assert.equal(capturedExtension?.timelineEvents?.[1]?.model, undefined);
  });

  it('ExecutionSelect hides raw sentinel values while loading or when model catalog fails', async () => {
    // 1. Loading state: catalog request stays pending; raw `acp-default` must not appear.
    personalAgentApi.models.mockImplementation(() => new Promise<Response>(() => {}));
    const loadingView = render(
      <ExecutionSelect
        value={{ provider: 'antigravity', model: 'acp-default', effort: '', permissionMode: 'default' }}
        change={() => {}}
      />,
    );
    const loadingSelect = loadingView.getByLabelText('model') as HTMLSelectElement;
    assert.equal(loadingSelect.value, '');
    assert.deepEqual(Array.from(loadingSelect.options).map((opt) => opt.value), ['']);
    assert.equal(loadingSelect.options[0]?.textContent, 'loadingModels');
    loadingView.unmount();

    // 2. Failed catalog state: raw `pi-default` must not appear.
    personalAgentApi.models.mockRejectedValue(new Error('Catalog failed'));
    const failedView = render(
      <ExecutionSelect
        value={{ provider: 'pi', model: 'pi-default', effort: '', permissionMode: 'default' }}
        change={() => {}}
      />,
    );
    await failedView.findByText('Catalog failed');
    const failedSelect = failedView.getByLabelText('model') as HTMLSelectElement;
    assert.equal(failedSelect.value, '');
    assert.deepEqual(Array.from(failedSelect.options).map((opt) => opt.value), ['']);
    assert.equal(failedSelect.options[0]?.textContent, 'noModels');
    failedView.unmount();
  });

  it('AssistantSettings treats CLI-default sentinel and empty model as equal for dirty state', async () => {
    const initial = {
      provider: 'antigravity' as const,
      model: 'acp-default',
      effort: '',
      permissionMode: 'default',
      instructions: '',
      profile: '',
      memory: '',
    };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'acp-default',
      OPTIONS: [
        { value: 'acp-default', label: 'Antigravity CLI default' },
        { value: 'neon', label: 'Neon' },
      ],
    }));

    const view = renderSettings('?section=execution');
    await view.findByRole('option', { name: 'Neon' });
    const saveButton = () => view.queryByRole('button', { name: 'saveSettings' });
    assert.equal(saveButton(), null);

    // Changing to a concrete model marks dirty; returning to default (`""`) clears dirty even though saved.model is `acp-default`.
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'neon' } });
    assert.ok(saveButton());

    fireEvent.change(view.getByLabelText('model'), { target: { value: '' } });
    assert.equal(saveButton(), null);
  });

  it('ExecutionSelect refreshes its model dropdown when invalidateProviderModelCatalog fires for its provider', async () => {
    let version = 1;
    personalAgentApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'gpt-5.6-sol',
      OPTIONS: version === 1
        ? [{ value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }]
        : [
          { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
          { value: 'custom/my-codex', label: 'My Custom Codex', isCustom: true },
        ],
    }));

    const view = render(
      <ExecutionSelect
        value={{ provider: 'codex', model: '', effort: '', permissionMode: 'default' }}
        change={() => {}}
      />,
    );

    await view.findByRole('option', { name: 'GPT-5.6 Sol' });
    assert.equal(view.queryByRole('option', { name: 'My Custom Codex' }), null);

    version = 2;
    act(() => {
      invalidateProviderModelCatalog('codex');
    });

    await view.findByRole('option', { name: 'My Custom Codex' });
  });

  it('useAssistantOverview queues a trailing refresh when a WebSocket event arrives mid-flight', async () => {
    let resolveFirstTasks!: (response: Response) => void;
    let callCount = 0;
    personalAgentApi.tasks.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstTasks = resolve;
        });
      }
      return Promise.resolve(Response.json([]));
    });
    personalAgentApi.settings.mockResolvedValue(Response.json({ paused: false }));

    const { result, unmount } = renderHook(() => useAssistantOverview());

    // Initial mount request is in flight; trigger a WS task event before it settles.
    assert.equal(callCount, 1);
    act(() => {
      for (const listener of wsListeners) {
        listener({ kind: 'assistant_task_event' });
      }
    });

    // Resolve the first response with an active running task; the queued trailing fetch must then load the completed empty list.
    await act(async () => {
      resolveFirstTasks(Response.json([
        {
          id: 'task-1',
          title: 'Running check',
          status: 'running',
          updated: 1,
        } satisfies Partial<AgentTask>,
      ]));
    });

    await waitFor(() => {
      assert.equal(callCount, 2);
      assert.equal(result.current.visualState, 'idle');
      assert.equal(result.current.activeCount, 0);
    });

    unmount();
  });

  it('keeps an invalid budget from being submitted from another form section', async () => {
    personalAgentApi.settings.mockResolvedValue(Response.json({ name: 'Nova', provider: 'pi', profile: '', instructions: '', memory: '' }));
    const view = renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('button', { name: 'digestAdvanced' }));
    fireEvent.change(view.getByRole('spinbutton', { name: 'digest_idleMinutes' }), { target: { value: '2' } });
    fireEvent.click(view.getAllByRole('button', { name: 'identityTab' })[0]);
    const save = view.getByRole('button', { name: 'saveSettings' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(view.getByRole('alert').textContent).toContain('digest_idleMinutes');
    fireEvent.click(view.getByRole('button', { name: 'discardChanges' }));
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('opens workspace migration even if the unrelated settings request fails', async () => {
    personalAgentApi.settings.mockRejectedValue(new Error('Settings unavailable'));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ displayDirectory: '/ws' }));
    const view = renderSettings('?section=workspace');
    await view.findByText('/ws');
    expect(view.queryByRole('alert')).toBeNull();
    fireEvent.click(view.getAllByRole('button', { name: 'identityTab' })[0]);
    await view.findByText('Settings unavailable');
  });

  it('retains edits across four sections, isolates migration, and discards all drafts together', async () => {
    const initial = { name: 'Nova', paused: false, provider: 'pi', model: '', effort: '', permissionMode: 'default',
      instructions: '', profile: '', memory: '' };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '/ws' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    personalAgentApi.saveSettings.mockImplementation(async payload => Response.json({ ...initial, ...payload }));
    const view = renderSettings();
    const go = (name: string) => fireEvent.click(view.getAllByRole('button', { name })[0]);
    const save = () => view.queryByRole('button', { name: 'saveSettings' });
    const name = await view.findByLabelText('name');
    expect(save()).toBeNull();
    fireEvent.change(name, { target: { value: 'Sol' } });
    expect(view.getByText('Sol')).toBeTruthy();
    go('executionTab');
    fireEvent.click(view.getByRole('switch', { name: 'pauseScheduling' }));
    go('digestTitle');
    expect(view.getAllByRole('button', { name: 'executionTab' })[0].querySelector('[role="img"]')).not.toBeNull();
    expect(view.getAllByRole('button', { name: 'identityTab' })[0].querySelector('[role="img"]')).not.toBeNull();
    await view.findByText('0 / 20');
    expect(view.getAllByRole('term')).toHaveLength(4);
    const advanced = view.getByRole('button', { name: 'digestAdvanced' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advanced);
    expect(view.getAllByRole('spinbutton')).toHaveLength(3);
    go('workDirectory');
    await view.findByText('currentDirectory');
    expect(save()).toBeNull();
    go('identityTab');
    expect((view.getByLabelText('name') as HTMLInputElement).value).toBe('Sol');
    fireEvent.click(view.getByRole('button', { name: 'discardChanges' }));
    expect(save()).toBeNull();
    expect((view.getByLabelText('name') as HTMLInputElement).value).toBe('Nova');
    go('executionTab');
    const pause = view.getByRole('switch', { name: 'pauseScheduling' });
    expect(pause.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(pause);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await view.findByText('common:messages.savedSuccessfully');
    expect(personalAgentApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ paused: true }));
  });

  it('preselects digest execution without enabling ordinary session summaries', async () => {
    personalAgentApi.settings.mockResolvedValue(Response.json({ provider: 'pi', model: '', effort: '', permissionMode: 'default' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'fixture/light',
      OPTIONS: [{ value: 'fixture/light', label: 'Light model', effort: { values: [{ value: 'medium' }] } }],
    }));
    personalAgentApi.saveSettings.mockImplementation(async payload => Response.json(payload));
    const view = renderSettings('?section=digest');
    const toggle = await view.findByRole('switch', { name: 'digestEnable' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect((view.getByLabelText('executor') as HTMLSelectElement).value).toBe('pi');
    await view.findByRole('option', { name: 'Light model' });
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'fixture/light' } });
    fireEvent.change(view.getByLabelText('effort'), { target: { value: 'medium' } });
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await view.findByText('common:messages.savedSuccessfully');
    expect(personalAgentApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      digest: expect.objectContaining({ enabled: false, provider: 'pi', model: 'fixture/light', effort: 'medium' }),
    }));
    expect((view.getByRole('button', { name: 'digestScan' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not scan an unsaved digest configuration and retries against the saved settings', async () => {
    const initial = { provider: 'pi', model: 'fixture', effort: 'low', permissionMode: 'default',
      instructions: '', memory: '', profile: '' };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({ DEFAULT: 'fixture', OPTIONS: [{ value: 'fixture' }] }));
    personalAgentApi.saveSettings.mockImplementation(async payload => Response.json(payload));
    personalAgentApi.digestBackfill.mockImplementation(async () => Response.json({accepted:true}));
    const view = renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('switch', {name:'digestEnable'}));
    const retry = view.getByRole('button',{name:'digestRetry'}) as HTMLButtonElement;
    assert.equal(retry.disabled,true);
    fireEvent.click(view.getByRole('button',{name:'saveSettings'}));
    await waitFor(()=>assert.equal(retry.disabled,false));
    fireEvent.click(retry);
    await view.findByText('digestQueued');
    expect(personalAgentApi.digestBackfill).toHaveBeenCalledWith(true);
    fireEvent.click(view.getByRole('switch', { name: 'digestTasks' }));
    expect(retry.disabled).toBe(true);
    expect(view.getByText('saveDigestFirst')).toBeTruthy();
  });

  it('can opt into a task limit and clear it to restore parallel execution', async () => {
    const initial = { provider: 'codex', model: '', effort: '', permissionMode: 'default',
      instructions: '', memory: '', profile: '', maxConcurrentRuns: 0 };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    personalAgentApi.saveSettings
      .mockResolvedValueOnce(Response.json({ ...initial, maxConcurrentRuns: 1 }))
      .mockResolvedValueOnce(Response.json(initial));
    const view = renderSettings('?section=execution');
    const limit = await view.findByRole('spinbutton', { name: 'parallelTaskLimit' }) as HTMLInputElement;
    const save = () => view.getByRole('button', { name: 'saveSettings' });
    assert.equal(limit.value, '');
    fireEvent.change(limit, { target: { value: '1' } });
    fireEvent.click(save());
    await waitFor(() => expect(personalAgentApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentRuns: 1 })));
    fireEvent.change(limit, { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(personalAgentApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentRuns: 0 })));
  });

  it('AssistantSettings supports enabling, saving, and resetting a separate task default executor', async () => {
    const initial = {
      provider: 'opencode' as const,
      model: 'openai/gpt-5',
      effort: '',
      permissionMode: 'default',
      taskExecution: null,
      instructions: '',
      profile: '',
      memory: '',
    };
    personalAgentApi.settings.mockResolvedValue(Response.json(initial));
    personalAgentApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    personalAgentApi.models.mockImplementation(async (provider?: string) => {
      if (provider === 'codex') {
        return Response.json({
          DEFAULT: 'gpt-5.6-sol',
          OPTIONS: [{ value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }],
        });
      }
      return Response.json({
        DEFAULT: 'openai/gpt-5',
        OPTIONS: [{ value: 'openai/gpt-5', label: 'GPT-5' }],
      });
    });

    const savedWithTask = {
      ...initial,
      taskExecution: {
        provider: 'codex' as const,
        model: 'gpt-5.6-sol',
        effort: '',
        permissionMode: 'bypassPermissions',
      },
    };
    personalAgentApi.saveSettings
      .mockResolvedValueOnce(Response.json(savedWithTask))
      .mockResolvedValueOnce(Response.json(initial));

    const view = renderSettings('?section=execution');
    const toggle = await view.findByRole('switch', { name: 'taskExecutorSeparate' });
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.ok(view.getByText('taskExecutorInheritHint'));
    assert.equal(view.getAllByLabelText('executor').length, 1);

    // Enable separate task executor and switch it to Codex / gpt-5.6-sol without changing main executor.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    const executorSelects = view.getAllByLabelText('executor');
    assert.equal(executorSelects.length, 2);
    fireEvent.change(executorSelects[1], { target: { value: 'codex' } });

    await waitFor(() => {
      const modelSelects = view.getAllByLabelText('model') as HTMLSelectElement[];
      expect(Array.from(modelSelects[1].options).map((o) => o.value)).toContain('gpt-5.6-sol');
    });
    fireEvent.change(view.getAllByLabelText('model')[1], { target: { value: 'gpt-5.6-sol' } });

    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(personalAgentApi.saveSettings.mock.calls.length, 1));
    expect(personalAgentApi.saveSettings.mock.calls[0][0]).toMatchObject({
      provider: 'opencode',
      model: 'openai/gpt-5',
      taskExecution: {
        provider: 'codex',
        model: 'gpt-5.6-sol',
        effort: '',
        permissionMode: 'bypassPermissions',
      },
    });

    // Disable separate task executor -> sends `taskExecution: null` to inherit main conversation defaults again.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(personalAgentApi.saveSettings.mock.calls.length, 2));
    expect(personalAgentApi.saveSettings.mock.calls[1][0]).toMatchObject({
      provider: 'opencode',
      model: 'openai/gpt-5',
      taskExecution: null,
    });
  });
});
