import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, waitFor, within } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import { SessionInspector } from '@/modules/roz/SessionInspector';
import { RozPage } from '@/modules/roz/RozPage';
import { RozHeaderChip, RozSidebarCard } from '@/modules/roz/RozSidebarCard';
import { RozSettings } from '@/modules/roz/RozSettings';
import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';
import { RozTasksView } from '@/modules/roz/RozTasksView';
import { TaskSessionIdentity } from '@/modules/roz/TaskSessionControls';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import {
  RozTaskEventCard,
  formatRozTaskReplyPrefix,
  replaceRozTaskReplyPrefix,
} from '@/modules/roz/RozTaskEventCard';
import { RozPresenceContext } from '@/modules/roz/context/RozPresenceContext';
import { deriveRozOverview, useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { useArchivedMainTurns } from '@/modules/roz/hooks/useArchivedMainTurns';
import { useTaskSession } from '@/modules/roz/hooks/useTaskSession';
import { useRozSession } from '@/modules/roz/hooks/useRozSession';
import { WorkspaceDirectory } from '@/modules/roz/WorkspaceDirectory';
import {
  invalidateProviderModelCatalog,
  resetProviderModelCatalogCacheForTests,
} from '@/shared/hooks/useProviderModelCatalog';
import { workspacePanels } from '@/modules/roz/utils/workspacePanels';
import type { ChatHostExtension } from '@/shared/types';
import { matchesTaskScope, taskListGroup } from '@shared/roz';
import type { RozDetail, RozTask, RozTaskEvent, RozTaskSessionContext } from '@shared/roz';

vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
const rozApi = vi.hoisted(() => ({
  followups: vi.fn(async () => Response.json({mode:'manual',serverNow:Date.now(),items:[]})),
  workspace: vi.fn(),
  previewWorkspaceMove: vi.fn(),
  moveWorkspace: vi.fn(),
  settings: vi.fn(),
  digestStatus: vi.fn(),
  consolidationStatus: vi.fn(), consolidate: vi.fn(), undoConsolidation: vi.fn(),
  contextHistory: vi.fn(), contextHistoryDiff: vi.fn(), restoreContext: vi.fn(),
  digestBackfill: vi.fn(), digestItems: vi.fn(), digestExclude: vi.fn(), digestRerun: vi.fn(),
  saveSettings: vi.fn(),
  memoryTopic: vi.fn(), saveMemoryTopic: vi.fn(), deleteMemoryTopic: vi.fn(),
  tasks: vi.fn(),
  taskList: vi.fn(),
  taskCommand: vi.fn(),
  taskDetail: vi.fn(),
  taskSession: vi.fn(),
  models: vi.fn(),
  openSession: vi.fn(),
  events: vi.fn(),
  archive: vi.fn(),
}));

const wsListeners = vi.hoisted(() => new Set<(event: { kind?: string; executionChanged?: boolean; titleChanged?: boolean }) => void>());

const providerAuthStatusApi = vi.hoisted(() => vi.fn());
const projectsApi = vi.hoisted(() => vi.fn(async () => Response.json([{ fullPath: '/fixture/project' }])));

vi.mock('@/shared/api', () => ({
  api: {
    roz: rozApi,
    projects: projectsApi,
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
    ObservedTranscript: ({ sessionId }: { sessionId: string }) => <div>observing:{sessionId}</div>,
  };
});

vi.mock('@/modules/project-creation-wizard', () => ({
  WorkspacePathField: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <input aria-label="workspace-path" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const mockT = vi.hoisted(() => (key: string, options?: { count?: number; title?: string }) => {
  if (key.endsWith('Subtitle') || key.startsWith('status')) {
    return [key, options?.count ?? options?.title].filter(Boolean).join(':');
  }
  return key;
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT, i18n: { language: 'en' } }),
}));

function mockList(rows: unknown[]) {
  rozApi.taskList.mockImplementation(async ({ query = '', scope = 'all', offset = 0, limit = 30 } = {}) => {
    const now = Date.now();
    const matches = (rows as RozTask[]).filter(row => !query || row.title.toLowerCase().includes(query.toLowerCase()));
    const filtered = (key: Parameters<typeof matchesTaskScope>[1]) => matches.filter(row => matchesTaskScope(row, key, now));
    const keys = ['all', 'active', 'closed', 'scheduled', 'attention'] as const;
    const counts = Object.fromEntries(keys.map(key => [key, filtered(key).length]));
    const paged = query || scope === 'closed';
    const all = paged ? filtered(scope) : matches.filter(task => taskListGroup(task) !== 'closed');
    const items = paged ? all.slice(offset, offset + limit) : all;
    const nextOffset = offset + items.length < all.length ? offset + items.length : null;
    return Response.json({ items: items.map(item => ({ ...item, updated: item.updated ?? 1 })), counts,
      closedCount: counts.closed, total: all.length, nextOffset, now });
  });
}

function renderSettings(section = '') {
  return render(<MemoryRouter initialEntries={['/roz/settings' + section]}><RozSettings /></MemoryRouter>);
}

describe('roz UI', () => {
  beforeEach(() => {
    resetProviderModelCatalogCacheForTests();
    rozApi.workspace.mockReset();
    rozApi.previewWorkspaceMove.mockReset();
    rozApi.moveWorkspace.mockReset();
    rozApi.settings.mockReset();
    rozApi.consolidationStatus.mockImplementation(async () => Response.json({running:false}));
    rozApi.contextHistory.mockImplementation(async () => Response.json([]));
    rozApi.digestStatus.mockImplementation(async () => Response.json({readyCount:0,pendingCount:0,failedCount:0,skippedCount:0,hourlyUsed:0,maxPerHour:20}));
    rozApi.saveSettings.mockReset();
    rozApi.tasks.mockReset();
    rozApi.taskList.mockReset();
    rozApi.taskCommand.mockReset();
    rozApi.models.mockReset();
    rozApi.openSession.mockReset();
    rozApi.events.mockReset();
    rozApi.archive.mockImplementation(async () => Response.json({ turns: [], before: null }));
    providerAuthStatusApi.mockReset();
    providerAuthStatusApi.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ data: { authenticated: true, installed: true, email: 'u@example.com', method: 'oauth' } })),
      ),
    );
    openFileInEditorSpy.mockReset();
    wsListeners.clear();
  });

  it('keeps a task read-only through slow navigation and failed lookups; a confirmed absence unlocks normal chat', async () => {
    let resolve!: (response: Response) => void;
    rozApi.taskSession.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
      .mockResolvedValueOnce(Response.json({ taskId: 'B' }))
      .mockResolvedValueOnce(Response.json({ error: 'offline' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(null));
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

  it('publishes a slow context before one trailing refresh and aborts only on navigation or unmount', async () => {
    const requests: { resolve: (value: Response) => void; signal: AbortSignal }[] = [];
    rozApi.taskSession.mockImplementation((_id, { signal }) => new Promise<Response>(resolve => requests.push({ signal, resolve })));
    const view = renderHook((id: string) => useTaskSession(id), { initialProps: 'first' });
    try {
      for (let i = 0; i < 10; i++) void view.result.current.refresh();
      expect(requests).toHaveLength(1);
      expect(requests[0].signal.aborted).toBe(false);
      await act(async () => requests[0].resolve(Response.json({ taskId: 'first' })));
      expect(view.result.current.context?.taskId).toBe('first');
      expect(requests).toHaveLength(2);
      void view.result.current.refresh();
      view.rerender('second');
      expect(requests[1].signal.aborted).toBe(true);
      await act(async () => requests[1].resolve(Response.json({ taskId: 'stale' })));
      expect(requests).toHaveLength(3);
      expect(view.result.current.context).toBeUndefined();
      view.unmount();
      expect(requests[2].signal.aborted).toBe(true);
    } finally {
      view.unmount();
      rozApi.taskSession.mockReset();
    }
  });

  it.each([false, true])('shows only the current inspector title without a review session (compact: %s)', async compact => {
    const tasks = [
      { id: 'one', title: 'Old title', latestSessionId: 'exec' },
      { id: 'two', title: 'Other task', latestSessionId: 'other', latestReviewSessionId: 'review' },
    ] as RozTask[];
    rozApi.taskSession.mockResolvedValueOnce(Response.json({
      taskId: 'one', taskTitle: 'Current title', provider: 'pi', displayStatus: 'running', runNumber: 1,
    }));
    const view = render(<MemoryRouter><SessionInspector compact={compact} sessionId="exec" tasks={tasks}
      onSelectSession={vi.fn()} onClose={vi.fn()} /></MemoryRouter>);
    await view.findByText('observing:exec');
    expect(view.container.querySelector('select, optgroup, [aria-pressed]')).toBeNull();
    const title = view.getByRole('link', { name: 'taskDetails' });
    expect(title.getAttribute('href')).toBe('/roz/tasks/one');
    expect(title.title).toBe('Current title');
    expect(title.textContent).toBe('Current title');
    expect(view.queryByText('Other task')).toBeNull();
  });

  it('keeps the inspector available when dismissing a rejected stop', async () => {
    const session = { taskId: 'one', taskTitle: 'Build', provider: 'pi', runState: 'active', runId: 'run',
      status: 'running', displayStatus: 'running', runNumber: 1, revision: 7 };
    rozApi.taskSession.mockResolvedValueOnce(Response.json(session)).mockResolvedValueOnce(Response.json(session));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ error: 'Revision conflict' }, { status: 409 }));
    const close = vi.fn();
    const view = render(<MemoryRouter><SessionInspector sessionId="exec"
      tasks={[{ id: 'one', title: 'Build', latestSessionId: 'exec' } as RozTask]}
      onSelectSession={vi.fn()} onClose={close} onQuote={vi.fn()} /></MemoryRouter>);
    fireEvent.click(await view.findByRole('button', { name: 'chat:input.stop' }));
    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('Revision conflict');
    fireEvent.click(within(alert).getByRole('button', { name: 'common:buttons.close' }));
    expect(view.queryByRole('alert')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(view.getByRole('link', { name: 'fullPage' }).getAttribute('href')).toBe('/session/exec');
  });

  it('switches both ways within the compact inspector and marks the selected session', async () => {
    const task = { id: 'one', title: 'Build', latestSessionId: 'exec', latestReviewSessionId: 'review' } as RozTask;
    const select = vi.fn();
    const inspector = (id: string) => {
      rozApi.taskSession.mockResolvedValueOnce(Response.json({
        taskId: task.id, taskTitle: task.title, provider: 'pi', displayStatus: 'running', runNumber: 1,
      }));
      return <MemoryRouter><SessionInspector compact sessionId={id} tasks={[task]}
        onSelectSession={select} onClose={vi.fn()} /></MemoryRouter>;
    };
    const view = render(inspector('exec'));
    await view.findByText('observing:exec');
    expect(view.queryByRole('combobox')).toBeNull();
    expect(view.getByRole('link', { name: 'taskDetails' }).getAttribute('href')).toBe('/roz/tasks/one');
    expect(view.getByRole('button', { name: 'executorRole', pressed: true })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'reviewerRole', pressed: false }));
    expect(select).toHaveBeenCalledWith('review', task);
    view.rerender(inspector('review'));
    await view.findByText('observing:review');
    expect(view.getByRole('link', { name: 'fullPage' }).getAttribute('href')).toBe('/session/review');
    expect(view.getByRole('button', { name: 'reviewerRole', pressed: true })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'executorRole', pressed: false }));
    expect(select).toHaveBeenLastCalledWith('exec', task);
  });

  it.each([
    { wide: false, mobile: false, split: false },
    { wide: true, mobile: true, split: false },
    { wide: true, mobile: false, split: true },
  ])('offers task card actions for the available split (wide: $wide, mobile: $mobile)', ({ wide, mobile, split }) => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: wide, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const event = { id: 42, task: 'one', title: 'Report', kind: 'progress', body: 'Update',
      sessionId: 'original', artifacts: [], run: 'run', time: 1 } satisfies RozTaskEvent;
    const reply = vi.fn();
    const view = render(<MemoryRouter initialEntries={['/roz']}>
      <RozPage isMobile={mobile}><RozTaskEventCard event={event} onReply={reply} /></RozPage>
    </MemoryRouter>);
    const controls = view.container.querySelector('.roz-card-controls')!;
    expect(Array.from(controls.children, child => child.textContent)).toEqual(split
      ? ['roz:reply', 'roz:inspectOnRight', 'roz:fullPage']
      : ['roz:reply', 'roz:openSession']);
    expect(controls.querySelector('a')?.getAttribute('href')).toBe('/session/original');
    fireEvent.click(view.getByRole('button', { name: 'roz:reply' }));
    expect(reply).toHaveBeenCalledWith(42, 'Report');
  });

  describe('Markdown task links', () => {
    function openChat(body: string, wide = true, mobile = false) {
      vi.spyOn(window, 'matchMedia').mockReturnValue({
        matches: wide, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      } as unknown as MediaQueryList);
      function Location() {
        const { pathname, search, hash } = useLocation();
        return <output data-testid="location">{pathname + search + hash}</output>;
      }
      return render(<MemoryRouter initialEntries={['/roz']}>
        <RozPage isMobile={mobile}>
          <TaskMarkdown>{body}</TaskMarkdown>
          <Link to="/roz/tasks/build">ordinary link</Link>
        </RozPage>
        <Location />
      </MemoryRouter>);
    }

    beforeEach(() => {
      rozApi.tasks.mockImplementation(async () => Response.json([]));
      rozApi.taskDetail.mockReset();
      rozApi.taskSession.mockReset().mockImplementation(async () => Response.json({
        taskId: 'build', provider: 'pi', displayStatus: 'running', runNumber: 1,
      }));
    });

    afterEach(() => {
      workspacePanels.delete('roz:');
      vi.restoreAllMocks();
      rozApi.taskSession.mockReset();
      rozApi.taskDetail.mockReset();
    });

    it('keeps a queued task in the same pane until its session arrives', async () => {
      const task = { id: 'build', title: 'My build', status: 'queued', latestSessionId: '' };
      rozApi.tasks.mockImplementation(async () => Response.json([task]));
      const view = openChat('[inspect](/assistant/tasks/build)');
      await view.findByRole('button', { name: 'statusActive:1' });
      fireEvent.click(view.getByText('inspect'));
      const pane = view.getByRole('complementary');
      expect(within(pane).getByText('queued')).toBeTruthy();
      expect(within(pane).getByText('My build').getAttribute('href')).toBe('/roz/tasks/build');
      expect(rozApi.taskDetail).not.toHaveBeenCalled();
      expect(rozApi.taskSession).not.toHaveBeenCalled();
      Object.assign(task, { status: 'running', latestSessionId: 'exec' });
      await act(async () => wsListeners.forEach(fn => fn({ kind: 'roz_task_event' })));
      await within(pane).findByText('observing:exec');
      expect(view.getByTestId('location').textContent).toBe('/roz');
      fireEvent.click(within(pane).getByRole('link', { name: 'taskDetails' }));
      expect(view.getByTestId('location').textContent).toBe('/roz/tasks/build');
    });

    it('gets a missing task once and follows the overview instead of a late response', async () => {
      let finish!: (response: Response) => void;
      rozApi.taskDetail.mockReturnValue(new Promise<Response>(done => { finish = done; }));
      const view = openChat('[inspect](/roz/tasks/build)');
      fireEvent.click(view.getByText('inspect'));
      expect(rozApi.taskDetail).toHaveBeenCalledWith('build', expect.anything());
      rozApi.tasks.mockImplementation(async () => Response.json([
        { id: 'build', status: 'running', title: 'Fresh', latestSessionId: 'live' },
      ]));
      await act(async () => wsListeners.forEach(fn => fn({ kind: 'roz_task_event' })));
      await view.findByText('observing:live');
      await act(async () => finish(Response.json({ task: { id: 'build', latestSessionId: 'old' } })));
      expect(view.getByText('observing:live')).toBeTruthy();
      expect(rozApi.taskDetail).toHaveBeenCalledTimes(1);
    });

    it('does not show a stale off-page summary after the task is deleted', async () => {
      rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task: {
        id: 'build', title: 'Pending', status: 'queued',
      } }));
      const view = openChat('[inspect](/roz/tasks/build)');
      fireEvent.click(view.getByText('inspect'));
      await view.findByText('Pending');
      const deletion = { kind: 'roz_task_deleted', taskId: 'build' };
      await act(async () => wsListeners.forEach(fn => fn(deletion)));
      expect(view.getByText('deletedTask')).toBeTruthy();
      expect(view.queryByText('Pending')).toBeNull();
      expect(workspacePanels.get('roz:')).toBeUndefined();
    });

    it('does not reopen a closed pane when the task arrives late', async () => {
      let finish!: (response: Response) => void;
      rozApi.taskDetail.mockReturnValue(new Promise<Response>(done => { finish = done; }));
      const view = openChat('[inspect](/roz/tasks/build)');
      fireEvent.click(view.getByText('inspect'));
      fireEvent.click(within(view.getByRole('complementary')).getByRole('button', { name: 'common:buttons.close' }));
      await act(async () => finish(Response.json({ task: { id: 'build', latestSessionId: 'late' } })));
      expect(view.queryByRole('complementary')).toBeNull();
      expect(rozApi.taskSession).not.toHaveBeenCalled();
    });

    it('uses a session outside the overview without a second detail lookup', async () => {
      rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task: {
        id: 'build', status: 'completed', title: 'Older build', latestSessionId: 'historical',
      } }));
      const view = openChat('[inspect](/roz/tasks/build)');
      fireEvent.click(view.getByText('inspect'));
      await view.findByText('observing:historical');
      expect(view.getByText('Older build')).toBeTruthy();
      expect(rozApi.taskDetail).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['reminder', 200, 'Reminder delivered'],
      ['deleted', 404, 'deletedTask'],
      ['offline', 503, 'common:messages.networkError'],
    ] as const)('keeps task details available without a transcript: %s', async (_, status, message) => {
      rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task: {
        id: 'build', title: 'Reminder', status: 'completed', summary: 'Reminder delivered',
      } }, { status }));
      const view = openChat('[inspect](/roz/tasks/build)');
      fireEvent.click(view.getByText('inspect'));
      const pane = within(view.getByRole('complementary'));
      await pane.findByText(message);
      expect(pane.getByRole('link', { name: 'fullPage' }).getAttribute('href')).toBe('/roz/tasks/build');
      expect(rozApi.taskSession).not.toHaveBeenCalled();
      expect(workspacePanels.get('roz:')).toBeUndefined();
      fireEvent.click(pane.getByRole('button', { name: 'common:buttons.close' }));
      expect(view.queryByRole('complementary')).toBeNull();
    });

    it('leaves modified clicks and middle clicks to the browser', () => {
      const view = openChat('[inspect](/roz/tasks/build)');
      const link = view.getByText('inspect');
      // Observe the browser's default before cancelling it for jsdom.
      const defaults: boolean[] = [];
      const check = (event: MouseEvent) => { defaults.push(event.defaultPrevented); event.preventDefault(); };
      for (const options of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        document.addEventListener('click', check, { once: true });
        fireEvent.click(link, options);
      }
      expect(defaults).toEqual([false, false, false, false, false]);
      expect(view.queryByRole('complementary')).toBeNull();
      expect(rozApi.taskDetail).not.toHaveBeenCalled();
    });

    it.each([
      ['narrow', '/roz/tasks/build'], ['mobile', '/roz/tasks/build'], ['ordinary link', '/roz/tasks/build'],
      ['artifact', '/roz/tasks/build#artifact-a'], ['review', '/roz/tasks/build/review'],
      ['query', '/roz/tasks/build?tab=logs'], ['session', '/session/exec'],
    ])('preserves full-page navigation: %s', (mode, href) => {
      const view = openChat('[inspect](' + href + ')', mode !== 'narrow', mode === 'mobile');
      fireEvent.click(view.getByText(mode === 'ordinary link' ? mode : 'inspect'));
      expect(view.getByTestId('location').textContent).toBe(href);
      expect(view.queryByRole('complementary')).toBeNull();
    });
  });

  it('follows live task roles and native replacements unless the inspector pins a session', async () => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const task = { id: 'one', title: 'Build', status: 'running', provider: 'pi', latestSessionId: 'exec',
      latestReviewSessionId: '', activeSessionRole: 'reviewer', reviewPolicy: null as RozTask['reviewPolicy'] };
    rozApi.tasks.mockImplementation(async () => Response.json([task]));
    rozApi.taskSession.mockImplementation(async (id: string) => Response.json({
      taskId: 'one', role: id.startsWith('review') ? 'reviewer' : 'executor',
      provider: 'pi', model: 'test', displayStatus: 'running', runNumber: 1,
    }));
    const event = { id: 42, task: 'one', title: 'Report', kind: 'progress', body: 'Update', sessionId: 'retired', artifacts: [], run: 'run', time: 1 } satisfies RozTaskEvent;
    const mount = () => render(<MemoryRouter initialEntries={['/roz']}><RozPage>
      <RozTaskEventCard event={event} onReply={vi.fn()} />
    </RozPage></MemoryRouter>);
    const update = async (changes: Partial<typeof task>) => {
      Object.assign(task, changes);
      await act(async () => {
        for (const listener of [...wsListeners]) listener({ kind: 'roz_task_event' });
      });
    };
    try {
      const view = mount();
      const chip = await view.findByRole('button', { name: 'statusActive:1' });
      fireEvent.click(chip);
      fireEvent.click(view.getByRole('button', { name: 'inspectOnRight', description: 'Build' }));
      await view.findByText('observing:exec');
      expect(view.getByRole('button', { name: 'roz:observing' }).getAttribute('aria-pressed')).toBe('true');
      expect(view.getByRole('link', { name: 'roz:fullPage' }).getAttribute('href')).toBe('/session/retired');
      await update({ title: 'Build patch', reviewPolicy: { enabled: true, round: 0, maxRounds: 3 } });
      await view.findByTitle('Build patch');
      expect(view.getByText('reviewerRole 0/3')).toBeTruthy();
      await update({ latestReviewSessionId: 'review', reviewPolicy: null });
      expect(view.queryByText('reviewerRole 0/3')).toBeNull();
      await view.findByText('observing:review');
      await update({ latestReviewSessionId: 'review2' });
      await view.findByText('observing:review2');
      fireEvent.click(view.getByRole('button', { name: 'executorRole', pressed: false }));
      await view.findByText('observing:exec');
      fireEvent.click(chip);
      expect(view.getByRole('button', { name: 'inspectOnRight', description: 'Build patch' }).getAttribute('aria-pressed')).toBe('false');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(view.getByRole('button', { name: 'roz:inspectOnRight' }).getAttribute('aria-pressed')).toBe('false');
      await update({ latestSessionId: 'exec2', latestReviewSessionId: 'review3' });
      expect(view.getByText('observing:exec')).toBeTruthy();
      view.unmount();
      const restored = mount();
      await restored.findByText('observing:exec');
      fireEvent.click(restored.getByRole('button', { name: 'reviewerRole', pressed: false }));
      await restored.findByText('observing:review3');
      await update({ activeSessionRole: 'executor' });
      await restored.findByText('observing:exec2');
      fireEvent.click(restored.getByRole('button', { name: 'reviewerRole', pressed: false }));
      await restored.findByText('observing:review3');
      fireEvent.click(restored.getByRole('button', { name: 'roz:inspectOnRight' }));
      await restored.findByText('observing:exec2');
      await update({ latestSessionId: 'exec3' });
      await restored.findByText('observing:exec3');
      restored.unmount();
      task.activeSessionRole = 'reviewer';
      const follow = mount();
      await follow.findByText('observing:review3');
      expect(rozApi.taskSession.mock.calls.map(([id]) => id)).not.toContain('retired');
      follow.unmount();
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
      rozApi.taskSession.mockReset();
    }
  });

  it('restores the chosen task role across routes, prioritizes a new pick and forgets a closed inspector', async () => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const tasks = [
      { id: 'one', title: 'First', status: 'running', provider: 'pi', latestSessionId: 'exec', latestReviewSessionId: 'review' },
      { id: 'two', title: 'Second', status: 'running', provider: 'pi', latestSessionId: 'next' },
    ];
    rozApi.tasks.mockImplementation(async () => Response.json(tasks));
    rozApi.taskSession.mockImplementation(async (id: string) => Response.json({
      taskId: id === 'next' ? 'two' : 'one', role: id === 'review' ? 'reviewer' : 'executor',
      provider: 'pi', model: 'test', displayStatus: 'running', runNumber: 1,
    }));
    const mount = () => render(<MemoryRouter initialEntries={['/roz']}><RozPage>chat</RozPage></MemoryRouter>);
    try {
      const first = mount();
      fireEvent.click(await first.findByRole('button', { name: 'statusActive:2' }));
      fireEvent.click(first.getByRole('button', { name: 'inspectOnRight', description: 'First' }));
      await first.findByText('observing:exec');
      fireEvent.click(first.getByRole('button', { name: 'reviewerRole', pressed: false }));
      await first.findByText('observing:review');
      first.unmount();
      expect(workspacePanels.get('roz:')).toEqual({ kind: 'task', taskId: 'one', role: 'reviewer', pinnedSessionId: 'review' });
      const restored = mount();
      await restored.findByText('observing:review');
      fireEvent.click(restored.getByRole('button', { name: 'statusActive:2' }));
      fireEvent.click(restored.getByRole('button', { name: 'inspectOnRight', description: 'Second' }));
      await restored.findByText('observing:next');
      expect(workspacePanels.get('roz:')).toMatchObject({ taskId: 'two', role: 'executor' });
      fireEvent.click(restored.getByRole('button', { name: 'common:buttons.close' }));
      expect(workspacePanels.get('roz:')).toBeUndefined();
      restored.unmount();
      const closed = mount();
      await closed.findByRole('button', { name: 'statusActive:2' });
      expect(closed.queryByRole('complementary')).toBeNull();
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
      rozApi.taskSession.mockReset();
    }
  });

  it('honours explicit inspector navigation over an old cached task', async () => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    workspacePanels.set('roz:', { kind: 'task', taskId: 'old', role: 'executor' });
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    rozApi.taskSession.mockImplementation(async () => Response.json({
      taskId: 'chosen', role: 'reviewer', provider: 'pi', model: 'test', displayStatus: 'running',
    }));
    try {
      const view = render(<MemoryRouter initialEntries={[{ pathname: '/roz', state: { rozObserveSessionId: 'picked' } }]}>
        <RozPage>chat</RozPage>
      </MemoryRouter>);
      await view.findByText('observing:picked');
      expect(workspacePanels.get('roz:')).toMatchObject({ taskId: 'chosen', role: 'reviewer' });
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
      rozApi.taskSession.mockReset();
    }
  });

  it('resolves a historical event beyond the first overview page without a lookup loop', async () => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    rozApi.tasks.mockImplementation(async (_, offset) => Response.json(offset
      ? [{ id: 'older', latestSessionId: 'exec', latestReviewSessionId: 'review', activeSessionRole: 'reviewer' }]
      : Array.from({ length: 200 }, (_, i) => ({ id: String(i), status: 'completed' }))));
    rozApi.taskSession.mockImplementation(async (id: string) => Response.json({
      taskId: 'older', role: id === 'review' ? 'reviewer' : 'executor', provider: 'pi', displayStatus: 'completed',
    }));
    try {
      const event = { id: 43, task: 'older', title: 'Archive', kind: 'progress', body: 'Update',
        sessionId: 'old', artifacts: [], run: 'run', time: 1 } satisfies RozTaskEvent;
      const view = render(<MemoryRouter initialEntries={['/roz']}>
        <RozPage><RozTaskEventCard event={event} onReply={vi.fn()} /></RozPage>
      </MemoryRouter>);
      fireEvent.click(view.getByRole('button', { name: 'roz:inspectOnRight' }));
      await view.findByText('observing:review');
      expect(rozApi.taskSession).toHaveBeenCalledWith('old', expect.anything());
      expect(rozApi.tasks.mock.calls.filter(([, offset]) => offset === 200)).toHaveLength(1);
      view.unmount();
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
      rozApi.taskSession.mockReset();
    }
  });

  it('looks beyond a full first page and closes if the optional task binding is gone', async () => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    workspacePanels.set('roz:', { kind: 'task', taskId: 'older', role: 'reviewer' });
    rozApi.tasks.mockImplementation(async (_, offset) => Response.json(offset
      ? [{ id: 'older', latestReviewSessionId: 'older-review' }]
      : Array.from({ length: 200 }, (_, i) => ({ id: String(i), status: 'completed' }))));
    rozApi.taskSession.mockImplementation(async () => Response.json(null));
    try {
      const view = render(<MemoryRouter initialEntries={['/roz']}><RozPage>chat</RozPage></MemoryRouter>);
      await waitFor(() => expect(rozApi.taskSession).toHaveBeenCalledWith('older-review', expect.anything()));
      await waitFor(() => expect(workspacePanels.get('roz:')).toBeUndefined());
      expect(view.queryByRole('complementary')).toBeNull();
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
      rozApi.taskSession.mockReset();
    }
  });

  it.each(['deleted', 'missing', 'narrow', 'mobile', 'explicit'])('guards automatic inspector restore: %s', async mode => {
    const wide = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: mode !== 'narrow', addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const task = { id: 'one', title: 'First', status: 'running', provider: 'pi', latestSessionId: 'exec' };
    rozApi.tasks.mockImplementation(async () => Response.json([
      { ...task, id: 'other', title: 'Other', latestSessionId: 'other' },
      ...(mode === 'missing' ? [] : [{ ...task, deletion: mode === 'deleted' ? 1 : 0 }]),
    ]));
    workspacePanels.set('roz:', { kind: 'task', taskId: 'one', role: 'executor' });
    rozApi.taskSession.mockClear();
    try {
      const state = mode === 'explicit' ? { rozOutputPath: '/work/report' } : null;
      const view = render(<MemoryRouter initialEntries={[{ pathname: '/roz', state }]}>
        <RozPage isMobile={mode === 'mobile'}>chat</RozPage>
      </MemoryRouter>);
      fireEvent.click(await view.findByRole('button', { name: /^statusActive:/ }));
      const group = within(view.getByRole('dialog'));
      expect(group.getByText('Other')).toBeTruthy();
      if (mode === 'narrow' || mode === 'mobile') {
        expect(group.queryByRole('button', { name: 'inspectOnRight' })).toBeNull();
        expect(group.getAllByRole('link', { name: 'openSession' })).toHaveLength(2);
      }
      expect(rozApi.taskSession).not.toHaveBeenCalled();
      expect(view.queryByRole('complementary')).toBeNull();
      if (mode === 'explicit') expect(openFileInEditorSpy).toHaveBeenCalledWith('/work/report');
      if (mode === 'deleted' || mode === 'missing' || mode === 'explicit') expect(workspacePanels.get('roz:')).toBeUndefined();
    } finally {
      wide.mockRestore();
      workspacePanels.delete('roz:');
    }
  });

  describe('inspector width', () => {
    const key = 'roz.inspector.width';
    afterEach(() => localStorage.removeItem(key));

    async function renderInspector(available = 1000) {
      rozApi.taskSession.mockResolvedValueOnce(new Response(null, { status: 404 }));
      const view = render(<MemoryRouter><SessionInspector sessionId="inspected" tasks={[]}
        onSelectSession={vi.fn()} onClose={vi.fn()} onQuote={vi.fn()} /></MemoryRouter>);
      await view.findByText('emptyProcess');
      const pane = view.getByRole('complementary');
      const parent = pane.parentElement!;
      Object.defineProperty(parent, 'clientWidth', { value: available });
      parent.getBoundingClientRect = () => new DOMRect(150, 0, available, 600);
      const separator = view.getByRole('separator', { name: 'resizeInspector' });
      separator.setPointerCapture = vi.fn();
      separator.hasPointerCapture = () => true;
      separator.releasePointerCapture = vi.fn();
      return { pane, separator };
    }

    it.each(['900', 'invalid', '0.19', '0.76'])('ignores legacy or invalid width %s until adjusted', async stored => {
      localStorage.setItem(key, stored);
      const { pane } = await renderInspector();
      expect(pane.style.width).toBe('46%');
      expect(pane.style.minWidth).toBe('320px');
      expect(pane.style.maxWidth).toBe('calc(100% - 320px)');
      expect(localStorage.getItem(key)).toBe(stored);
    });

    it.each([
      ['ltr', 1000, 550, 60],
      ['rtl', 1000, 550, 40],
      ['ltr', 1000, 1150, 32],
      ['ltr', 1000, 150, 68],
      ['ltr', 2000, 2150, 20],
      ['ltr', 2000, 150, 75],
    ] as const)('drags in %s at width %i to x=%i, saving %i%% on release', async (direction, available, clientX, percent) => {
      localStorage.setItem(key, '900');
      const { pane, separator } = await renderInspector(available);
      separator.style.direction = direction;
      fireEvent.pointerDown(separator);
      // jsdom lacks PointerEvent; dispatch a mouse event with the pointer event name for clientX.
      fireEvent(separator, new MouseEvent('pointermove', { bubbles: true, clientX }));
      expect(pane.style.width).toBe(`${percent}%`);
      expect(localStorage.getItem(key)).toBe('900');
      fireEvent.pointerUp(separator);
      expect(localStorage.getItem(key)).toBe(String(percent / 100));
    });

    it.each([
      ['ltr', 'ArrowLeft', 20, 320, 34.4],
      ['ltr', 'ArrowRight', 75, 680, 65.6],
      ['rtl', 'ArrowRight', 20, 320, 34.4],
      ['rtl', 'ArrowLeft', 75, 680, 65.6],
    ] as const)('steps from the CSS-clamped width in %s with %s', async (direction, arrow, initial, actual, expected) => {
      localStorage.setItem(key, String(initial / 100));
      const { pane, separator } = await renderInspector();
      expect(pane.style.width).toBe(`${initial}%`);
      Object.defineProperty(pane, 'offsetWidth', { value: actual });
      separator.style.direction = direction;
      fireEvent.keyDown(separator, { key: arrow });
      fireEvent.keyUp(separator, { key: arrow });
      expect(pane.style.width.endsWith('%')).toBe(true);
      expect(parseFloat(pane.style.width)).toBeCloseTo(expected, 6);
      expect(Number(localStorage.getItem(key))).toBeCloseTo(expected / 100, 6);
    });

    it('resets the preferred width and clears storage on double click', async () => {
      localStorage.setItem(key, '0.6');
      const { pane, separator } = await renderInspector();
      expect(pane.style.width).toBe('60%');
      fireEvent.doubleClick(separator);
      expect(separator.getAttribute('aria-valuenow')).toBe('46');
      expect(pane.style.width).toBe('46%');
      expect(localStorage.getItem(key)).toBeNull();
    });
  });

  it('formats and replaces new and legacy Roz event reply prefixes safely', () => {
    assert.equal(
      formatRozTaskReplyPrefix(42, 'Deploy [v2]\ncheck'),
      '[Deploy \\[v2\\] check](/roz#roz-event-42) ',
    );
    for (const link of ['/roz#roz-event-1', '/assistant#assistant-event-1', '/roz/tasks/t1', '/assistant/tasks/t1']) {
      assert.equal(replaceRozTaskReplyPrefix(`[Old](${link}) follow up`, 9, 'New'), '[New](/roz#roz-event-9) follow up');
      const quoted = `[Old](${link})\n\n> text\n\nanswer`;
      const next = '[New](/roz#roz-event-9)\n\n> text\n\nanswer';
      assert.equal(replaceRozTaskReplyPrefix(quoted, 9, 'New'), next);
    }
  });

  it('keeps artifact paths in tooltips, opens delivered files and hides reply for deleted tasks', () => {
    const opened: string[] = [];
    const replied: Array<[number, string]> = [];
    const activeEvent: RozTaskEvent = {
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
        <RozTaskEventCard
          event={activeEvent}
          onFileOpen={(filePath) => opened.push(filePath)}
          onReply={(id, title) => replied.push([id, title])}
        />
      </MemoryRouter>,
    );

    assert.equal(getByText('主服务实测').tagName, 'STRONG');
    assert.equal(getByText('zai-coding-cn/glm-5.3').tagName, 'CODE');
    assert.equal(getByText('roz:openSession').closest('a')?.pathname, '/session/session-1');
    getByText('Pi · fixture-model');
    assert.equal(getByText('Summary').closest('button')?.title, '/tmp/summary.md');
    assert.equal(queryByText('/tmp/summary.md'), null);
    fireEvent.click(getByRole('button', { expanded: false }));
    const body = getByText('主服务实测');
    assert.equal(body.closest('[data-quote-ignore]'), null);
    assert.equal(body.closest('[data-quote-body]')?.getAttribute('data-quote-prefix'), '[Weekly Report](/roz#roz-event-12) ');
    for (const label of ['Weekly Report', 'Pi · fixture-model', 'Summary', '/tmp/report.md', 'roz:reply', 'roz:openSession']) {
      assert.ok(getByText(label).closest('[data-quote-ignore="true"]'), label);
    }
    fireEvent.click(getByText('/tmp/report.md'));
    fireEvent.click(getByText('roz:reply'));
    assert.deepEqual(opened, ['/tmp/report.md']);
    assert.deepEqual(replied, [[12, 'Weekly Report']]);

    rerender(
      <MemoryRouter>
        <RozTaskEventCard
          event={{ ...activeEvent, deleted: 1 }}
          onFileOpen={(filePath) => opened.push(filePath)}
          onReply={(id, title) => replied.push([id, title])}
        />
      </MemoryRouter>,
    );
    assert.equal(queryByText('roz:reply'), null);
    assert.equal(queryByText('roz:openSession'), null);
    getByText('Weekly Report · roz:deletedTask');
    assert.ok(getByText('主服务实测').closest('[data-quote-body]'));
    assert.equal(getByText('主服务实测').closest('[data-quote-prefix], [data-quote-ignore]'), null);
  });

  it('WorkspaceDirectory refreshes immediately on roz_settings_changed websocket events', async () => {
    rozApi.workspace
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/old', directory: '/old', target: '/new', error: '' })),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/new', directory: '/new', target: '', error: '' })),
      );

    const { findByText } = render(<WorkspaceDirectory />);
    await findByText('movePending');
    assert.equal(rozApi.workspace.mock.calls.length, 1);

    for (const listener of wsListeners) {
      listener({ kind: 'roz_settings_changed' });
    }

    await waitFor(() => assert.equal(rozApi.workspace.mock.calls.length, 2));
    await findByText('currentDirectory');
  });

  it('WorkspaceDirectory ignores stale out-of-order HTTP responses', async () => {
    let resolveFirst!: (response: Response) => void;
    rozApi.workspace
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ displayDirectory: '/newest', directory: '/newest', target: '', error: '' })),
      );

    const { findByText, queryByText } = render(<WorkspaceDirectory />);
    for (const listener of wsListeners) {
      listener({ kind: 'roz_settings_changed' });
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

  it('counts UTF-8 limits, keeps a conflicting draft and explicitly reloads file contents', async () => {
    const initial = { workspacePath: '/fixture', profile: 'old', memory: '', instructions: '', contextVersion: 'v1' };
    rozApi.settings.mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(initial))
      .mockResolvedValueOnce(Response.json({ ...initial, profile: 'latest' }));
    rozApi.saveSettings.mockResolvedValueOnce(Response.json({ code: 'CONTEXT_CONFLICT' }, { status: 409 }));
    const view = renderSettings();
    await view.findByText('/fixture');
    const profile = view.getByLabelText('profile');
    const save = () => view.getByRole('button', { name: 'saveSettings' }) as HTMLButtonElement;
    fireEvent.change(profile, { target: { value: '界'.repeat(2800) } });
    expect(save().disabled).toBe(true);
    fireEvent.change(profile, { target: { value: 'draft' } });
    fireEvent.click(save());
    await view.findByText('contextConflict');
    expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ contextVersion: 'v1', profile: 'draft' }));
    expect(view.getByDisplayValue('draft')).toBeTruthy();
    fireEvent.click(view.getByText('reloadContext'));
    await view.findByDisplayValue('latest');
  });

  it('detects external changes before sending a known-stale draft and syncs live main tools when clean', async () => {
    const initial = { profile: 'first', memory: '', instructions: '', contextVersion: 'v1' };
    rozApi.settings.mockResolvedValueOnce(Response.json(initial))
      .mockResolvedValueOnce(Response.json({ ...initial, profile: 'MCP', contextVersion: 'v2' }))
      .mockResolvedValueOnce(Response.json({ ...initial, profile: 'disk', contextVersion: 'v3' }));
    const view = renderSettings();
    await view.findByDisplayValue('first');
    act(() => wsListeners.forEach(listener => listener({ kind: 'roz_settings_changed', executionChanged: false })));
    fireEvent.change(await view.findByDisplayValue('MCP'), { target: { value: 'draft' } });
    fireEvent.click(view.getByText('saveSettings'));
    await view.findByText('contextConflict');
    expect(rozApi.saveSettings).not.toHaveBeenCalled();
    expect(view.getByDisplayValue('draft')).toBeTruthy();
  });

  it('edits only workspace headers and keeps the original version and draft on conflict', async () => {
    const content = "---\r\n# note\r\nother:  2\r\nroz_path: '/old' # keep\r\n---\r\nBody\n";
    rozApi.settings.mockResolvedValue(Response.json({ profile: '', memory: '', instructions: '',
      memoryTopics: [{ topic: 'work', filename: 'work.md', summary: 'Body', policy: 'summary' }] }));
    rozApi.memoryTopic.mockResolvedValueOnce(Response.json({ content, version: 'v1' }));
    rozApi.saveMemoryTopic.mockResolvedValueOnce(new Response(null, { status: 409 }));
    const view = renderSettings();
    fireEvent.click(await view.findByText('topicSummary'));
    const input = await view.findByLabelText('topicPaths');
    fireEvent.change(input, { target: { value: '~/inc, /opt/team' } });
    fireEvent.change(view.getByLabelText('topicMode'), { target: { value: 'required' } });
    fireEvent.click(view.getByText('common:buttons.save'));
    await view.findByText('contextConflict');
    const expected = content.replace('/old', '~/inc, /opt/team').replace('---\r\nBody', 'roz_mode: required\r\n---\r\nBody');
    expect(rozApi.saveMemoryTopic).toHaveBeenCalledWith('work', expected, 'v1');
    expect((input as HTMLInputElement).value).toBe('~/inc, /opt/team');
    expect(view.getByText('reloadContext')).toBeTruthy();
    expect(rozApi.saveSettings).not.toHaveBeenCalled();
  });

  it('validates the full Markdown draft and leaves ambiguous headers to the raw editor', async () => {
    rozApi.settings.mockResolvedValue(Response.json({ profile: '', memory: '', instructions: '', memoryTopics: [] }));
    const view = renderSettings();
    fireEvent.click(await view.findByText('newTopic'));
    const change = (label: string, value: string) => fireEvent.change(view.getByLabelText(label), { target: { value } });
    const disabled = () => (view.getByText('common:buttons.save').closest('button') as HTMLButtonElement).disabled;
    change('topicName', 'work');
    change('topicBody', '文'.repeat(5458));
    change('topicPaths', '~/inc');
    expect(disabled()).toBe(true);
    change('topicBody', 'Body');
    change('topicPaths', '/a,/b,/c,/d');
    expect(disabled()).toBe(true);
    change('topicPaths', '~/inc');
    expect(disabled()).toBe(false);
    expect((view.getByLabelText('topicBody') as HTMLTextAreaElement).value).toBe('---\nroz_path: ~/inc\n---\nBody');
    change('topicBody', '---\nroz_path: /a\nroz_path: /b\n---\nBody');
    expect(view.queryByLabelText('topicPaths')).toBeNull();
    expect(disabled()).toBe(true);
  });

  it('creates, reads, updates and deletes topics without saving the main form', async () => {
    rozApi.settings.mockResolvedValue(Response.json({ profile: '', memory: '', instructions: '', memoryTopics: [] }));
    rozApi.saveMemoryTopic.mockResolvedValueOnce(Response.json({ version: '1' })).mockResolvedValueOnce(Response.json({ version: '2' }));
    rozApi.memoryTopic.mockImplementation(async () => Response.json({ content: 'one', version: '1' }));
    rozApi.deleteMemoryTopic.mockResolvedValueOnce(Response.json({}));
    const view = renderSettings();
    fireEvent.click(await view.findByText('newTopic'));
    const change = (label: string, value: string) => fireEvent.change(view.getByLabelText(label), { target: { value } });
    change('topicName', '../bad');
    expect((view.getByText('common:buttons.save').closest('button') as HTMLButtonElement).disabled).toBe(true);
    change('topicName', 'work');
    change('topicBody', 'one');
    fireEvent.click(view.getByText('common:buttons.save'));
    fireEvent.click(await view.findByText('work.md'));
    await view.findByDisplayValue('one');
    const markdown = '---\ntitle: "发布"\ndescription: 回滚步骤\n---\nPrivate body';
    change('topicBody', markdown);
    fireEvent.click(view.getByText('common:buttons.save'));
    await view.findByText('发布 · 回滚步骤');
    expect(view.queryByText('---')).toBeNull();
    expect(rozApi.saveMemoryTopic).toHaveBeenLastCalledWith('work', markdown, '1');
    fireEvent.click(view.getByText('work.md'));
    fireEvent.click(await view.findByText('common:buttons.delete'));
    fireEvent.click(view.getByText('confirmTopicDelete'));
    await view.findByText('noTopics');
    expect(rozApi.deleteMemoryTopic).toHaveBeenCalledWith('work', '1');
    expect(rozApi.saveSettings).not.toHaveBeenCalled();
  });

  it('RozSettings retains idempotency requestId and compatible permission mode across retries', async () => {
    rozApi.workspace.mockResolvedValue(
      new Response(JSON.stringify({ displayDirectory: '/ws', directory: '/ws', target: '', error: '' })),
    );
    rozApi.settings.mockResolvedValue(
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
    rozApi.models.mockResolvedValue(
      new Response(JSON.stringify({ DEFAULT: 'gpt-5', OPTIONS: [{ value: 'gpt-5', label: 'GPT-5' }] })),
    );
    rozApi.saveSettings
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Temporary failure' }), { status: 500 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            provider: 'opencode',
            model: '',
            effort: '',
            permissionMode: 'default',
            instructions: 'Initial',
            profile: '',
            memory: '',
          }),
        ),
      );

    const { findByRole, getByRole, findByText } = renderSettings('?section=execution');
    const executorSelect = await findByRole('combobox',{name:'executor'});
    fireEvent.change(executorSelect, { target: { value: 'opencode' } });

    const submitButton = getByRole('button', { name: 'saveSettings' });
    fireEvent.click(submitButton);
    await findByText('Temporary failure');

    // Retry without changing inputs: must keep identical requestId and the inherited mode.
    fireEvent.click(submitButton);
    await waitFor(() => assert.equal(rozApi.saveSettings.mock.calls.length, 2));
    const firstPayload = rozApi.saveSettings.mock.calls[0][0] as {
      requestId: string;
      permissionMode: string;
      provider: string;
    };
    const secondPayload = rozApi.saveSettings.mock.calls[1][0] as {
      requestId: string;
      permissionMode: string;
      provider: string;
    };
    assert.equal(firstPayload.provider, 'opencode');
    assert.equal(firstPayload.permissionMode, 'default');
    assert.equal(secondPayload.requestId, firstPayload.requestId);
  });

  it('selects an Antigravity model and permission mode only when the settings are saved', async () => {
    const initial = { provider: 'opencode', model: '', effort: '', permissionMode: 'default', instructions: '', profile: '', memory: '' };
    const saved = { ...initial, provider: 'antigravity', model: 'agy-test', permissionMode: 'plan' };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async (provider: string) => Response.json({
      DEFAULT: 'acp-default', OPTIONS: provider === 'antigravity' ? [{ value: 'agy-test', label: 'AGY test' }] : [],
    }));
    rozApi.saveSettings.mockResolvedValue(Response.json(saved));
    const view = renderSettings('?section=execution');
    const executor = await view.findByRole('combobox',{name:'executor'});
    assert.equal((executor as HTMLSelectElement).value, 'opencode');
    fireEvent.change(executor, { target: { value: 'antigravity' } });
    await view.findByRole('option', { name: 'AGY test' });
    fireEvent.change(view.getAllByLabelText('model')[0], { target: { value: 'agy-test' } });
    fireEvent.change(view.getByLabelText('chat:codex.permissionMode'), { target: { value: 'plan' } });
    assert.equal(rozApi.saveSettings.mock.calls.length, 0);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(rozApi.saveSettings.mock.calls.length, 1));
    const payload = rozApi.saveSettings.mock.calls[0][0];
    expect(payload).toMatchObject({ provider: saved.provider, model: saved.model, permissionMode: saved.permissionMode });
    for (const key of ['instructions', 'profile', 'memory']) expect(payload).not.toHaveProperty(key);
  });

  it('saves Pi with a qualified model only after the user changes the Roz executor', async () => {
    const initial = { provider: 'codex', model: '', effort: '', permissionMode: 'default', instructions: '', profile: '', memory: '' };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'pi-default', OPTIONS: [{ value: 'example/test', label: 'example/test' }],
    }));
    rozApi.saveSettings.mockResolvedValue(Response.json({ ...initial, provider: 'pi', model: 'example/test' }));
    const view = renderSettings('?section=execution');
    const executor = await view.findByRole('combobox',{name:'executor'});
    assert.equal((executor as HTMLSelectElement).value, 'codex');
    fireEvent.change(executor, { target: { value: 'pi' } });
    await view.findAllByRole('option', { name: 'example/test' });
    fireEvent.change(view.getAllByLabelText('model')[0], { target: { value: 'example/test' } });
    assert.equal(rozApi.saveSettings.mock.calls.length, 0);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'pi', model: 'example/test', permissionMode: 'default' }),
    ));
  });

  const detailTask: RozTask = {
    id: 'detail', title: 'Test task', updated: 1, revision: 3, status: 'waiting', approval: 0,
    provider: 'pi', model: 'test', effort: 'high', permissionMode: 'default', cwd: '/original',
    summary: '', question: 'Proceed?', questionId: 'q', requirement: 'Read the log', criteria: 'No writes',
  };

  function renderDetail(task = detailTask) {
    return render(<MemoryRouter><TaskDetailView detail={{
      task, messages: [], artifacts: [], conversationEvent: 4,
      files: [{ path: '/result', change: 'created' }],
      runs: [{ ...task, role: 'reviewer', state: 'failed', session: 'review', submission: '', error: 'Run failed' }],
    }} refresh={async () => {}} /></MemoryRouter>);
  }

  it('keeps the on-demand diff in task details for a read-only checkout', () => {
    const task = { ...detailTask, status: 'completed', question: '', questionId: '', gitBaseSha: 'abc', gitHeadSha: 'abc' } as const;
    const view = render(<MemoryRouter><TaskDetailView detail={{
      task, messages: [], artifacts: [], files: [], runs: [],
    }} refresh={async () => {}} /></MemoryRouter>);
    expect(within(view.getByRole('banner')).getByRole('button', { name: 'viewCode' })).toBeTruthy();
  });

  it.each(['running', 'completed'] as const)('uses the same session link for a %s task in details', status => {
    const view = renderDetail({
      ...detailTask, status, latestSessionId: 'exec', latestReviewSessionId: 'review',
      activeSessionRole: status === 'running' ? 'executor' : null,
    });
    const header = within(view.getByRole('banner'));
    expect(header.getByRole('link', { name: 'openSession' }).getAttribute('href')).toBe('/session/exec');
    expect(header.getByRole('link', { name: 'viewReviewSession' }).getAttribute('href')).toBe('/session/review');
  });

  it('keeps the reply, requirements and run information visible in the two-column workspace', () => {
    const view = renderDetail();
    expect(view.getByRole('link', { name: 'backToTasks' }).getAttribute('href')).toBe('/roz/tasks');
    const rail = view.getByRole('complementary');
    expect(rail.classList.contains('lg:sticky')).toBe(true);
    expect(rail.parentElement?.classList.contains('lg:grid-cols-[minmax(0,1fr)_340px]')).toBe(true);
    expect(rail.textContent).toContain('high');
    expect(view.getByText(/default/).className).toContain('amber');
    expect(view.getByText('Proceed?').closest('section')?.className).toContain('amber');
    expect(view.getByText('replyInChat').closest('a')?.getAttribute('href')).toBe('/roz#roz-reply-4');
    expect(view.getByRole('button', { name: 'requirements' }).getAttribute('aria-expanded')).toBe('true');
    expect(view.queryByText('runNow')).toBeNull();
    expect(view.queryByText('rotateSession')).toBeNull();
    expect(view.queryByText('taskSchedule')).toBeNull();
    expect(view.queryByRole('button', { name: 'editRequirement' })).toBeNull();
    expect(view.getByText('acceptanceCriteria').parentElement?.textContent).toContain('No writes');
    expect(view.getByText('reviewerRole').closest('li')?.textContent).toContain('#1');
    expect(view.getByText('Run failed').className).toContain('red');
    expect(view.getByText('common:status.failed').querySelector('.rounded-full')).toBeTruthy();
  });

  it.each(['failed', 'interrupted'] as const)('highlights %s and omits absent criteria', status => {
    const view = renderDetail({ ...detailTask, status, summary: 'Problem', question: '', criteria: '' });
    expect(view.getByText('Problem').closest('section')?.className).toContain('red');
    expect(view.queryByText('acceptanceCriteria')).toBeNull();
    expect(view.getByText('executionRequirement')).toBeTruthy();
  });

  it('copies file and workspace paths independently and clears feedback after 1.5 seconds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.useFakeTimers();
    try {
      const view = renderDetail();
      const buttons = view.getAllByRole('button', { name: 'common:fileOperations.copyPath' });
      for (const button of buttons) await act(async () => { fireEvent.click(button); });
      expect(writeText.mock.calls).toEqual([['/result'], ['/original']]);
      act(() => vi.advanceTimersByTime(1499));
      expect(view.getAllByText('chat:codeBlock.copied')).toHaveLength(2);
      act(() => vi.advanceTimersByTime(1));
      expect(view.queryByText('chat:codeBlock.copied')).toBeNull();
    } finally {
      vi.useRealTimers();
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  function editDetail() {
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: 'test', OPTIONS: [] }));
    const view = renderDetail();
    fireEvent.click(view.getByRole('button', { name: 'common:buttons.edit' }));
    return view;
  }

  it('discards inline edits and requires a separate inline confirmation to delete', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const view = editDetail();
      const save = view.getByText('settings:actions.saveChanges') as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      expect(view.getByLabelText('workDirectory').closest('aside')).toBeTruthy();
      fireEvent.change(view.getByLabelText('workDirectory'), { target: { value: '/changed' } });
      expect(save.disabled).toBe(false);
      fireEvent.click(view.getByText('common:buttons.cancel'));
      expect(view.getByText('/original')).toBeTruthy();
      fireEvent.click(view.getByText('common:buttons.edit'));
      fireEvent.click(view.getByText('common:buttons.delete'));
      expect(view.getByText('deleteConfirm')).toBeTruthy();
      expect(confirm).not.toHaveBeenCalled();
      expect(rozApi.taskCommand).not.toHaveBeenCalled();
      rozApi.taskCommand.mockResolvedValueOnce(Response.json({}));
      await act(async () => { fireEvent.click(view.getByText('confirmTopicDelete')); });
      expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', expect.objectContaining({ action: 'delete', revision: 3 }));
    } finally {
      confirm.mockRestore();
    }
  });

  it('saves just the directory when the execution override is reverted', async () => {
    const view = editDetail();
    const mode = view.getByLabelText('chat:codex.permissionMode');
    fireEvent.change(mode, { target: { value: 'plan' } });
    fireEvent.change(mode, { target: { value: 'default' } });
    expect(view.getByText('settings:actions.saveChanges').matches(':disabled')).toBe(true);
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...detailTask, cwd: '', revision: 4 }));
    fireEvent.change(view.getByLabelText('workDirectory'), { target: { value: '' } });
    fireEvent.click(view.getByText('settings:actions.saveChanges'));
    await view.findByText('inheritDirectory');
    expect(rozApi.taskCommand).toHaveBeenCalledTimes(1);
    expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', expect.objectContaining({ action: 'directory', cwd: '' }));
  });

  it('locks the whole editor during save, stops on directory failure and keeps the draft', async () => {
    const view = editDetail();
    let resolve!: (value: Response) => void;
    rozApi.taskCommand.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
    fireEvent.change(view.getByLabelText('workDirectory'), { target: { value: '/bad' } });
    fireEvent.change(view.getByLabelText('chat:codex.permissionMode'), { target: { value: 'plan' } });
    fireEvent.click(view.getByText('settings:actions.saveChanges'));
    expect(view.getByLabelText('executor').matches(':disabled')).toBe(true);
    expect(view.getByText('common:buttons.delete').matches(':disabled')).toBe(true);
    expect(view.getByText('pause').matches(':disabled')).toBe(true);
    resolve(Response.json({ error: 'Unknown directory' }, { status: 400 }));
    expect((await view.findByRole('alert')).textContent).toContain('Unknown directory');
    expect(rozApi.taskCommand).toHaveBeenCalledTimes(1);
    expect((view.getByLabelText('workDirectory') as HTMLInputElement).value).toBe('/bad');
    expect((view.getByLabelText('chat:codex.permissionMode') as HTMLSelectElement).value).toBe('plan');
  });

  it('chains directory and execution revisions and only retries the failed command with the same token', async () => {
    const view = editDetail();
    const moved = { ...detailTask, cwd: '/new', revision: 7 };
    rozApi.taskCommand.mockResolvedValueOnce(Response.json(moved))
      .mockRejectedValueOnce(new Error('Network failure'))
      .mockResolvedValueOnce(Response.json({ ...moved, permissionMode: 'plan', revision: 8 }));
    fireEvent.change(view.getByLabelText('workDirectory'), { target: { value: '/new/' } });
    fireEvent.change(view.getByLabelText('chat:codex.permissionMode'), { target: { value: 'plan' } });
    fireEvent.click(view.getByText('settings:actions.saveChanges'));
    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('Network failure');
    expect(alert.previousElementSibling?.tagName).toBe('HEADER');
    const calls = rozApi.taskCommand.mock.calls;
    expect(calls[0][1]).toMatchObject({ action: 'directory', cwd: '/new/', revision: 3 });
    expect((view.getByLabelText('workDirectory') as HTMLInputElement).value).toBe('/new');
    expect(calls[1][1]).toMatchObject({ action: 'execution', permissionMode: 'plan', revision: 7 });
    expect(calls[1][1].requestId).not.toBe(calls[0][1].requestId);
    fireEvent.click(view.getByText('settings:actions.saveChanges'));
    await view.findByText('common:buttons.edit');
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(calls[1]);
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('hands off a detail file and its line to the visible Roz workspace, not the hidden editor', () => {
    function Destination() {
      const location = useLocation();
      return <output>{JSON.stringify([location.pathname, location.state])}</output>;
    }
    const task = { ...detailTask, requirement: '[结果](file:///tmp/报告.md#L7) [目录](file:///tmp/)' };
    const view = render(<MemoryRouter initialEntries={['/roz/tasks/t']}>
      <TaskDetailView detail={{ task, runs: [], messages: [], artifacts: [] }} refresh={async () => {}} />
      <Destination />
    </MemoryRouter>);
    expect(view.getByText('目录').tagName).toBe('SPAN');
    expect(fireEvent.click(view.getByText('结果'))).toBe(false);
    expect(view.getByRole('status').textContent).toBe(JSON.stringify(['/roz', { rozOutputPath: '/tmp/报告.md', rozOutputLine: 7 }]));
    expect(openFileInEditorSpy).not.toHaveBeenCalled();
  });

  it('renders safe GFM across task details and keeps question navigation separate from body links', () => {
    const markdown = '~~old~~\n\n- [x] checked\n\n| Key |\n| --- |\n| value |\n\n![tracker](/pixel) <iframe src="/raw"></iframe>';
    const task: RozTask = {
      id: 'md', title: 'Markdown', revision: 1, updated: 1, status: 'waiting',
      model: '', provider: 'pi', effort: '', permissionMode: 'default', cwd: '', approval: 0,
      question: markdown, questionId: 'q', summary: '', requirement: markdown, criteria: markdown,
    };
    const view = render(<MemoryRouter><TaskDetailView detail={{
      task, runs: [],
      messages: [{ id: 1, role: 'user', body: markdown, task: task.id, card: '' }],
      questions: [{ id: 2, role: 'question', task: task.id, card: '',
        body: markdown + '\n\n[local](/roz/tasks) [web](https://example.com) [unsafe](javascript:alert)' }],
      artifacts: [{ id: 'doc', version: 1, title: 'Notes', body: markdown }],
    }} refresh={async () => {}} /></MemoryRouter>);
    const blocks = view.container.querySelectorAll('.task-markdown');
    assert.equal(blocks.length, 6);
    for (const block of blocks) {
      assert.equal(block.querySelector('del')?.textContent, 'old');
      assert.ok(block.querySelector('input[type=checkbox]:checked:disabled'));
      assert.equal(block.querySelector('.overflow-x-auto > table td')?.textContent, 'value');
      assert.equal(block.querySelector('img, iframe'), null);
    }
    assert.equal(view.getByText('local').getAttribute('href'), '/roz/tasks');
    assert.equal(view.getByText('web').getAttribute('href'), 'https://example.com');
    assert.ok(!view.getByText('unsafe').getAttribute('href'));
    assert.equal(view.getByText('inConversation').closest('a')?.getAttribute('href'), '/roz#roz-event-2');
    assert.equal(view.container.querySelector('a a, a .prose'), null);
  });

  it('renders a paired draft just once in task activity without removing other identical messages', () => {
    const task = { id: 't', title: 'Draft', status: 'waiting', question: 'Proceed?', updated: 1 } as RozTask;
    const view = render(<MemoryRouter><TaskDetailView detail={{
      task, runs: [], artifacts: [],
      messages: [1, 2].map(id => ({ id, role: 'assistant', body: 'Draft text', task: 't', card: '' })),
      questions: [{ id: 3, role: 'question', task: 't', card: '', summaryMessageId: 2, body: 'Draft text\n\nProceed?' }],
    }} refresh={async () => {}} /></MemoryRouter>);
    expect(view.getAllByText('Draft text')).toHaveLength(2);
    expect(view.getByText('inConversation').closest('a')?.getAttribute('href')).toBe('/roz#roz-event-3');
  });

  it('does not repeat an entire draft already included in the pending prompt', () => {
    const body = 'Draft included\n\nSend?';
    const task = { id: 't', title: 'Draft', status: 'waiting', question: body, updated: 1 } as RozTask;
    const view = render(<MemoryRouter><TaskDetailView detail={{
      task, runs: [], artifacts: [], conversationEvent: 3,
      messages: [{ id: 2, role: 'assistant', body: 'Draft included', task: 't', card: '' }],
      questions: [{ id: 3, role: 'question', task: 't', card: '', summaryMessageId: 2, body }],
    }} refresh={async () => {}} /></MemoryRouter>);
    expect(view.getAllByText('Draft included')).toHaveLength(1);
    expect(view.getByText('replyInChat').closest('a')?.getAttribute('href')).toContain('3');
  });

  it('uses a 00–23 clock for task updates and falls back to local time for unknown zones', () => {
    const task = {
      id: 'clock', revision: 1, title: 'Clock', criteria: '', requirement: '',
      updated: new Date(2026, 0, 1, 0, 5).getTime(), status: 'running' as const,
      nextCheck: new Date(2026, 0, 1, 14, 35).getTime(), trackingZone: 'Invalid/Zone',
      model: '', provider: 'pi' as const, effort: '', permissionMode: 'default',
      approval: 0, cwd: '', summary: '', question: '', questionId: '',
    };
    const view = render(<MemoryRouter><TaskDetailView detail={{ task, artifacts: [], runs: [], messages: [] }} refresh={async () => {}} /></MemoryRouter>);
    expect(view.getByText(/00:05:00/, { selector: 'time' })).toBeTruthy();
    expect(view.getByText(/14:35:00 · Invalid\/Zone/, { selector: 'time' })).toBeTruthy();
  });

  const recurring: RozTask = {
    id: 'routine', revision: 1, title: 'Daily', criteria: 'Original criteria', requirement: 'Original', updated: 1,
    trackingCron: '0 9 * * *', trackingZone: 'Asia/Shanghai', nextCheck: 2000000000000,
    status: 'running', displayStatus: 'scheduled', model: 'old', provider: 'codex', effort: '', permissionMode: 'default',
    approval: 0, cwd: '', summary: '', question: '', questionId: '',
  };

  function recurringPage(task = recurring, detail: Partial<RozDetail> = {}, refresh = async () => {}) {
    return <MemoryRouter><TaskDetailView detail={{ task, artifacts: [], runs: [], messages: [], ...detail }}
      refresh={refresh} /></MemoryRouter>;
  }

  it('validates Sensor JSON, displays the first failure and confirms detaching while probing', async () => {
    const view = render(recurringPage());
    fireEvent.click(view.getByText('sensorConfigure'));
    fireEvent.change(view.getByLabelText('sensorCommand'), { target: { value: '[]' } });
    expect(view.getByText('sensorBind')).toHaveProperty('disabled', true);
    fireEvent.change(view.getByLabelText('sensorCommand'), { target: { value: '["node","scan.js"]' } });
    fireEvent.change(view.getByLabelText('cwd'), { target: { value: '/repo' } });
    fireEvent.change(view.getByLabelText('timeoutSec'), { target: { value: '301' } });
    expect(view.getByText('sensorBind')).toHaveProperty('disabled', true);
    fireEvent.change(view.getByLabelText('timeoutSec'), { target: { value: '10' } });
    const config = { command:['node','scan.js'], cwd:'/repo', timeoutSec:10 };
    const bound = { ...recurring, revision:2, sensorBound:true };
    rozApi.taskCommand.mockResolvedValueOnce(Response.json(bound));
    fireEvent.click(view.getByText('sensorBind'));
    await waitFor(() => expect(view.queryByText('sensorBind')).toBeNull());
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', expect.objectContaining({ revision:1, action:'sensor', sensor:config }));
    const sensor = { config, probing:true, budgetBlocked:false, failures:1, alerted:true,
      recent:[{ at:new Date().toISOString(), durationMs:30, status:'error' as const, reason:'OFFLINE', newEvents:0 }] };
    view.rerender(recurringPage(bound, { sensor }));
    expect(view.getByText('probeNow').closest('button')).toHaveProperty('disabled', true);
    expect(view.getByText('sensorAlert')).toBeTruthy();
    expect(view.getByText(JSON.stringify(config.command))).toBeTruthy();
    expect(view.getByText('sensorHistory').closest('details')).toHaveProperty('open',false);
    fireEvent.click(view.getByText('sensorUnbind'));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...recurring, revision:3 }));
    fireEvent.click(view.getByText('sensorDetach'));
    await waitFor(() => expect(rozApi.taskCommand).toHaveBeenLastCalledWith('routine',
      expect.objectContaining({ action:'sensor', revision:2, sensor:null })));
  });

  it('confirms an idle sensor probe without promising a queued run and locks it on pause or busy', async () => {
    const task = { ...recurring, sensorBound: true };
    const sensor = { config: { command: ['scan'] }, probing: false, budgetBlocked: false, failures: 0, alerted: false, recent: [] };
    const refresh = vi.fn(async () => {});
    const view = render(recurringPage(task, { sensor }, refresh));
    const button = () => view.getByRole('button', { name: 'probeNow' });
    expect(button()).toHaveProperty('disabled', false);
    fireEvent.click(button());
    expect(view.getByText('confirmProbeNow')).toBeTruthy();
    view.rerender(recurringPage(task, { sensor: { ...sensor, probing: true } }, refresh));
    expect(view.getByText('common:buttons.confirm')).toHaveProperty('disabled', true);
    view.rerender(recurringPage(task, { sensor }, refresh));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...task, revision: 2 }));
    fireEvent.click(view.getByText('common:buttons.confirm'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', { action: 'run_now', revision: 1, requestId: expect.any(String) });
    expect(view.queryByText('runQueued')).toBeNull();
    for (const detail of [{ hasOpenRun: true }, { schedulingPaused: true }]) {
      view.rerender(recurringPage({ ...task, revision: 2 }, { sensor, ...detail }));
      expect(button()).toHaveProperty('disabled', true);
    }
    view.rerender(recurringPage({ ...task, revision: 2, status: 'paused' }, { sensor }));
    expect(button()).toHaveProperty('disabled', true);
  });

  it('shows an empty run history and enabled controls before the first cron check', () => {
    const view = render(recurringPage(recurring, { runCount: 0, hasOpenRun: false, triggers: [{
      id: 'cron', kind: 'cron', enabled: true, cron: recurring.trackingCron!, timezone: recurring.trackingZone!,
      nextFireAt: recurring.nextCheck!, lastFiredAt: null, lastSucceededAt: null, lastError: null,
    }] }));
    expect(view.getByText('scheduled')).toBeTruthy();
    const history = within(view.getByText('runHistory').closest('section')!);
    expect(history.getByText('0')).toBeTruthy();
    expect(history.getByText('digestEmpty')).toBeTruthy();
    expect(view.queryByText('lastCronSuccess')).toBeNull();
    expect(view.queryByText('openSession')).toBeNull();
    for (const name of ['runNow', 'editRequirement', 'editSchedule']) {
      expect(view.getByRole('button', { name })).toHaveProperty('disabled', false);
    }
  });

  it('puts the schedule before management in the sidebar and edits cron and timezone in place', async () => {
    const refresh = vi.fn(async () => {});
    const view = render(recurringPage(recurring, { triggers: [{
      id: 'cron', kind: 'cron', enabled: true, cron: recurring.trackingCron!, timezone: recurring.trackingZone!,
      nextFireAt: recurring.nextCheck!, lastFiredAt: 1000, lastSucceededAt: 2000, lastError: 'Trigger failed',
    }] }, refresh));
    const rail = view.getByRole('complementary');
    const schedule = within(rail).getByText('taskSchedule').closest('section')!;
    expect(schedule.nextElementSibling).toBe(view.getByText('taskManagement').closest('section'));
    expect(schedule.contains(view.getByText('nextCheck'))).toBe(true);
    expect(schedule.textContent).toContain('Asia/Shanghai');
    expect(schedule.textContent).toContain('0 9 * * *');
    expect(schedule.textContent).toContain('lastCronSuccess');
    expect(schedule.textContent).toContain('Trigger failed');
    fireEvent.click(within(schedule).getByRole('button', { name: 'editSchedule' }));
    const cron = within(schedule).getByLabelText('cronExpression');
    const zone = within(schedule).getByLabelText('timezone');
    expect((zone as HTMLInputElement).value).toBe('Asia/Shanghai');
    fireEvent.change(cron, { target: { value: '0 7' } });
    expect(view.getByText('common:buttons.save').hasAttribute('disabled')).toBe(true);
    fireEvent.change(cron, { target: { value: '0 7 * * *' } });
    fireEvent.change(zone, { target: { value: ' ' } });
    expect(view.getByText('common:buttons.save').hasAttribute('disabled')).toBe(true);
    fireEvent.change(zone, { target: { value: ' UTC ' } });
    const task = { ...recurring, trackingZone: 'UTC', trackingCron: '0 7 * * *', revision: 2, nextCheck: 2000010000000 };
    rozApi.taskCommand.mockResolvedValueOnce(Response.json(task));
    fireEvent.click(view.getByText('common:buttons.save'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', {
      action: 'reschedule', revision: 1, cron: task.trackingCron, timezone: 'UTC', requestId: expect.any(String),
    });
    expect(schedule.textContent).toContain('UTC');
    expect(schedule.textContent).toContain(task.trackingCron);
    expect(within(schedule).queryByRole('textbox')).toBeNull();
  });

  it.each([
    ['New rule', 'New criteria'], ['New rule', recurring.criteria], [recurring.requirement, 'New criteria'],
  ])('expands collapsed requirements to save "%s" and "%s" without running or rescheduling', async (requirement, criteria) => {
    const view = render(recurringPage());
    const panel = view.getByText('requirements').closest('section')!;
    expect(view.getByRole('complementary').contains(panel)).toBe(false);
    const next = view.getByText('nextCheck').parentElement?.textContent;
    fireEvent.click(view.getByText('requirements'));
    expect(view.queryByText('Original')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'editRequirement' }));
    expect(view.getByText('common:buttons.save').hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(panel).getByLabelText('executionRequirement'), { target: { value: requirement } });
    fireEvent.change(within(panel).getByLabelText('acceptanceCriteria'), { target: { value: criteria } });
    expect(within(panel).getByText('unsavedChanges')).toBeTruthy();
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...recurring, requirement, criteria, revision: 2 }));
    fireEvent.click(view.getByText('common:buttons.save'));
    await waitFor(() => expect(within(panel).queryByRole('textbox')).toBeNull());
    expect(rozApi.taskCommand).toHaveBeenCalledTimes(1);
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', {
      action: 'update_requirement', revision: 1, requirement, criteria, requestId: expect.any(String),
    });
    expect(within(panel).getByText(requirement)).toBeTruthy();
    expect(within(panel).getByText(criteria)).toBeTruthy();
    expect(view.getByText('nextCheck').parentElement?.textContent).toBe(next);
  });

  it('validates both fields, accepts the exact limits and discards both drafts on cancel', () => {
    const view = render(recurringPage({ ...recurring, status: 'paused' }));
    const edit = () => fireEvent.click(view.getByRole('button', { name: 'editRequirement' }));
    edit();
    const save = view.getByText('common:buttons.save') as HTMLButtonElement;
    for (const [label, max] of [['executionRequirement', 50000], ['acceptanceCriteria', 8000]] as const) {
      const input = view.getByLabelText(label);
      for (const value of ['  ', 'x'.repeat(max + 1)]) {
        fireEvent.change(input, { target: { value } });
        expect(save.disabled).toBe(true);
      }
      fireEvent.change(input, { target: { value: 'x'.repeat(max) } });
      expect(save.disabled).toBe(false);
    }
    fireEvent.click(view.getByText('common:buttons.cancel'));
    expect(view.queryByRole('textbox')).toBeNull();
    edit();
    expect((view.getByLabelText('executionRequirement') as HTMLTextAreaElement).value).toBe('Original');
    expect((view.getByLabelText('acceptanceCriteria') as HTMLTextAreaElement).value).toBe(recurring.criteria);
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['editRequirement', 'acceptanceCriteria', 'My criteria'], ['editSchedule', 'timezone', 'UTC'],
  ])('keeps the %s draft but blocks stale saves after a concurrent change', (edit, label, value) => {
    const view = render(recurringPage());
    fireEvent.click(view.getByRole('button', { name: edit }));
    fireEvent.change(view.getByLabelText(label), { target: { value } });
    view.rerender(recurringPage({ ...recurring, revision: 2, requirement: 'Concurrent change' }));
    expect(view.getByText('taskChanged')).toBeTruthy();
    expect(view.getByText('common:buttons.save').hasAttribute('disabled')).toBe(true);
    expect((view.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    fireEvent.click(view.getByText('common:buttons.cancel'));
    expect(view.getByText('Concurrent change')).toBeTruthy();
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
  });

  it('does not flag the successful save itself as a conflict while detail refresh is pending', async () => {
    let finishRefresh!: () => void;
    const refresh = vi.fn(() => new Promise<void>(resolve => { finishRefresh = resolve; }));
    const view = render(recurringPage(recurring, {}, refresh));
    fireEvent.click(view.getByRole('button', { name: 'editRequirement' }));
    fireEvent.change(view.getByLabelText('acceptanceCriteria'), { target: { value: 'New criteria' } });
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...recurring, revision: 2, criteria: 'New criteria' }));
    fireEvent.click(view.getByText('common:buttons.save'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(view.queryByText('taskChanged')).toBeNull();
    await act(async () => finishRefresh());
    expect(view.getByText('New criteria')).toBeTruthy();
  });

  it('retains both fields when the server rejects a stale save before polling catches up', async () => {
    const view = render(recurringPage());
    fireEvent.click(view.getByRole('button', { name: 'editRequirement' }));
    fireEvent.change(view.getByLabelText('executionRequirement'), { target: { value: 'Local rule' } });
    fireEvent.change(view.getByLabelText('acceptanceCriteria'), { target: { value: 'Local criteria' } });
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ error: { message: 'Revision conflict' } }, { status: 409 }));
    fireEvent.click(view.getByText('common:buttons.save'));
    expect(await view.findByText('Revision conflict')).toBeTruthy();
    expect(view.getByDisplayValue('Local rule')).toBeTruthy();
    expect(view.getByDisplayValue('Local criteria')).toBeTruthy();
    expect(view.getByText('unsavedChanges')).toBeTruthy();
  });

  it('locks recurring actions while busy, waiting, deleting or terminal, but permits edits on pause', () => {
    const view = render(recurringPage());
    const disabled = (name: string) => (view.getByRole('button', { name }) as HTMLButtonElement).disabled;
    for (const blocked of [recurringPage(recurring, { hasOpenRun: true }), recurringPage({ ...recurring, questionId: 'q' }),
      recurringPage({ ...recurring, deletion: 1 }), recurringPage({ ...recurring, status: 'completed' })]) {
      view.rerender(blocked);
      for (const name of ['runNow', 'editRequirement', 'editSchedule', 'rotateSession']) expect(disabled(name)).toBe(true);
    }
    for (const paused of [recurringPage({ ...recurring, status: 'paused' }), recurringPage(recurring, { schedulingPaused: true })]) {
      view.rerender(paused);
      expect(disabled('runNow')).toBe(true);
      expect(disabled('rotateSession')).toBe(false);
      expect(disabled('editRequirement')).toBe(false);
      expect(disabled('editSchedule')).toBe(false);
      expect(view.getByText('recurringPaused')).toBeTruthy();
    }
  });

  it.each([true, false])('rotates the inspected session with archivePrevious=%s', async archivePrevious => {
    const view = render(recurringPage());
    const open = () => fireEvent.click(view.getByRole('button', { name: 'rotateSession' }));
    open();
    expect(view.getByText('confirmRotateSession')).toBeTruthy();
    const check = () => view.getByRole('checkbox', { name: 'archivePrevious' }) as HTMLInputElement;
    expect(check().checked).toBe(true);
    fireEvent.click(check());
    view.rerender(recurringPage({ ...recurring, revision: 2 }));
    expect(view.getByText('common:buttons.confirm')).toHaveProperty('disabled', true);
    fireEvent.click(view.getByText('common:buttons.cancel'));
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
    open();
    expect(check().checked).toBe(true);
    if (!archivePrevious) fireEvent.click(check());
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...recurring, revision: 3 }));
    fireEvent.click(view.getByText('common:buttons.confirm'));
    expect(await view.findByText('sessionRotated')).toBeTruthy();
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', {
      action: 'rotate_session', revision: 2, archivePrevious, requestId: expect.any(String),
    });
  });

  it('confirms a toolbar run against the inspected revision and reports enqueue rather than completion', async () => {
    const view = render(recurringPage());
    const run = view.getByRole('button', { name: 'runNow' }) as HTMLButtonElement;
    expect(run.parentElement).toBe(view.getByText('pause').parentElement);
    fireEvent.click(run);
    const dialog = view.getByRole('dialog');
    expect(within(dialog).getByText('confirmRunNow')).toBeTruthy();
    view.rerender(recurringPage({ ...recurring, revision: 2 }));
    expect(within(dialog).getByText('taskChanged')).toBeTruthy();
    expect(within(dialog).getByText('common:buttons.confirm').hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(dialog).getByText('common:buttons.cancel'));
    expect(view.queryByRole('dialog')).toBeNull();
    fireEvent.click(run);
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ ...recurring, revision: 3, queuedRunId: 'manual-run' }));
    fireEvent.click(view.getByText('common:buttons.confirm'));
    expect(await within(view.getByRole('complementary')).findByText('runQueued')).toBeTruthy();
    expect(run.disabled).toBe(true);
    expect(view.getByText('queued').closest('header')).toBeTruthy();
    expect(rozApi.taskCommand).toHaveBeenCalledWith('routine', {
      action: 'run_now', revision: 2, requestId: expect.any(String),
    });
    view.rerender(recurringPage({ ...recurring, revision: 3 }, { hasOpenRun: true }));
    expect(view.queryByText('runQueued')).toBeNull();
    expect(view.getByText('recurringBusy')).toBeTruthy();
    expect(run.disabled).toBe(true);
  });

  it('renders run facts, expands single-call durations locally and degrades old and partial runs', () => {
    const base = { id: 'review', state: 'succeeded' as const, revision: 2, session: '', submission: '', error: '',
      model: 'model', provider: 'pi' as const, effort: '', permissionMode: 'default',
      startedAt: '2026-01-02T10:03:00Z', finishedAt: '2026-01-02T10:05:18Z' };
    const view = render(<MemoryRouter><TaskDetailView detail={{ task: recurring, artifacts: [], messages: [],
      serverNow: Date.parse('2026-01-02T10:05:18Z'),
      runs: [{ ...base, role: 'reviewer', runStats: { v: 1, coverage: 'complete', calls: 12, failed: 1,
        ttftMs: 1200, reviewRound: 2, top: [['Bash', 38400], ['Bash', 2000], ['Read', 500]] } },
      { ...base, id: 'partial', finishedAt: 'invalid', runStats: { v: 1, coverage: 'partial', calls: 2 } },
      { ...base, id: 'old' }, { ...base, id: 'active', state: 'active', finishedAt: null },
      { ...base, id: 'negative', finishedAt: '2026-01-02T09:00:00Z' }] }} refresh={async () => {}} /></MemoryRouter>);
    const history = view.getByText('runHistory').closest('section')!;
    const rows = history.querySelectorAll(':scope > ol > li');
    const summary = rows[0].querySelector('summary')!;
    expect(summary.textContent).toMatch(/2 min 18 sec.*TTFT 1.2 sec.*runCalls.*runFailures.*Bash.*38.4 sec/);
    expect(rows[0].textContent).toContain('runReviewRound');
    fireEvent.click(summary);
    expect(rows[0].querySelector('details')?.open).toBe(true);
    expect(rows[0].querySelectorAll('details li')).toHaveLength(3);
    expect(rows[1].textContent).toContain('runAtLeast');
    expect(rows[1].textContent).not.toMatch(/TTFT|runFailures|Invalid|NaN|runSlowest/);
    expect(rows[2].textContent).toContain('2 min 18 sec');
    expect(rows[2].textContent).not.toMatch(/TTFT|runCalls|runFailures|runReviewRound/);
    expect(rows[3].textContent).toContain('runElapsed');
    expect(rows[4].textContent).not.toMatch(/sec|min|runElapsed/);
    expect(rozApi.taskDetail).not.toHaveBeenCalled();
  });

  it('loads older runs on demand without replacing live state or changing run numbers', async () => {
    const latest = { id: 'new', state: 'failed' as const, revision: 2, session: '', submission: '', error: 'new error',
      model: 'model', provider: 'pi' as const, effort: '', permissionMode: 'default',
      scheduledFor: '2026-01-02T10:00:00Z', createdAt: '2026-01-02T10:02:00Z', startedAt: '2026-01-02T10:03:00Z' };
    const view = render(<MemoryRouter><TaskDetailView detail={{ task: recurring, artifacts: [], messages: [],
      runs: [latest], runCount: 2, beforeRun: latest.id }} refresh={async () => {}} /></MemoryRouter>);
    expect(view.getByText('plannedTime')).toBeTruthy();
    expect(view.getByText('queuedAt')).toBeTruthy();
    expect(view.getByText('startedAt')).toBeTruthy();
    expect(view.getByText('#2')).toBeTruthy();
    rozApi.taskDetail.mockResolvedValueOnce(Response.json({ runs: [{ ...latest, id: 'old', state: 'succeeded', error: '' }] }));
    fireEvent.click(view.getByText('olderRuns'));
    expect(await view.findByText('#1')).toBeTruthy();
    expect(rozApi.taskDetail).toHaveBeenCalledWith('routine', {}, 'new');
    expect(view.getByText('#2')).toBeTruthy();
    expect(view.getByText('succeeded')).toBeTruthy();
    expect(view.queryByText('olderRuns')).toBeNull();
  });

  it('task management saves a Pi override to that task without changing Roz defaults', async () => {
    const task = {
      id: 'task-pi', revision: 3, title: 'Choose executor', criteria: '', requirement: '', updated: 1,
      status: 'waiting' as const, model: 'old', provider: 'codex' as const, effort: '', permissionMode: 'default',
      approval: 0, cwd: '', summary: '', question: '', questionId: '',
    };
    rozApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'pi-default', OPTIONS: [{ value: 'service/test', label: 'service/test' }],
    }));
    rozApi.taskCommand.mockResolvedValue(Response.json({ accepted: true }));
    const view = render(<MemoryRouter><TaskDetailView detail={{ task, artifacts: [], runs: [], messages: [] }} refresh={async () => {}} /></MemoryRouter>);
    fireEvent.click(view.getByRole('button', { name: 'common:buttons.edit' }));
    fireEvent.change(view.getByLabelText('executor'), { target: { value: 'pi' } });
    await view.findByRole('option', { name: 'service/test' });
    fireEvent.change(view.getByLabelText('model'), { target: { value: 'service/test' } });
    fireEvent.click(view.getByRole('button', { name: 'settings:actions.saveChanges' }));
    await waitFor(() => expect(rozApi.taskCommand).toHaveBeenCalledWith('task-pi', expect.objectContaining({
      revision: 3, action: 'execution', provider: 'pi', model: 'service/test',
    })));
    expect(rozApi.saveSettings).not.toHaveBeenCalled();
  });

  it('keeps paged archive turns exactly once across retry and a late previous-session settlement', async () => {
    const page = (ids: number[], before: number | null) => Response.json({
      turns: ids.map(id => ({ id, time: id, role: 'assistant', body: 'same reply' })), before,
    });
    rozApi.archive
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
    act(() => wsListeners.forEach(listener => listener({ kind: 'roz_main_turn_settled' })));
    await waitFor(() => expect(result.current.archive.turns.map(turn => turn.id)).toEqual([1, 2, 3, 4, 5]));
    expect(result.current.archive.before).toBeNull();
    expect(rozApi.archive.mock.calls.map(call => call[1])).toEqual([undefined, 3, 3, undefined]);
  });

  it('useRozSession updates displayTitle without reopening the generation or replacing initialTitle', async () => {
    let name = '';
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    rozApi.settings.mockImplementation(async () => Response.json({ name }));
    rozApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 'roz-1',
          initialTitle: 'Roz',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Roz', fullPath: '/roz' },
            summary: 'Roz',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );

    const { result } = renderHook(() => useRozSession(true, wsSubscribe), { wrapper: MemoryRouter });
    await waitFor(() => assert.equal(result.current.ready, true));
    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'roz_settings_changed', executionChanged: false })));
      await waitFor(() => assert.equal(result.current.execution?.displayTitle, next || 'roz:title'));
      assert.equal(result.current.execution?.initialTitle, 'Roz');
      assert.equal(rozApi.openSession.mock.calls.length, 1);
    }
  });

  it('only applies the scoped review handoff to the draft and consumes it after application', async () => {
    rozApi.settings.mockImplementation(async () => Response.json({}));
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    rozApi.events.mockImplementation(async () => Response.json([]));
    const token = 'a'.repeat(32);
    const key = 'roz:feedback:7:main:' + token;
    localStorage.setItem(key, JSON.stringify({ id: 'task-1', title: 'Review', feedback: 'change this', time: Date.now() }));
    let host: ChatHostExtension | undefined;
    function Probe() {
      const extension = useContext(ChatHostExtensionContext);
      useEffect(() => { host = extension; }, [extension]);
      return null;
    }
    const screen = (owner: string, threadId?: string) => <MemoryRouter initialEntries={[{ pathname: '/roz', state: { reviewToken: token } }]}>
      <RozPresenceContext.Provider value={{ owner, mainSessionRunning: false, unread: false }}>
        <RozPage sessionState={{ threadId, sessionId: 'fixture', ready: true, hasSession: true, error: '', retry: vi.fn(),
          execution: { provider: 'codex', model: 'gpt-5', effort: '', permissionMode: 'default', updateDefaults: vi.fn() } }}>
          <Probe />
        </RozPage>
      </RozPresenceContext.Provider>
    </MemoryRouter>;
    const other = render(screen('8'));
    expect(host?.pendingComposerTransform).toBeNull();
    other.unmount();
    const side = render(screen('7', 'side'));
    expect(host?.pendingComposerTransform).toBeNull();
    side.unmount();
    render(screen('7'));
    await waitFor(() => expect(host?.pendingComposerTransform).toBeTruthy());
    const transform = host!.pendingComposerTransform!;
    expect(transform.apply('draft')).toBe('[Review](/roz/tasks/task-1)\n\ndraft\n\nchange this');
    act(() => host!.onComposerTransformApplied!(transform.id));
    expect(localStorage.getItem(key)).toBeNull();
    expect(host?.pendingComposerTransform).toBeNull();
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
  });

  it('RozPage exposes generic hostEvent timeline items and syncs React Router hash on transform apply', async () => {
    const taskEvent: RozTaskEvent = {
      id: 77,
      task: 'task-77',
      title: 'Nightly Check',
      kind: 'question',
      body: 'Review ended without a valid verdict. How should we proceed? run_command denied',
      time: 2000,
      run: 'run-77',
      form: { purpose: 'clarify', questionId: 'q', revision: 1 },
      artifacts: [],
    };
    rozApi.events.mockResolvedValue(new Response(JSON.stringify([taskEvent])));

    let name = '';
    rozApi.settings.mockImplementation(async () => Response.json({ name }));
    rozApi.tasks.mockImplementation(async () => Response.json([]));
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
      <MemoryRouter initialEntries={['/roz#roz-reply-77']}>
        <RozPage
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
        </RozPage>
      </MemoryRouter>,
    );

    await waitFor(() => assert.equal(capturedExtension?.timelineEvents?.length, 1));
    const injected = capturedExtension!.timelineEvents![0];
    assert.deepEqual(injected.hostEvent, {
      id: '77',
      anchorId: 'roz-event-77',
      notification: 'question',
      authorLabel: 'roz:title',
      data: taskEvent,
    });
    assert.equal(capturedExtension?.pendingComposerTransform?.id, '77');
    assert.equal(capturedExtension?.applyQuotePrefix?.('[Old](/roz#roz-event-1) draft', formatRozTaskReplyPrefix(77, taskEvent.title)),
      '[Nightly Check](/roz#roz-event-77) draft');
    const quoteIntoComposer = vi.fn();
    const questionCard = capturedExtension?.renderTimelineEvent?.(injected, { quoteIntoComposer });
    const question = render(<MemoryRouter>{questionCard}</MemoryRouter>);
    assert.ok(question.getByText(taskEvent.body).closest('[data-quote-body]'));
    fireEvent.click(question.getByRole('button', { name: 'roz:reply' }));
    expect(quoteIntoComposer.mock.calls[0][0]('my answer')).toBe('[Nightly Check](/roz#roz-event-77) my answer');
    question.unmount();
    const summary = 'memory.md · Daily notes';
    const notice = { ...taskEvent, kind: 'system', body: `${summary}\nmemory.md\n@@ 3 @@\n+- 新规则` };
    const systemCard = capturedExtension?.renderTimelineEvent?.(
      { ...injected, hostEvent: { ...injected.hostEvent!, data: notice } }, { quoteIntoComposer: vi.fn() },
    );
    const view = render(<MemoryRouter>{systemCard}</MemoryRouter>);
    const quote = view.getByText(summary).closest('[data-quote-body]');
    assert.equal(quote?.textContent, notice.body);
    assert.equal(view.getByText('- 新规则').closest('[data-quote-body]'), quote);
    assert.equal(view.getByText('- 新规则').closest('[data-quote-prefix], [data-quote-ignore]'), null);
    assert.ok(view.getByText('consolidationTitle').closest('[data-quote-ignore="true"]'));
    expect(view.getByText('consolidationReview').getAttribute('href')).toBe('/roz/settings?consolidation=' + notice.id);
    assert.ok(view.getByText('consolidationReview').closest('[data-quote-ignore="true"]'));

    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'roz_settings_changed' })));
      await waitFor(() => {
        const expected = next || 'roz:title';
        assert.equal(capturedExtension?.assistantAuthorLabel, expected);
        assert.equal(capturedExtension?.timelineEvents?.[0].hostEvent?.authorLabel, expected);
        assert.equal(capturedExtension?.execution?.displayTitle, expected);
      });
    }
    const renamed = { ...taskEvent, title: 'Apply fixes' };
    rozApi.events.mockImplementation(async (after: number) => Response.json(after ? [] : [renamed]));
    act(() => wsListeners.forEach(listener => listener({ kind: 'roz_task_event', titleChanged: true })));
    await waitFor(() => assert.deepEqual(capturedExtension?.timelineEvents?.[0].hostEvent?.data, renamed));
    assert.equal(capturedExtension?.timelineEvents?.length, 1);
    act(() => {
      capturedExtension?.onComposerTransformApplied?.('77');
    });
    await waitFor(() => assert.equal(capturedHash, '#roz-event-77'));
    assert.equal(capturedExtension?.pendingComposerTransform, null);
  });

  it('classifies task notifications by durable id and keeps error aliases renderable', async () => {
    const base = { task: 't', title: 'Report', run: 'r', artifacts: [], time: 1000, body: 'Report body' };
    const events = [
      { ...base, id: 1, kind: 'question' },
      { ...base, id: 2, kind: 'delivery' },
      { ...base, id: 3, kind: 'issue' },
      { ...base, id: 4, kind: 'error' },
      { ...base, id: 5, kind: 'alert' },
      { ...base, id: 6, kind: 'progress' },
      { ...base, id: 7, kind: 'question' },
      { ...base, id: 8, kind: 'system' },
      { ...base, id: 9, task: 'deleted', kind: 'issue', deleted: 1 },
      { ...base, id: 10, task: 'closed', kind: 'question', interaction: { status: 'cancelled' } },
    ];
    rozApi.events.mockResolvedValue(Response.json(events.reverse()));
    rozApi.settings.mockImplementation(async () => Response.json({}));
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    function Timeline() {
      const ext = useContext(ChatHostExtensionContext);
      return ext?.timelineEvents?.map(row => (
        <div key={row.hostEvent!.id} data-testid="event" data-notification={row.hostEvent!.notification}>
          {ext.renderTimelineEvent?.(row, { quoteIntoComposer: vi.fn() })}
        </div>
      ));
    }
    const view = render(<MemoryRouter initialEntries={['/roz']}>
      <RozPage sessionState={{
        sessionId: 'main', hasSession: true, ready: true, error: '', retry: vi.fn(),
        execution: { provider: 'pi', model: '', effort: '', permissionMode: 'default', updateDefaults: vi.fn() },
      }}><Timeline /></RozPage>
    </MemoryRouter>);
    const rows = await view.findAllByTestId('event');
    expect(rows.map(row => row.dataset.notification)).toEqual([
      'progress', 'delivery', 'error', 'error', 'error', 'progress', 'question', undefined, undefined, 'progress',
    ]);
  });

  it('folds only superseded progress by task and id, retaining accessible times and quote boundaries', async () => {
    const today = new Date();
    today.setHours(0, 5, 0, 0);
    const earlier = new Date(today);
    earlier.setDate(today.getDate() - 1);
    earlier.setHours(14, 35);
    const events: RozTaskEvent[] = [];
    for (const [index, kind] of (['progress', 'delivery', 'question', 'issue', 'system'] as const).entries()) {
      const base = { task: String(index), title: 'Report', run: 'r', artifacts: [] };
      events.push(
        { ...base, id: index + 1, kind: 'progress', body: 'Start ' + kind + '\n\nDetails ' + kind, time: earlier.getTime() },
        { ...base, id: index + 6, kind, body: 'Latest ' + kind, time: today.getTime() },
      );
    }
    rozApi.events.mockResolvedValue(Response.json(events.reverse()));
    rozApi.settings.mockImplementation(async () => Response.json({}));
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    function Timeline() {
      const ext = useContext(ChatHostExtensionContext);
      return ext?.timelineEvents?.map(row => (
        <div key={row.hostEvent!.id}>{ext.renderTimelineEvent?.(row, { quoteIntoComposer: vi.fn() })}</div>
      ));
    }
    const view = render(<MemoryRouter initialEntries={['/roz']}>
      <RozPage sessionState={{
        sessionId: 'main', hasSession: true, ready: true, error: '', retry: vi.fn(),
        execution: { provider: 'pi', model: '', effort: '', permissionMode: 'default', updateDefaults: vi.fn() },
      }}><Timeline /></RozPage>
    </MemoryRouter>);
    await view.findByText('Latest delivery');
    for (const kind of ['progress', 'delivery', 'question', 'issue']) {
      const preview = view.getByText('Start ' + kind);
      expect(preview.closest('[data-quote-ignore="true"]')).toBeTruthy();
      expect(view.queryByText('Details ' + kind)).toBeNull();
      expect(view.getByText('Latest ' + kind).closest('[data-quote-body]')).toBeTruthy();
    }
    expect(view.getByText('Details system')).toBeTruthy();
    const oldTime = view.container.querySelector<HTMLTimeElement>(`time[datetime="${earlier.toISOString()}"]`)!;
    expect(oldTime.textContent).toMatch(/.+14:35/);
    expect(oldTime.title).toMatch(/14:35:00$/);
    const todayTime = view.container.querySelector<HTMLTimeElement>(`time[datetime="${today.toISOString()}"]`)!;
    expect(todayTime.textContent).toBe('00:05');
    expect(todayTime.title).toMatch(/00:05:00$/);
    fireEvent.click(view.getByText('Start progress'));
    expect(view.getByText('Details progress').closest('[data-quote-body]')?.getAttribute('data-quote-prefix'))
      .toBe('[Report](/roz#roz-event-1) ');
    fireEvent.click(view.getByRole('button', { expanded: true, name: /roz:collapseProgress/ }));
    expect(view.queryByText('Details progress')).toBeNull();
  });

  it('previews the review status and conclusion together and expands a real Markdown list', () => {
    const event: RozTaskEvent = {
      id: 12, task: 't', title: 'Report', kind: 'progress', time: 1000, run: 'r', artifacts: [],
      body: '**需修改 1/2**\n\n### 修复后再发布\n\n- **边界**：先校验\n- **回滚**：保留旧值',
    };
    const view = render(<MemoryRouter><RozTaskEventCard event={event} collapsedByDefault onReply={vi.fn()} /></MemoryRouter>);
    fireEvent.click(view.getByText('需修改 1/2 · 修复后再发布'));
    expect(view.getByRole('heading').textContent).toBe('修复后再发布');
    expect(view.getAllByRole('listitem')).toHaveLength(2);
    expect(view.getByText('边界').tagName).toBe('STRONG');
  });

  it('opens old progress for a quote, even on a repeated or legacy anchor, before highlighting', async () => {
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const event: RozTaskEvent = {
        id: 12, task: 't', title: 'Report', kind: 'progress', time: 1000, run: 'r', artifacts: [],
        body: 'Introduction\n\nTarget paragraph',
      };
      const view = render(<MemoryRouter initialEntries={['/roz#assistant-event-12']}>
        <Link to="/roz#roz-event-12" state={{ rozQuote: 'Target paragraph' }}>Reference</Link>
        <RozTaskEventCard event={event} collapsedByDefault onReply={vi.fn()} />
      </MemoryRouter>);
      for (let i = 0; i < 2; i++) {
        fireEvent.click(view.getByRole('button', { expanded: true, name: /roz:collapseProgress/ }));
        expect(view.queryByText('Target paragraph')).toBeNull();
        fireEvent.click(view.getByText('Reference'));
        await waitFor(() => expect(view.getByText('Target paragraph').classList.contains('search-highlight-flash')).toBe(true));
      }
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('centers and flashes the first nested paragraph of a multi-block card quote', async () => {
    const original = Element.prototype.scrollIntoView;
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      const event: RozTaskEvent = {
        id: 12, task: 't', title: 'Report', kind: 'delivery', time: 1000, run: 'r', artifacts: [],
        body: 'Introduction\n\n> First **step**\n>\n> Next step',
      };
      const { container } = render(
        <MemoryRouter initialEntries={[{ pathname: '/roz', hash: '#roz-event-12', state: { rozQuote: 'First step\nNext step' } }]}>
          <RozTaskEventCard event={event} onReply={() => {}} />
        </MemoryRouter>,
      );
      const first = container.querySelector('blockquote p');
      assert.deepEqual(scroll.mock.calls[0], [{ block: 'center' }]);
      await waitFor(() => assert.ok(first?.classList.contains('search-highlight-flash')));
      assert.equal(scroll.mock.contexts[1], first);
      assert.deepEqual(scroll.mock.calls[1], [{ block: 'center', behavior: 'smooth' }]);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('RozTaskEventCard scrolls into view when its hash anchor matches', async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const activeEvent: RozTaskEvent = {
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
        <MemoryRouter initialEntries={['/roz#roz-event-12']}>
          <RozTaskEventCard event={activeEvent} onReply={() => {}} />
        </MemoryRouter>,
      );
      await waitFor(() => assert.equal(scrollIntoView.mock.calls.length, 1));
      assert.deepEqual(scrollIntoView.mock.calls[0], [{ block: 'center', behavior: 'instant' }]);
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it.each([null, 7])('RozPage opens rozOutputPath with line %s when ready and clears location state', async line => {
    rozApi.events.mockResolvedValue(new Response(JSON.stringify([])));
    let currentState: unknown = 'initial';
    function StateProbe({ onState }: { onState: (state: unknown) => void }) {
      const location = useLocation();
      useEffect(() => {
        onState(location.state);
      }, [location.state, onState]);
      return null;
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: '/roz', state: { rozOutputPath: '/tmp/report.md', rozOutputLine: line } }]}>
        <RozPage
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
        </RozPage>
      </MemoryRouter>,
    );
    await waitFor(() => assert.deepEqual(openFileInEditorSpy.mock.calls, [line ? ['/tmp/report.md', line] : ['/tmp/report.md']]));
    await waitFor(() => assert.equal(currentState, null));
  });

  it('useRozSession returns a memoized object reference across unrelated re-renders', async () => {
    rozApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: 'roz-1',
          initialTitle: 'Roz',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Roz', fullPath: '/roz' },
            summary: 'Roz',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );
    const { result, rerender } = renderHook(() => useRozSession(true, wsSubscribe), { wrapper: MemoryRouter });
    await waitFor(() => assert.equal(result.current.ready, true));
    const firstReference = result.current;
    rerender();
    assert.equal(result.current, firstReference);
  });

  it('useRozSession never enters ready state when sessionId is empty', async () => {
    rozApi.openSession.mockResolvedValue(
      new Response(
        JSON.stringify({
          sessionId: '',
          execution: { provider: 'codex', model: 'gpt-5', effort: 'high', permissionMode: 'default' },
          details: {
            project: { projectId: 'proj-a', displayName: 'Roz', fullPath: '/roz' },
            summary: 'Roz',
            createdAt: null,
            lastActivity: null,
          },
        }),
      ),
    );
    const { result } = renderHook(() => useRozSession(true, wsSubscribe), { wrapper: MemoryRouter });
    await waitFor(() => assert.ok(result.current.error.length > 0));
    assert.equal(result.current.ready, false);
    assert.equal(result.current.id, '');
  });

  it.each(['scheduled', 'queued', 'running'] as const)('shows the same %s label on list and detail after loading', async (displayStatus) => {
    const task = {
      id: 'reminder', title: 'Reminder', status: 'running', displayStatus,
      updated: Date.now(), nextCheck: 0,
    };
    mockList([task]);
    rozApi.taskDetail.mockImplementation(async () => Response.json({ task, runs: [], messages: [], artifacts: [] }));
    const list = render(<MemoryRouter initialEntries={['/roz/tasks']}><RozTasksView /></MemoryRouter>);
    await list.findByText(displayStatus, { selector: 'article span' });
    expect(list.container.querySelector('.max-w-5xl')).toBeTruthy();
    list.unmount();
    const detail = render(<MemoryRouter initialEntries={['/roz/tasks/reminder']}><RozTasksView /></MemoryRouter>);
    await detail.findByText(displayStatus);
    expect(detail.container.querySelector('.max-w-6xl')).toBeTruthy();
  });

  it.each(['/roz/tasks', '/roz/tasks/child'])('limits prerequisite links to detail without nesting links on %s', async route => {
    const task = {
      id: 'child', title: 'Child', status: 'queued', updated: Date.now(),
      dependsOn: ['parent', 'gone'],
      dependencies: [{ id: 'parent', title: 'Parent', status: 'completed' }],
    };
    mockList([task]);
    rozApi.taskDetail.mockImplementation(async () => Response.json({ task, runs: [], messages: [], artifacts: [] }));
    const view = render(<MemoryRouter initialEntries={[route]}><RozTasksView /></MemoryRouter>);
    if (route === '/roz/tasks') {
      await view.findByText('waitingForDeps');
      expect(view.queryByRole('link', { name: /Parent/ })).toBeNull();
      expect(view.queryByText('deletedTask')).toBeNull();
      return;
    }
    const link = await view.findByRole('link', { name: /Parent/ });
    assert.equal(link.getAttribute('href'), '/roz/tasks/parent');
    assert.match(link.title, /completed/);
    assert.ok(link.querySelector('.rounded-full'));
    assert.equal(link.parentElement?.closest('a'), null);
    assert.equal(view.getByText('deletedTask').closest('a'), null);
  });

  it('keeps recurring tasks on the list without advertising them in the header or entry points', async () => {
    const task = { id: 'weekly', title: 'Weekly', status: 'running', displayStatus: 'scheduled',
      nextCheck: Date.now() + 86400000, trackingCron: '0 21 * * 0', updated: Date.now() };
    mockList([task]);
    rozApi.settings.mockImplementation(async () => Response.json({ name: 'Scheduler' }));
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks?view=scheduled']}>
      <RozSidebarCard /><RozHeaderChip /><RozPage>chat</RozPage>
    </MemoryRouter>);
    await ui.findByRole('heading', { name: 'Scheduler', level: 1 });
    await ui.findByText('Weekly');
    expect(ui.queryByText(/statusScheduled|nextReminderSubtitle/)).toBeNull();
    expect(ui.getByText('ready')).toBeTruthy();
    expect(ui.getByText('standbySubtitle')).toBeTruthy();
    for (const link of ui.getAllByRole('link', { name: 'Scheduler', description: /standbySubtitle/ })) {
      expect(link.getAttribute('aria-description')).toBe('Scheduler · standbySubtitle');
    }
    expect(ui.getByTitle(/0 21 \* \* 0/)).toBeTruthy();
  });

  it('syncs filter counts and deep links, including upcoming checks on active tasks', async () => {
    function Location() {
      const { search } = useLocation();
      return <output>{search}</output>;
    }
    const nextCheck = Date.now() + 60000;
    const tasks = ['waiting', 'running', 'scheduled', 'paused', 'completed', 'stopped'].map(status => ({
      id: status, title: 'Row ' + status, updated: 1, nextCheck,
      status: status === 'scheduled' ? 'queued' : status, displayStatus: status,
    }));
    tasks[0].nextCheck = 0;
    mockList(tasks);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks?keep=1&view=scheduled']}>
      <Location /><RozTasksView /><Link to="?view=active">External</Link>
    </MemoryRouter>);
    const filter = (name: string) => ui.getByRole('button', { name });
    await ui.findByText('Row scheduled');
    expect(filter('scheduledTasks 3').getAttribute('aria-pressed')).toBe('true');
    expect(ui.getAllByRole('article')).toHaveLength(3);
    expect(ui.getByText('nextRun')).toBeTruthy();
    expect(ui.queryByRole('button', { name: 'paused 1' })).toBeNull();
    for (const [label, scope, count] of [['closedTasks 2', 'closed', 2],
      ['attentionTasks 1', 'attention', 1], ['inProgress 1', 'active', 1]] as const) {
      fireEvent.click(filter(label));
      expect(ui.getByText('?keep=1&view=' + scope)).toBeTruthy();
      await waitFor(() => expect(ui.getAllByRole('article')).toHaveLength(count));
      if (scope !== 'active') expect(ui.queryByText('nextRun')).toBeNull();
    }
    fireEvent.click(filter('allTasks 6'));
    expect(ui.getByText('?keep=1')).toBeTruthy();
    expect(ui.queryByText('Row completed')).toBeNull();
    fireEvent.click(ui.getByRole('button', { name: 'closedTasks 2', expanded: false }));
    await ui.findByText('Row completed');
    fireEvent.click(ui.getByText('External'));
    expect(filter('inProgress 1').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(filter('allTasks 6'));
    await ui.findByText('Row completed');
  });

  it('requests history only on demand, keeps the loaded depth on events and stops on collapse', async () => {
    const rows = Array.from({ length: 65 }, (_, i) => ({ id: String(i), title: 'Past ' + i, status: 'completed' }));
    mockList(rows);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks']}><RozTasksView /></MemoryRouter>);
    const history = () => rozApi.taskList.mock.calls.filter(([args]) => args?.scope === 'closed');
    const event = () => act(() => wsListeners.forEach(listener => listener({ kind: 'roz_task_event' })));
    const toggle = await ui.findByRole('button', { name: 'closedTasks 65', expanded: false });
    event();
    await waitFor(() => expect(rozApi.taskList).toHaveBeenCalledTimes(2));
    expect(history()).toHaveLength(0);
    fireEvent.click(toggle);
    await ui.findByText('Past 29');
    expect(ui.queryByText('Past 30')).toBeNull();
    fireEvent.click(ui.getByText('loadMoreTasks'));
    await ui.findByText('Past 59');
    expect(history()[1][0]).toMatchObject({ offset: 30, limit: 30 });
    rows.unshift({ id: 'new', title: 'Newest', status: 'completed' });
    event();
    await ui.findByText('Newest');
    expect(ui.getAllByRole('article')).toHaveLength(60);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(ui.getByText('loadMoreTasks'));
    await ui.findByText('Past 64');
    expect(ui.queryByText('loadMoreTasks')).toBeNull();
    fireEvent.click(toggle);
    const calls = history().length;
    event();
    await act(async () => {});
    expect(history()).toHaveLength(calls);
    expect(ui.queryByText('Newest')).toBeNull();
  });

  it('repairs a shifted history offset when an event was missed between clicks', async () => {
    const rows = Array.from({ length: 39 }, (_, i) => ({ id: String(i), title: 'Past ' + i, status: 'stopped' }));
    mockList(rows);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks?view=history']}><RozTasksView /></MemoryRouter>);
    await ui.findByText('Past 29');
    rows.shift();
    fireEvent.click(ui.getByText('loadMoreTasks'));
    await ui.findByText('Past 38');
    expect(ui.queryByText('Past 0')).toBeNull();
    expect(ui.getByText('Past 30')).toBeTruthy();
    expect(ui.getAllByRole('article')).toHaveLength(38);
  });

  it('debounces remote matches, ignores late results and restores the unfiltered live snapshot', async () => {
    const rows = [{ id: 'w', status: 'waiting', title: 'Release', question: '**Ship** now?', questionEvent: 7 },
      ...Array.from({ length: 35 }, (_, i) => ({ id: String(i), title: 'Done ' + i, status: 'completed' }))];
    mockList(rows);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks']}><RozTasksView /></MemoryRouter>);
    const input = await ui.findByRole('searchbox');
    const search = (value: string) => fireEvent.change(input, { target: { value } });
    expect(ui.getByText('Ship now?')).toBeTruthy();
    expect(ui.getByRole('link', { name: 'quickReply' }).getAttribute('href')).toBe('/roz#roz-reply-7');
    let late!: (value: Response) => void;
    rozApi.taskList.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    search('s');
    search(' slow ');
    expect(rozApi.taskList).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(rozApi.taskList.mock.calls[1]?.[0].query).toBe('slow'));
    search('done');
    await ui.findByText('Done 29');
    expect(ui.getByRole('button', { name: 'allTasks 35' })).toBeTruthy();
    fireEvent.click(ui.getByText('loadMoreTasks'));
    await ui.findByText('Done 34');
    await act(async () => late(Response.json({ items: [], counts: {}, total: 0, nextOffset: null })));
    expect(ui.getByText('Done 34')).toBeTruthy();
    fireEvent.click(ui.getByRole('button', { name: 'clearTaskSearch' }));
    expect(ui.queryByText('Done 34')).toBeNull();
    expect(ui.getByText('Release')).toBeTruthy();
    fireEvent.click(ui.getByRole('button', { name: 'scheduledTasks 0' }));
    expect(ui.getByText('noMatchingTasks')).toBeTruthy();
    fireEvent.click(ui.getByText('resetTaskFilters'));
    expect(ui.getByText('Release')).toBeTruthy();
  });

  it('renders plain Markdown previews without damaging identifiers, arithmetic or inline code', async () => {
    const task = {
      id: 'md', title: 'Preview', status: 'running', updated: new Date(2026, 0, 1, 14, 35).getTime(),
      summary: '## **Result**\n\n- *See* [docs](https://example.org/a(b)) `a_b` `*.ts` #42 2 * 3 * 4 C#\n1. More details',
      latestSessionId: 'worker', latestSessionRunState: 'active', latestReviewSessionId: 'review',
      activeSessionRole: 'executor', dependsOn: ['parent'], dependencies: [{ id: 'parent', title: 'Parent', status: 'completed' }],
    };
    mockList([task]);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks']}><RozTasksView /></MemoryRouter>);
    await ui.findByText('See docs a_b *.ts #42 2 * 3 * 4 C#');
    expect(ui.getByRole('link', { name: 'Preview' }).getAttribute('href')).toBe('/roz/tasks/md');
    expect(ui.queryByText('openSession')).toBeNull();
    fireEvent.click(ui.getByRole('button', { name: /taskActions/ }));
    expect(ui.getByRole('menuitem', { name: 'openSession' })).toBeTruthy();
    expect(ui.getByRole('menuitem', { name: 'viewReviewSession' })).toBeTruthy();
    expect(ui.container.querySelector('time')?.title).toContain('14:35');
    expect(ui.container.querySelector('a a, a button, button a')).toBeNull();
  });

  it('protects code literals, globs and arithmetic in previews, including on closed-only lists', async () => {
    const task = { id: 'out', status: 'completed', title: 'Finished', updated: 1, latestArtifact: 'result',
      summary: '1) **.env** **`foo_bar`**: `**not bold**` src/*.ts and *.js 2*3*4 [*guide*](https://example.org)\n- More details' };
    mockList([task]);
    const ui = render(<MemoryRouter initialEntries={['/roz/tasks']}><RozTasksView /></MemoryRouter>);
    const toggle = await ui.findByRole('button', { expanded: false });
    expect(ui.queryByText('Finished')).toBeNull();
    fireEvent.click(toggle);
    await ui.findByText('.env foo_bar: **not bold** src/*.ts and *.js 2*3*4 guide');
    fireEvent.click(ui.getByRole('button', { name: /taskActions/ }));
    expect(ui.getByRole('menuitem', { name: 'viewOutputs' })).toBeTruthy();
    expect(ui.container.querySelector('a a')).toBeNull();
  });

  const listTask = { ...detailTask, status: 'running', question: '', questionId: '', cwd: '/tmp/example/' } as const;
  const cronTask = { ...listTask, trackingCron: '0 * * * *', displayStatus: 'scheduled', nextCheck: Date.now() + 3600000 } as const;

  function renderList(tasks: RozTask[], search = '') {
    mockList(tasks);
    return render(<MemoryRouter initialEntries={['/roz/tasks' + search]}><RozTasksView /></MemoryRouter>);
  }

  it.each([
    ['> **结论：** [任务列表](https://example.org/a(b)?tab=1)已支持分页。提交 abc1234。', '任务列表已支持分页。'],
    ['### 本轮结果\n- **Train 10 已部署**。\n- 历史任务可以搜索了！验证通过。', '历史任务可以搜索了！'],
    ['两支变更已合入，未重复部署。提醒支持暂停。详情见附件。', '提醒支持暂停。'],
    ['主仓收尾完成：重试仍在等审批。旧单已完成。', '重试仍在等审批。'],
    ['Train 10 已部署。', 'Train 10 已部署。'],
    ['**评审 1/2**\n\n**结论：**列表已支持搜索。测试通过。', '列表已支持搜索。'],
    ['**要求修改 1/2**\n\n- 列表遗漏了失败原因。请补充。', '列表遗漏了失败原因。'],
    ['**评审通过 2/2**\n\n归档功能可用。尚未发布。', '归档功能可用。'],
    ['**Review 1/2**\r\n\r\nSearch is ready. Tests passed.', 'Search is ready.'],
    ['**Modifications demandées 1/2**\n\nLa liste est vide. À corriger.', 'La liste est vide.'],
    ['**Review 1/2**\n\n  ', 'Review 1/2'],
    ['**导入成功 1/2**\n\n另一项等待重试。', '导入成功 1/2'],
    ['**结论**\r\n两支变更已合入。未重复部署。\r\n- [x] 追加任务可以撤回。', '追加任务可以撤回。'],
    ['[发布说明](https://example.org/release)修正了 `v1.2` 的显示。更多细节。', '发布说明修正了 v1.2 的显示。'],
    ['See e.g. config.json for details. Next sentence.', 'See e.g. config.json for details.'],
    ['部署失败：连接超时。自动重试已暂停。', '部署失败：连接超时。'],
    ['Train 10 部署失败。不要重试。', 'Train 10 部署失败。'],
    ['**Summary:** [Node.js](https://nodejs.org) v22.4.1 is live. Tests passed.', 'Node.js v22.4.1 is live.'],
    ['Review `a? b : c。x!` at https://example.net/a?q=1 now? More info.', 'Review a? b : c。x! at https://example.net/a?q=1 now?'],
    ['修复了“不能保存”。下一步发布。', '修复了“不能保存”。'],
    ['状态显示“已暂停！”下一步再重试。', '状态显示“已暂停！”'],
    ['新订单仍在等审批\n\n- 旧单已归档。', '新订单仍在等审批'],
    ['Search results now include\narchived tasks. Tests passed.', 'Search results now include archived tasks.'],
    ['<https://example.net/a?b=1>\n\n**结论：**导出已恢复。查看报告。', '导出已恢复。'],
    ['https://example.net/a?b=1', 'https://example.net/a?b=1'],
    ['https://example.net已恢复。\n- 通过检查。', 'https://example.net已恢复。'],
  ])('shows the first meaningful sentence for %s', async (summary, expected) => {
    const ui = renderList([{ ...listTask, summary }]);
    const row = within(await ui.findByRole('article'));
    expect(row.getByText(expected).classList.contains('line-clamp-2')).toBe(true);
  });

  it('keeps the entire pending question and the failure context ahead of ordinary previews', async () => {
    const ui = renderList([
      { ...detailTask, question: '**暂停了。**\n1. 是否继续？', summary: '旧结果。' },
      { ...listTask, id: 'failed', status: 'failed', summary: '导出失败。磁盘已满。' },
      { ...cronTask, id: 'cron', latestSessionRunState: 'interrupted', summary: '旧结果。' },
    ]);
    await ui.findByRole('link', { name: '暂停了。 是否继续？' });
    expect(ui.getByRole('link', { name: '导出失败。磁盘已满。' })).toBeTruthy();
    expect(ui.getByText('common:status.failed')).toBeTruthy();
    expect(ui.getByText('interrupted')).toBeTruthy();
    expect(ui.queryByText(/旧结果/)).toBeNull();
  });

  it('limits history and scheduled results to the conclusion, not verification details', async () => {
    const ui = renderList([
      { ...listTask, status: 'completed', summary: '账单已导出。验证通过。' },
      { ...cronTask, id: 'cron', latestSessionRunState: 'succeeded', summary: '没有新告警。检查了 6 项。' },
    ]);
    expect((await ui.findByText('没有新告警。')).classList.contains('line-clamp-2')).toBe(true);
    fireEvent.click(ui.getByRole('button', { name: 'closedTasks 1', expanded: false }));
    expect((await ui.findByText('账单已导出。')).classList.contains('line-clamp-2')).toBe(true);
    expect(ui.queryByText(/验证通过|检查了/)).toBeNull();
  });

  describe('active task topology', () => {
    const chain: RozTask[] = [
      { ...listTask, id: 'a', title: 'First', activeSessionRole: 'reviewer' },
      { ...listTask, id: 'b', title: 'Second', dependsOn: ['a'], summary: '**In progress**',
        latestSessionId: 'worker', latestReviewSessionId: 'review' },
      { ...listTask, id: 'c', title: 'Third', dependsOn: ['b'], status: 'queued' },
      { ...listTask, id: 'd', title: 'Fourth', dependsOn: ['c'], status: 'queued' },
      { ...listTask, id: 'e', title: 'Independent' },
    ];
    beforeEach(() => {
      const media = window.matchMedia('');
      vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ ...media, matches: query === '(min-width: 900px)' }));
    });
    afterEach(() => vi.mocked(window.matchMedia).mockRestore());

    it('draws only active edges, leaves independent work below and traces one hop on focus', async () => {
      const ui = renderList(chain, '?view=active');
      await ui.findByRole('button', { name: 'topology', pressed: true });
      expect(ui.container.querySelectorAll('.roz-node')).toHaveLength(4);
      expect(ui.container.querySelectorAll('.roz-edge')).toHaveLength(3);
      expect(ui.container.querySelector('.roz-board h3, .roz-board text')).toBeNull();
      expect(ui.getByText('Independent').closest('.roz-row')).toBeTruthy();
      const second = ui.getByRole('link', { name: 'Second' });
      act(() => second.focus());
      expect(ui.getByText('In progress')).toBeTruthy();
      expect(ui.getByText('openSession').getAttribute('href')).toBe('/session/worker');
      expect(ui.getByText('viewReviewSession').getAttribute('href')).toBe('/session/review');
      expect(ui.getByText('taskDetails').getAttribute('href')).toBe('/roz/tasks/b');
      expect(ui.container.querySelectorAll('.roz-edge[data-hot]')).toHaveLength(2);
      expect(Array.from(ui.container.querySelectorAll('.roz-node[data-related] .roz-hit'), el => el.getAttribute('aria-label')))
        .toEqual(['First', 'Third']);
      fireEvent.keyDown(second, { key: 'Escape' });
      expect(ui.queryByText('In progress')).toBeNull();
    });

    it('shows the review conclusion instead of the round in the topology preview', async () => {
      const ui = renderList([{ ...chain[0], summary: '**Review 1/2**\n\nSearch is ready. Tests passed.' }, ...chain.slice(1)]);
      const first = await ui.findByRole('link', { name: 'First' });
      act(() => first.focus());
      expect(ui.container.querySelector('.roz-preview p')?.textContent).toBe('Search is ready.');
    });

    it('routes a fan-in across the open lane and deduplicates visible edges', async () => {
      const ui = renderList([
        { ...chain[3], dependsOn: ['c', 'b', 'b', 'missing'] },
        { ...chain[2], dependsOn: ['a'] },
        { ...chain[1], dependsOn: [] },
        chain[0],
      ]);
      await ui.findByText('topology');
      const card = (name: string) => ui.getByRole('link', { name }).closest<HTMLElement>('.roz-node')!;
      expect(card('First').style.top).toBe(card('Third').style.top);
      expect(parseInt(card('Fourth').style.left)).toBeGreaterThan(parseInt(card('Third').style.left));
      expect(ui.container.querySelectorAll('.roz-edge')).toHaveLength(3);
      fireEvent.pointerEnter(card('Fourth'));
      expect(ui.container.querySelectorAll('.roz-edge[data-hot]')).toHaveLength(2);
      expect(ui.container.querySelector('.roz-preview')?.textContent).toContain('deletedTask');
    });

    it('keeps the flat view independent of hover, focus and prerequisite counts', async () => {
      const ui = renderList(chain);
      fireEvent.click(await ui.findByRole('button', { name: 'taskList' }));
      const third = ui.getByRole('link', { name: 'Third' });
      fireEvent.pointerEnter(third);
      act(() => third.focus());
      expect(ui.container.querySelector('[data-related], [data-depth], .roz-rail, .roz-parents, .roz-board')).toBeNull();
      expect(ui.getAllByRole('article')).toHaveLength(5);
      expect(ui.getAllByText('waitingForDeps')).toHaveLength(2);
      expect(ui.getByText('reviewing')).toBeTruthy();
      expect(ui.queryByText('enlargeTopology')).toBeNull();
      fireEvent.click(ui.getByText('topology'));
      fireEvent.change(ui.getByRole('searchbox'), { target: { value: 'Second' } });
      expect(ui.queryByText('topology')).toBeNull();
      await waitFor(() => expect(ui.getAllByRole('article')).toHaveLength(1));
    });

    it('falls back to flat rows for a cycle or an off-group prerequisite', async () => {
      const ui = renderList([{ ...chain[0], dependsOn: ['b'] }, chain[1], chain[4]]);
      await ui.findByText('First');
      expect(ui.queryByText('topology')).toBeNull();
      expect(ui.getAllByRole('article')).toHaveLength(3);
      ui.unmount();
      const other = renderList([{ ...chain[0], status: 'completed' }, chain[1]]);
      await other.findByText('Second');
      expect(other.queryByText('topology')).toBeNull();
    });

    it('opens a zoomable dialog and restores the inline graph on Escape', async () => {
      const ui = renderList(chain);
      fireEvent.click(await ui.findByText('enlargeTopology'));
      const dialog = within(ui.getByRole('dialog'));
      fireEvent.click(dialog.getByLabelText('zoomIn'));
      expect(dialog.getByLabelText('resetZoom').textContent).not.toBe('100%');
      fireEvent.click(dialog.getByLabelText('resetZoom'));
      expect(dialog.getByLabelText('resetZoom').textContent).toBe('100%');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(ui.queryByRole('dialog')).toBeNull();
      expect(ui.getByText('topology')).toBeTruthy();
    });
  });

  it('shows compact execution details under the schedule title without changing its link name', async () => {
    const model = 'zhipuai-coding-plan/glm-5.4';
    const cwd = '/work/code-review-workspace/';
    const ui = renderList([{ ...cronTask, provider: 'opencode', model, cwd, summary: 'All clear' }]);
    const link = await ui.findByRole('link', { name: cronTask.title });
    expect(within(link).getByTitle(model).textContent).toBe('OpenCode · glm-5.4');
    expect(within(link).getByTitle(cwd).textContent).toBe('code-review-workspace');
    expect(ui.getByText('All clear')).toBeTruthy();
  });

  it('shows the configured executor and model for flat active and attention rows on narrow screens', async () => {
    const ui = renderList([
      { ...listTask, id: 'run', title: 'Run', model: 'openai/gpt-6.3-astra' },
      { ...listTask, id: 'child', title: 'Merge Train', status: 'queued', dependsOn: ['run'],
        provider: 'codex', model: 'mini', cwd: '/work/train' },
      { ...listTask, id: 'join', title: 'Join', status: 'queued', dependsOn: ['other', 'missing'], model: 'pi-default', cwd: '' },
      { ...detailTask, model: 'openai/gpt-6.3-astra' },
    ]);
    await ui.findByText('Proceed?');
    const row = (name: string) => ui.getByRole('link', { name }).closest('article')!;
    expect(within(row('Run')).getByText('Pi · gpt-6.3-astra')).toBeTruthy();
    expect(row('Merge Train').dataset.depth).toBeUndefined();
    expect(ui.queryByText('topology')).toBeNull();
    expect(within(row('Merge Train')).getByText('Codex · mini')).toBeTruthy();
    expect(within(row('Merge Train')).getByTitle('/work/train').textContent).toBe('train');
    expect(within(row('Join')).getByText('Pi · defaultModel')).toBeTruthy();
    expect(row('Join').textContent).not.toContain('pi-default');
    expect(within(row('Proceed?')).getByText('Pi · gpt-6.3-astra')).toBeTruthy();
  });

  it('includes result and execution metadata in historical rows via legacy links', async () => {
    const ui = renderList([{ ...listTask, status: 'completed', summary: '**Done**', model: 'openai/gpt-6.3-astra' }], '?view=history');
    const row = within(await ui.findByRole('article'));
    expect(row.getByTitle('openai/gpt-6.3-astra').textContent).toBe('Pi · gpt-6.3-astra');
    expect(row.getByTitle('/tmp/example/').textContent).toBe('example');
    expect(row.getByText('Done')).toBeTruthy();
    expect(row.getByRole('img', { name: 'common:status.completed' })).toBeTruthy();
  });

  it.each([
    ['running', 'executor', 'running'],
    ['running', 'reviewer', 'reviewing'],
    ['queued', null, 'queued'],
  ] as const)('shows the current scheduled run instead of its last result: %s / %s', async (displayStatus, activeSessionRole, label) => {
    const ui = renderList([{ ...cronTask, displayStatus, activeSessionRole, summary: 'Previous result' }]);
    const row = await ui.findByRole('article');
    expect(row.closest('section')?.dataset.group).toBe('scheduled');
    expect(within(row).queryByText('Previous result')).toBeNull();
    const running = displayStatus === 'running';
    expect(row.querySelector(running ? '.lucide-activity.text-primary' : '.lucide-clock.text-muted-foreground')).toBeTruthy();
    const state = within(row).getByText(label).parentElement!;
    const dot = state.querySelector('span[aria-hidden="true"]');
    expect(dot).toBeTruthy();
    expect(dot?.classList.contains('motion-safe:animate-pulse')).toBe(running);
    expect(state.classList.contains(running ? 'text-blue-700' : 'text-muted-foreground')).toBe(true);
    expect(state.classList.contains('dark:text-blue-300')).toBe(running);
  });

  it('counts all active schedule states in the heading, excluding ordinary work and idle schedules', async () => {
    const ui = renderList([
      { ...listTask, id: 'ordinary' }, cronTask,
      { ...cronTask, id: 'review', displayStatus: 'running', activeSessionRole: 'reviewer' },
      { ...cronTask, id: 'queued', displayStatus: 'queued' },
      { ...cronTask, id: 'awaiting', displayStatus: 'awaitingResult', nextCheck: 0 },
      { ...cronTask, id: 'stopping', status: 'stopping', displayStatus: 'stopping' },
      { ...cronTask, id: 'paused', status: 'paused', displayStatus: 'paused' },
    ]);
    const heading = await ui.findByRole('heading', { name: /scheduledTasks 6/ });
    expect(heading.textContent).toContain('statusActive:4');
    expect(ui.getByRole('heading', { name: 'inProgress 1' })).toBeTruthy();
    expect(ui.getByRole('button', { name: 'scheduledTasks 6' })).toBeTruthy();
  });

  it('keeps idle schedule icons and last results without an active count', async () => {
    const ui = renderList([
      { ...cronTask, latestSessionRunState: 'succeeded', summary: 'Previous result' },
      { ...cronTask, id: 'off', status: 'paused', displayStatus: 'paused', latestSessionRunState: 'failed' },
    ]);
    await ui.findByRole('heading', { name: 'scheduledTasks 2' });
    const scheduled = ui.getByText('Previous result').closest('article')!;
    expect(scheduled.querySelector('.lucide-clock.text-muted-foreground')).toBeTruthy();
    expect(scheduled.querySelector('.lucide-circle-check')).toBeTruthy();
    expect(within(scheduled).getByText('scheduled')).toBeTruthy();
    const paused = ui.getByText('paused').closest('article')!;
    expect(paused.querySelector('.lucide-circle-pause.text-muted-foreground')).toBeTruthy();
    expect(paused.querySelector('.lucide-circle-alert')).toBeTruthy();
    expect(within(paused).getByText('common:status.failed')).toBeTruthy();
  });

  it('sorts paused schedules last and keeps legacy paused links accessible', async () => {
    const tasks = [{ ...cronTask, id: 'off', title: 'Off', displayStatus: 'paused', status: 'paused' } as const, cronTask];
    const ui = renderList(tasks);
    await ui.findByText('Off');
    expect(ui.getAllByRole('article')[1].textContent).toContain('Off');
    expect(ui.queryByRole('switch')).toBeNull();
    ui.unmount();
    const deep = renderList(tasks, '?view=paused');
    await deep.findByText('Off');
    fireEvent.click(within(deep.getByText('Off').closest('article')!).getByRole('button'));
    expect(deep.queryByText('runNow')).toBeNull();
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({}));
    fireEvent.click(deep.getByRole('menuitem', { name: 'resume' }));
    await waitFor(() => expect(rozApi.taskList).toHaveBeenCalledTimes(3));
    expect(rozApi.taskCommand).toHaveBeenCalledWith('off', expect.objectContaining({ action: 'resume', revision: 3 }));
  });

  it.each([
    ['openSession', '/session/session', 'running'],
    ['viewReviewSession', '/session/review', 'running'],
    ['viewOutputs', '/roz/tasks/detail#artifact-result', 'completed'],
  ] as const)('routes %s from the menu without opening the row', async (name, url, status) => {
    function Location() {
      const location = useLocation();
      return <output>{location.pathname + location.hash}</output>;
    }
    const task = { ...listTask, status, latestArtifact: 'result', latestSessionId: 'session', latestReviewSessionId: 'review' };
    mockList([task]);
    rozApi.taskDetail.mockImplementation(async () => Response.json({ task, runs: [], messages: [], artifacts: [] }));
    const ui = render(<MemoryRouter initialEntries={[status === 'running' ? '/roz/tasks' : '/roz/tasks?view=closed']}>
      <Location /><RozTasksView />
    </MemoryRouter>);
    const trigger = await ui.findByRole('button', { name: /taskActions/ });
    fireEvent.click(trigger);
    expect(ui.getByText('/roz/tasks')).toBeTruthy();
    fireEvent.click(ui.getByRole('menuitem', { name }));
    expect(ui.getByText(url)).toBeTruthy();
  });

  it('keeps failed tasks prominent and offers no unsafe actions during cleanup or an active cron run', async () => {
    const ui = renderList([
      { ...listTask, status: 'failed', title: 'Backup', summary: '**Disk full**', deletion: 1 },
      { ...cronTask, id: 'active', title: 'Busy', displayStatus: 'running', activeSessionRole: 'executor' },
    ]);
    const failed = await ui.findByRole('link', { name: 'Disk full' });
    expect(failed.closest('section')?.dataset.group).toBe('attention');
    expect(ui.queryByText('quickReply')).toBeNull();
    fireEvent.click(within(failed.closest('article')!).getByRole('button'));
    expect(ui.queryByRole('menuitem', { name: 'stopTask' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    const cron = ui.getByText('Busy');
    expect(cron.closest('section')?.dataset.group).toBe('scheduled');
    fireEvent.click(within(cron.closest('article')!).getByRole('button'));
    expect(ui.queryByText('rotateSession')).toBeNull();
    expect(ui.queryByText('runNow')).toBeNull();
    expect(ui.getByText('pause')).toBeTruthy();
  });

  it.each(['busy', 'stale'])('does not rotate a session when the latest detail is %s', async reason => {
    const ui = renderList([cronTask]);
    rozApi.taskDetail.mockResolvedValueOnce(Response.json({
      task: { ...cronTask, revision: reason === 'busy' ? 3 : 4 }, runs: [], hasOpenRun: reason === 'busy',
    }));
    fireEvent.click(await ui.findByRole('button', { name: /taskActions/ }));
    fireEvent.click(ui.getByText('rotateSession'));
    await ui.findByText(reason === 'busy' ? 'recurringBusy' : 'taskChanged');
    fireEvent.click(ui.getByText('common:buttons.confirm'));
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
  });

  it('requires explicit deletion, supports Escape/outside close and refreshes the list', async () => {
    const ui = renderList([{ ...listTask, status: 'completed', latestSessionId: 'session' }], '?view=closed');
    const trigger = await ui.findByRole('button', { name: /taskActions/ });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.mouseDown(document.body);
    expect(ui.queryByRole('menu')).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(ui.getByRole('menuitem', { name: 'deleteTask' }));
    fireEvent.click(ui.getByText('common:buttons.cancel'));
    expect(document.activeElement).toBe(trigger);
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    fireEvent.click(ui.getByRole('menuitem', { name: 'deleteTask' }));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({}));
    mockList([]);
    fireEvent.click(ui.getByText('confirmTopicDelete'));
    await ui.findByText('noMatchingTasks');
    expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', { action: 'delete', revision: 3, requestId: expect.any(String) });
  });

  it.each([['rotateSession', 'rotate_session'], ['runNow', 'run_now'], ['stopTask', 'stop']])('confirms %s against the inspected revision', async (label, action) => {
    const task = action === 'stop' ? listTask : cronTask;
    const ui = renderList([task]);
    rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task, runs: [] }));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({}));
    fireEvent.click(await ui.findByRole('button', { name: /taskActions/ }));
    fireEvent.click(ui.getByRole('menuitem', { name: label }));
    expect(rozApi.taskCommand).not.toHaveBeenCalled();
    const confirm = await ui.findByText('common:buttons.confirm');
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(rozApi.taskList).toHaveBeenCalledTimes(2));
    expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', { action, revision: 3, requestId: expect.any(String),
      ...(action === 'rotate_session' && { archivePrevious: true }) });
  });

  it('disables the row probe while its sensor is active', async () => {
    const task = { ...cronTask, sensorBound: true, sensorProbing: true };
    const ui = renderList([task]);
    fireEvent.click(await ui.findByRole('button', { name: /taskActions/ }));
    expect(ui.getByRole('menuitem', { name: /probeNow/ })).toHaveProperty('disabled', true);
  });

  it.each([true, false])('rechecks the sensor before confirming a row probe (probing=%s)', async probing => {
    const task = { ...cronTask, sensorBound: true };
    const ui = renderList([task]);
    rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task, runs: [], sensor: { probing } }));
    fireEvent.click(await ui.findByRole('button', { name: /taskActions/ }));
    fireEvent.click(ui.getByRole('menuitem', { name: 'probeNow' }));
    expect(ui.getByText('confirmProbeNow')).toBeTruthy();
    const confirm = ui.getByText('common:buttons.confirm');
    if (probing) {
      await ui.findByText('sensorProbing');
      expect(confirm).toHaveProperty('disabled', true);
      expect(rozApi.taskCommand).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(confirm).toHaveProperty('disabled', false));
      rozApi.taskCommand.mockResolvedValueOnce(Response.json({}));
      fireEvent.click(confirm);
      await waitFor(() => expect(rozApi.taskList).toHaveBeenCalledTimes(2));
      expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', { action: 'run_now', revision: 3, requestId: expect.any(String) });
    }
  });

  it('blocks globally paused runs and surfaces pause command failures', async () => {
    const ui = renderList([cronTask]);
    rozApi.taskDetail.mockResolvedValueOnce(Response.json({ task: cronTask, runs: [], schedulingPaused: true }));
    const trigger = await ui.findByRole('button', { name: /taskActions/ });
    fireEvent.click(trigger);
    fireEvent.click(ui.getByText('runNow'));
    await ui.findByText('recurringPaused');
    expect(ui.getByText('common:buttons.confirm').hasAttribute('disabled')).toBe(true);
    fireEvent.click(ui.getByText('common:buttons.cancel'));
    rozApi.taskCommand.mockResolvedValueOnce(Response.json({ error: 'Conflict' }, { status: 409 }));
    fireEvent.click(trigger);
    fireEvent.click(ui.getByText('pause'));
    await ui.findByText('Conflict');
    expect(rozApi.taskCommand).toHaveBeenCalledWith('detail', expect.objectContaining({ action: 'pause' }));
  });

  it('deriveRozOverview preserves active task order and sorts attention by latest update', () => {
    const base = { ...detailTask, status: 'running', question: '', questionId: '' } as const;
    const { groups, latestAttentionTitle } = deriveRozOverview([
      { ...base, id: 'stopping', status: 'stopping', updated: 9 },
      { ...base, id: 'failed', status: 'failed', updated: 7 },
      { ...base, id: 'queued', displayStatus: 'queued', updated: 5 },
      { ...base, id: 'old', updated: 1 },
      { ...base, id: 'waiting', question: 'Proceed?', updated: 4 },
      { ...base, id: 'interrupted', status: 'interrupted', title: 'Interrupted job', updated: 8 },
      { ...base, id: 'tie-b', updated: 2 },
      { ...base, id: 'async', displayStatus: 'awaitingResult', updated: 6 },
      { ...base, id: 'tie-a', updated: 2 },
    ]);

    assert.deepEqual(groups.active.map(task => task.id), ['stopping', 'queued', 'old', 'tie-b', 'async', 'tie-a']);
    assert.deepEqual(groups.attention.map(task => task.id), ['interrupted', 'failed', 'waiting']);
    assert.equal(latestAttentionTitle, 'Interrupted job');
  });

  it('deriveRozOverview prioritizes paused, attention, active, and upcoming schedule states', () => {
    const baseTask: RozTask = {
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

    const idle = deriveRozOverview([], { paused: false }, 5000);
    assert.equal(idle.visualState, 'idle');
    assert.equal(idle.attentionCount, 0);

    const activeWithNext = deriveRozOverview(
      [{ ...baseTask, nextCheck: 10_000 }],
      { paused: false },
      5000,
    );
    assert.equal(activeWithNext.visualState, 'active');
    assert.equal(activeWithNext.activeCount, 1);
    assert.equal(activeWithNext.scheduledCount, 1);

    const oneSlot = deriveRozOverview([
      { ...baseTask, displayStatus: 'scheduled', nextCheck: 10_000 },
      { ...baseTask, id: 'queued', displayStatus: 'queued' },
      { ...baseTask, id: 'active', displayStatus: 'running' },
    ], null, 5000);
    assert.equal(oneSlot.activeCount, 2);
    assert.equal(oneSlot.scheduledCount, 1);
    assert.deepEqual(oneSlot.groups.active.map(task => task.id), ['queued', 'active']);

    const pending = deriveRozOverview([
      { ...baseTask, id: 'async', displayStatus: 'awaitingResult' },
      { ...baseTask, id: 'ending', status: 'stopping' },
      { ...baseTask, id: 'paused', status: 'paused' },
    ]);
    assert.deepEqual(pending.groups.active.map(task => task.id), ['async', 'ending']);

    const attention = deriveRozOverview(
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

    const paused = deriveRozOverview(
      [{ ...baseTask, id: 't2', title: 'Approve Release', status: 'waiting' }],
      { paused: true },
      5000,
    );
    assert.equal(paused.visualState, 'paused');
    assert.equal(paused.paused, true);

    const combined = (tasks: RozTask[], paused = false, mainSessionRunning = true, unread = true) =>
      deriveRozOverview(tasks, { paused }, 5000, { mainSessionRunning, unread }).visualState;
    assert.equal(combined(attention.groups.attention, true), 'paused');
    assert.equal(combined(attention.groups.attention), 'attention');
    assert.equal(combined(activeWithNext.groups.active), 'replying');
    assert.equal(combined(activeWithNext.groups.active, false, false), 'unread');
    assert.equal(combined([{ ...baseTask, displayStatus: 'scheduled', nextCheck: 10_000 }], false, false, false), 'scheduled');
  });

  it.each([
    ['waiting', 'waitingSubtitle', 'statusWaiting', false],
    ['interrupted', 'interruptedSubtitle', 'statusAttention', false],
    ['failed', 'failedSubtitle', 'statusAttention', false],
    ['waiting', 'waitingSubtitle', 'statusAttention', true],
    ['failed', 'failedSubtitle', 'statusAttention', true],
  ] as const)('uses the latest %s subtitle (%s) and %s for the whole attention group (mixed: %s)', async (status, subtitle, chip, mixed) => {
    const tasks = [
      ...(mixed ? [{ id: 'old', title: 'Earlier', status: status === 'waiting' ? 'failed' : 'waiting', updated: 1 }] : []),
      { id: 'new', title: 'Latest', status: 'running', displayStatus: status, updated: 2 },
    ];
    rozApi.tasks.mockImplementation(async () => Response.json(tasks));
    const view = render(<MemoryRouter initialEntries={['/roz']}><RozSidebarCard /><RozPage>chat</RozPage></MemoryRouter>);
    await view.findByText(subtitle + ':Latest');
    assert.ok(view.getByRole('button', { name: chip + ':' + tasks.length }));
  });

  it('includes pending Side Chats outside the overview page exactly once in mixed attention totals', async () => {
    rozApi.tasks.mockImplementation(async () => Response.json([
      { id: 'issue', title: 'Failed', status: 'failed', updated: 3 },
      { id: 'main', title: 'Main question', status: 'waiting', updated: 2 },
      { id: 'side', title: 'Side question', status: 'waiting', originThreadId: 'a', updated: 1 },
    ]));
    const threads = [{ threadId: 'a', latestId: 1, version: 1, pending: 4, running: 0 }];
    const view = render(<MemoryRouter initialEntries={['/roz']}>
      <RozPresenceContext.Provider value={{ owner: '7', threads, unread: false, mainSessionRunning: false }}>
        <RozPage>chat</RozPage>
      </RozPresenceContext.Provider>
    </MemoryRouter>);
    const attention = await view.findByRole('link', { name: 'statusAttention:6' });
    expect(attention.getAttribute('href')).toBe('/roz/tasks?view=attention');
    expect(view.container.querySelector('nav .roz-task-badge')?.textContent).toBe('5');
  });

  it.each(['/roz/tasks', '/roz/tasks?view=active'])('keeps active counts and rows aligned on %s', async route => {
    const tasks = ['running', 'queued', 'awaitingResult', 'scheduled', 'paused'].map(displayStatus => ({
      id: displayStatus, title: 'Task ' + displayStatus, status: 'running', displayStatus, updated: 1,
      trackingCron: displayStatus === 'paused' ? '0 * * * *' : '',
    }));
    mockList(tasks);
    const view = render(<MemoryRouter initialEntries={[route]}><RozSidebarCard /><RozPage>chat</RozPage></MemoryRouter>);
    await view.findByText('activeSubtitle:3');
    expect(rozApi.tasks).not.toHaveBeenCalled();
    assert.ok(view.getByRole('button', { name: 'statusActive:3' }));
    const taskNav = view.container.querySelector('nav a[href="/roz/tasks"]')!;
    expect(taskNav.getAttribute('aria-description')).toContain('statusActive:3');
    expect(taskNav.querySelector('.roz-running-dot')).toBeTruthy();
    expect(taskNav.querySelector('.roz-task-badge')).toBeNull();
    const group = route === '/roz/tasks'
      ? (await view.findByRole('heading', { name: 'inProgress 3' })).closest('section')!
      : view.container;
    await view.findByText('Task running');
    const rows = group.querySelectorAll('article a[aria-label]');
    assert.deepEqual(Array.from(rows, row => row.getAttribute('href')), ['/roz/tasks/running', '/roz/tasks/queued', '/roz/tasks/awaitingResult']);
    for (const title of ['Task scheduled', 'Task paused']) {
      assert.equal(Boolean(view.queryByText(title)), route === '/roz/tasks');
    }
  });

  it('keeps the current Side Chat link on its own tab but does not restore it from Tasks', () => {
    const threadId = '11111111-1111-4111-8111-111111111111';
    const view = render(<MemoryRouter initialEntries={['/roz?thread=' + threadId]}>
      <RozPage sessionState={{
        threadId, sessionId: '', hasSession: false, ready: false, error: '', retry: vi.fn(),
      }}>chat</RozPage>
    </MemoryRouter>);
    const nav = view.container.querySelector('.roz-header nav')!;
    expect(nav.querySelector('a')?.getAttribute('href')).toBe('/roz?thread=' + threadId);
    fireEvent.click(nav.querySelector('a[href="/roz/tasks"]')!);
    expect(nav.querySelector('a')?.getAttribute('href')).toBe('/roz');
  });

  it('updates all Roz navigation labels on rename and reset without remounting', async () => {
    let name = '';
    rozApi.tasks.mockImplementation(async () => Response.json([]));
    rozApi.settings.mockImplementation(async () => Response.json({ name }));
    const context = { taskId: 't1', taskTitle: 'Independent task', provider: 'pi',
      displayStatus: 'running', runNumber: 1 } as RozTaskSessionContext;
    const ui = render(<MemoryRouter initialEntries={['/roz']}>
      <RozSidebarCard />
      <RozSidebarCard variant="collapsed" />
      <RozHeaderChip />
      <TaskSessionIdentity context={context} refresh={vi.fn()} />
      <RozPage>chat</RozPage>
    </MemoryRouter>);
    for (const next of ['小维', '']) {
      name = next;
      act(() => wsListeners.forEach(listener => listener({ kind: 'roz_settings_changed' })));
      const expected = next || 'roz:title';
      await waitFor(() => {
        const [card, collapsed, chip, back] = ui.getAllByRole('link', { name: expected });
        expect(card.textContent).toContain(expected);
        expect(collapsed.title).toContain(expected + ' · ');
        expect(chip.title).toBe(expected);
        expect(chip.textContent).toBe(expected);
        expect(back.title).toBe(expected);
        expect(ui.getByRole('navigation', { name: expected })).toBeTruthy();
        const brand = ui.getByRole('heading', { name: expected, level: 1 });
        expect(brand.title).toBe(expected);
        expect(brand.querySelector('a')?.getAttribute('href')).toBe('/roz');
      });
    }
  });

  it('RozSidebarCard, RozHeaderChip, and RozPage reflect live attention and paused banners', async () => {
    rozApi.tasks.mockResolvedValue(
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
          { id: 'active', title: 'Pending job', status: 'queued', updated: 2001 },
        ]),
      ),
    );
    rozApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: true })));

    const { findByText, getAllByRole, queryByRole } = render(
      <MemoryRouter initialEntries={['/roz']}>
        <RozSidebarCard />
        <RozSidebarCard variant="collapsed" />
        <RozHeaderChip />
        <RozPage>
          <div>chat-body</div>
        </RozPage>
      </MemoryRouter>,
    );

    await findByText('pausedBanner');
    await findByText('pausedSubtitle');
    assert.equal(queryByRole('button', { name: 'statusActive:1' }), null);
    assert.ok(getAllByRole('link').some((link) => link.getAttribute('href') === '/roz'));
    assert.ok(getAllByRole('link').some((link) => link.getAttribute('href') === '/roz/settings'));
  });

  it.each([true, false])('ExecutionSelect inherits compatible modes and falls back only to default (compact=%s)', compact => {
    const change = vi.fn();
    const view = render(<ExecutionSelect compact={compact} change={change}
      value={{ provider: 'pi', model: '', effort: '', permissionMode: 'plan' }} />);
    const picker = view.getByLabelText('executor');
    fireEvent.change(picker, { target: { value: 'antigravity' } });
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'plan' }));
    fireEvent.change(picker, { target: { value: 'codex' } });
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: 'default' }));
  });

  it('ExecutionSelect deduplicates Antigravity sentinel defaults, filters presets, handles installed=false/authenticated=null, and forwards workspacePath', async () => {
    rozApi.models.mockImplementation(() =>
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
    expect(rozApi.models).toHaveBeenCalledWith('antigravity', { workspacePath: '/tmp/task-cwd' });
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

  it('RozPage attaches event.provider onto timelineEvents for provider-specific task card avatars', async () => {
    const taskEvent: RozTaskEvent = {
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
    rozApi.events.mockResolvedValue(new Response(JSON.stringify([taskEvent])));
    rozApi.tasks.mockResolvedValue(new Response(JSON.stringify([])));
    rozApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: false })));

    let capturedExtension: ChatHostExtension | undefined;
    function Inspector() {
      const ext = useContext(ChatHostExtensionContext);
      useEffect(() => {
        capturedExtension = ext;
      }, [ext]);
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/roz']}>
        <RozPage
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
        </RozPage>
      </MemoryRouter>,
    );

    await waitFor(() => {
      assert.equal(capturedExtension?.timelineEvents?.length, 1);
    });
    assert.equal(capturedExtension?.timelineEvents?.[0]?.provider, 'pi');
    assert.equal(capturedExtension?.timelineEvents?.[0]?.model, 'openai/gpt-5');
  });

  it('RozPage suppresses CLI-default sentinel event.model values on timelineEvents', async () => {
    const sentinelEvents: RozTaskEvent[] = [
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
    rozApi.events.mockResolvedValue(new Response(JSON.stringify(sentinelEvents)));
    rozApi.tasks.mockResolvedValue(new Response(JSON.stringify([])));
    rozApi.settings.mockResolvedValue(new Response(JSON.stringify({ paused: false })));

    let capturedExtension: ChatHostExtension | undefined;
    function Inspector() {
      const ext = useContext(ChatHostExtensionContext);
      useEffect(() => {
        capturedExtension = ext;
      }, [ext]);
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/roz']}>
        <RozPage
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
        </RozPage>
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
    rozApi.models.mockImplementation(() => new Promise<Response>(() => {}));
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
    rozApi.models.mockRejectedValue(new Error('Catalog failed'));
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

  it('RozSettings treats CLI-default sentinel and empty model as equal for dirty state', async () => {
    const initial = {
      provider: 'antigravity' as const,
      model: 'acp-default',
      effort: '',
      permissionMode: 'default',
      instructions: '',
      profile: '',
      memory: '',
    };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'acp-default',
      OPTIONS: [
        { value: 'acp-default', label: 'Antigravity CLI default' },
        { value: 'neon', label: 'Neon' },
      ],
    }));

    const view = renderSettings('?section=execution');
    await view.findAllByRole('option', { name: 'Neon' });
    const saveButton = () => view.queryByRole('button', { name: 'saveSettings' });
    assert.equal(saveButton(), null);

    // Changing to a concrete model marks dirty; returning to default (`""`) clears dirty even though saved.model is `acp-default`.
    fireEvent.change(view.getAllByLabelText('model')[0], { target: { value: 'neon' } });
    assert.ok(saveButton());

    fireEvent.change(view.getAllByLabelText('model')[0], { target: { value: '' } });
    assert.equal(saveButton(), null);
  });

  it('ExecutionSelect refreshes its model dropdown when invalidateProviderModelCatalog fires for its provider', async () => {
    let version = 1;
    rozApi.models.mockImplementation(async () => Response.json({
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

  it('useRozOverview queues a trailing refresh when a WebSocket event arrives mid-flight', async () => {
    let resolveFirstTasks!: (response: Response) => void;
    let callCount = 0;
    rozApi.tasks.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstTasks = resolve;
        });
      }
      return Promise.resolve(Response.json([]));
    });
    rozApi.settings.mockResolvedValue(Response.json({ paused: false }));

    const { result, unmount } = renderHook(() => useRozOverview());

    // Initial mount request is in flight; trigger a WS task event before it settles.
    assert.equal(callCount, 1);
    act(() => {
      for (const listener of wsListeners) {
        listener({ kind: 'roz_task_event' });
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
        } satisfies Partial<RozTask>,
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
    rozApi.settings.mockResolvedValue(Response.json({ name: 'Nova', provider: 'pi', profile: '', instructions: '', memory: '' }));
    const view = renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('button', { name: 'digestAdvanced' }));
    const idle = view.getByRole('spinbutton', { name: 'digest_idleMinutes' }) as HTMLInputElement;
    fireEvent.change(idle, { target: { value: '' } });
    expect(idle.value).toBe('');
    expect(idle.validity.valueMissing).toBe(true);
    expect((view.getByRole('button', { name: 'saveSettings' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(idle, { target: { value: '2' } });
    fireEvent.click(view.getAllByRole('button', { name: 'identityTab' })[0]);
    const save = view.getByRole('button', { name: 'saveSettings' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(view.getByRole('alert').textContent).toContain('digest_idleMinutes');
    fireEvent.click(view.getByRole('button', { name: 'discardChanges' }));
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('opens workspace migration even if the unrelated settings request fails', async () => {
    rozApi.settings.mockRejectedValue(new Error('Settings unavailable'));
    rozApi.workspace.mockResolvedValue(Response.json({ displayDirectory: '/ws' }));
    const view = renderSettings('?section=workspace');
    await view.findByText('/ws');
    expect(view.queryByRole('alert')).toBeNull();
    fireEvent.click(view.getAllByRole('button', { name: 'identityTab' })[0]);
    await view.findByText('Settings unavailable');
  });

  it('retains edits across four sections, isolates migration, and discards all drafts together', async () => {
    const initial = { name: 'Nova', paused: false, provider: 'pi', model: '', effort: '', permissionMode: 'default',
      instructions: '', profile: '', memory: '' };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '/ws' }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    rozApi.saveSettings.mockImplementation(async payload => Response.json({ ...initial, ...payload }));
    const view = renderSettings();
    const go = (name: string) => fireEvent.click(view.getAllByRole('button', { name })[0]);
    const save = () => view.queryByRole('button', { name: 'saveSettings' });
    const name = await view.findByLabelText('name');
    expect(save()).toBeNull();
    fireEvent.change(name, { target: { value: 'Sol' } });
    expect(view.getByText('Sol')).toBeTruthy();
    go('executionTab');
    expect(view.getByRole('heading', { name: 'schedulerControl' })).toBeTruthy();
    expect(view.getByText('schedulerControlHint')).toBeTruthy();
    fireEvent.click(view.getByRole('switch', { name: 'pauseScheduling' }));
    go('digestTitle');
    expect(view.getAllByRole('button', { name: 'executionTab' })[0].querySelector('[role="img"]')).not.toBeNull();
    expect(view.getAllByRole('button', { name: 'identityTab' })[0].querySelector('[role="img"]')).not.toBeNull();
    await view.findByText('0 / 20');
    for (const key of ['digestCooling','digestRetrying','digestExcluded']) expect(view.getByText(key)).toBeTruthy();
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
    expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ paused: true }));
  });

  it('keeps a linked consolidation separate from a newer run and loads history only on request', async () => {
    const patch = 'diff --git a/profile.md b/profile.md\n--- a/profile.md\n+++ b/profile.md\n@@ -1 +1 @@\n-old\n+linked\n';
    rozApi.settings.mockImplementation(async () => Response.json({provider:'pi',model:'fixture',profile:'',memory:'',instructions:''}));
    rozApi.consolidationStatus.mockImplementation(async () => Response.json({lastOutcome:'updated', lastSummary:'latest', lastDiff:patch.replace('linked','latest'), canUndo:true}));
    rozApi.events.mockImplementation(async () => Response.json([{id:12, kind:'system', time:1, body:'earlier\n'+patch}]));
    rozApi.contextHistory.mockImplementation(async () => Response.json([{id:'snap',timestamp:1,file:'profile.md',summary:'saved'}]));
    rozApi.contextHistoryDiff.mockImplementation(async () => Response.json({target:'next',diff:patch.replace('linked','history')}));
    const view = renderSettings('?consolidation=12');
    await view.findByText('earlier');
    expect(rozApi.events).toHaveBeenCalledWith(11,expect.objectContaining({through:12}));
    expect(view.getByText('latest')).toBeTruthy();
    expect(view.container.querySelector('pre')?.textContent).toContain('+linked');
    fireEvent.click(view.getByText(/^consolidationHistory/));
    expect(rozApi.contextHistoryDiff).not.toHaveBeenCalled();
    const item = view.getByText(/· saved/).closest('li')!;
    fireEvent.click(within(item).getByText('consolidationDiff'));
    await within(item).findByText('snapshotToNext');
    expect(rozApi.contextHistoryDiff).toHaveBeenCalledWith('snap');
    expect(item.querySelector('pre')?.textContent).toContain('+history');
    fireEvent.click(within(item).getByText('consolidationDiff'));
    rozApi.contextHistoryDiff.mockImplementationOnce(async () => Response.json({target:null,diff:''}));
    fireEvent.click(within(item).getByText('consolidationDiff'));
    await within(item).findByText('diffUnavailable');
    expect(item.querySelector('pre')).toBeNull();
    expect(rozApi.restoreContext).not.toHaveBeenCalled();
  });

  it('refreshes editors, topic summaries and diff after consolidation and undoes them together', async () => {
    const topics = [{topic:'build',filename:'build.md',summary:'Build · Local conventions'}];
    let settings = { provider:'pi', model:'fixture', auxiliary:{provider:'pi',model:'light',effort:''}, digest:{enabled:false, idleMinutes:30, backfillDays:7, maxPerHour:20},
      profile:'original', memory:'before', instructions:'', memoryTopics:[] as typeof topics };
    let updated = false;
    rozApi.settings.mockImplementation(async () => Response.json(settings));
    rozApi.saveSettings.mockImplementation(async patch => Response.json(settings={...settings,...patch}));
    rozApi.consolidationStatus.mockImplementation(async () => Response.json(updated
      ? {lastRunAt:new Date(2026, 0, 1, 0, 5).getTime(),lastOutcome:'updated',lastDiff:'memory/build.md\n@@ 1 @@\n+new fact',lastSummary:'added',canUndo:true}
      : {running:false}));
    rozApi.contextHistory.mockImplementation(async () => Response.json([{id:'id',timestamp:new Date(2026, 0, 1, 14, 35).getTime(),file:'profile.md',summary:'snapshot'}]));
    rozApi.consolidate.mockImplementation(async () => {
      updated=true; settings={...settings,profile:'changed',memory:'after',memoryTopics:topics};
      return Response.json({accepted:true});
    });
    rozApi.undoConsolidation.mockImplementation(async () => {
      updated=false; settings={...settings,profile:'original',memory:'before',memoryTopics:[]};
      return Response.json({});
    });
    rozApi.restoreContext.mockImplementation(async () => {
      settings={...settings,profile:'restored'};
      return Response.json({});
    });
    const view = renderSettings();
    fireEvent.click(await view.findByRole('switch',{name:'consolidationTitle'}));
    fireEvent.change(view.getByRole('combobox',{name:'consolidationHour'}),{target:{value:'19'}});
    fireEvent.click(view.getByRole('button',{name:'saveSettings'}));
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({consolidation:{enabled:true,hour:19}})));
    const click = async (name:string) => {
      const button = await view.findByRole('button',{name});
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(button);
    };
    expect(view.getByText('profile.md · memory.md · memory/*.md')).toBeTruthy();
    await click('consolidationRun');
    await view.findByDisplayValue('changed');
    expect(view.getByDisplayValue('after')).toBeTruthy();
    expect(view.getByText(/00:05:00 · consolidation_updated/)).toBeTruthy();
    expect(view.getByText(/14:35:00 · snapshot/)).toBeTruthy();
    fireEvent.click(view.getByText('consolidationDiff',{selector:'summary'}));
    expect(view.getByText('legacyDiffPreview')).toBeTruthy();
    const preview = view.getByText('new fact').closest('details');
    expect(preview?.querySelector('code')?.textContent).toBe('memory/build.md');
    expect(preview?.textContent).toContain('memory/build.md\n@@ 1 @@\n+new fact');
    expect(view.getByText(topics[0].summary)).toBeTruthy();
    await click('consolidationUndo');
    await view.findByDisplayValue('original');
    expect(view.getByDisplayValue('before')).toBeTruthy();
    expect(view.queryByText(topics[0].summary)).toBeNull();
    fireEvent.click(view.getByText(/^consolidationHistory/));
    await click('consolidationRestore');
    await view.findByDisplayValue('restored');
    expect(rozApi.restoreContext).toHaveBeenCalledWith('id');
  });

  it('translates progress toggles and consolidation controls and outcomes in all 15 locales', () => {
    const catalogs = Object.values(import.meta.glob<Record<string,string>>('../../../../shared/i18n/roz/*.json',{eager:true,import:'default'}));
    expect(catalogs).toHaveLength(15);
    for (const catalog of catalogs) {
      for (const key of ['expandProgress', 'collapseProgress', 'expandDelivery', 'collapseDelivery',
        'copyArtifact', 'openInEditor', 'artifactError', 'artifactCopied', 'artifactCopyFailed']) {
        expect(catalog[key]?.trim()).toBeTruthy();
      }
      expect(catalog.loadMoreTasks).toContain('{{shown}}');
      expect(catalog.loadMoreTasks).toContain('{{total}}');
      const keys = Object.keys(catalogs[0]).filter(key=>key.startsWith('consolidation'));
      expect(keys.length).toBeGreaterThanOrEqual(15);
      for (const key of keys) expect(catalog[key]?.trim()).toBeTruthy();
    }
  });

  it('keeps the auxiliary picker and its dirty badge in execution and never toggles daily cleanup with digests', async () => {
    const initial = { provider:'pi', model:'main', effort:'', permissionMode:'default',
      digest:{enabled:true,idleMinutes:30,backfillDays:7,maxPerHour:20},
      auxiliary:{provider:'pi',model:'first',effort:''}, consolidation:{enabled:true,hour:3} };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.models.mockImplementation(async () => Response.json({DEFAULT:'first', OPTIONS:[{value:'first'},{value:'second'}]}));
    rozApi.saveSettings.mockImplementation(async patch => Response.json({...initial,...patch}));
    const view = renderSettings('?section=execution');
    const tab = (name:string) => view.getAllByRole('button',{name})[0];
    const dirty = (name:string) => !!tab(name).querySelector('[role="img"]');
    await view.findByText('auxiliaryHint');
    const picker = () => view.getAllByLabelText('model').at(-1) as HTMLSelectElement;
    await waitFor(() => expect(picker().disabled).toBe(false));
    fireEvent.change(picker(),{target:{value:'second'}});
    expect(dirty('executionTab')).toBe(true);
    expect(dirty('digestTitle')).toBe(false);
    fireEvent.click(tab('digestTitle'));
    expect((view.getByRole('button',{name:'digestScan'}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByRole('switch',{name:'digestEnable'}));
    expect(dirty('digestTitle')).toBe(true);
    expect(dirty('identityTab')).toBe(false);
    fireEvent.click(tab('identityTab'));
    expect(view.getByRole('switch',{name:'consolidationTitle'}).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(tab('executionTab'));
    fireEvent.change(picker(),{target:{value:''}});
    expect((view.getByRole('button',{name:'saveSettings'}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(picker(),{target:{value:'second'}});
    fireEvent.click(view.getByRole('button',{name:'saveSettings'}));
    await view.findByText('common:messages.savedSuccessfully');
    expect(rozApi.saveSettings.mock.calls[0][0]).toMatchObject({
      auxiliary:{provider:'pi',model:'second',effort:''},digest:{enabled:false},
    });
    expect(dirty('executionTab')).toBe(false);
    expect(dirty('digestTitle')).toBe(false);
  });

  it('distinguishes a migrated Pi CLI default from an unconfigured auxiliary model', async () => {
    const initial = { provider:'pi', model:'', effort:'', permissionMode:'default',
      auxiliary:{provider:'pi',model:'pi-default',effort:'low'} };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.models.mockImplementation(async () => Response.json({
      DEFAULT:'pi-default', OPTIONS:[{value:'pi-default',label:'Pi CLI default',isCliDefault:true}],
    }));
    rozApi.saveSettings.mockImplementation(async patch => Response.json({...initial,...patch}));
    const view = renderSettings('?section=execution');
    await view.findByRole('option',{name:'auxiliaryEmpty'});
    const picker = view.getAllByLabelText('model')[1] as HTMLSelectElement;
    expect(picker.value).toBe('pi-default');
    fireEvent.change(picker,{target:{value:''}});
    fireEvent.click(view.getByRole('button',{name:'discardChanges'}));
    expect(picker.value).toBe('pi-default');
    fireEvent.change(picker,{target:{value:''}});
    fireEvent.click(view.getByRole('button',{name:'saveSettings'}));
    await view.findByText('common:messages.savedSuccessfully');
    expect(rozApi.saveSettings.mock.calls[0][0]).toEqual({
      requestId:expect.any(String), auxiliary:{provider:'pi',model:'',effort:''},
    });
  });

  it('preselects auxiliary execution without enabling ordinary session summaries', async () => {
    rozApi.settings.mockResolvedValue(Response.json({ provider: 'pi', model: '', effort: '', permissionMode: 'default' }));
    rozApi.models.mockImplementation(async () => Response.json({
      DEFAULT: 'fixture/light',
      OPTIONS: [{ value: 'fixture/light', label: 'Light model', effort: { values: [{ value: 'medium' }] } }],
    }));
    rozApi.saveSettings.mockImplementation(async payload => Response.json(payload));
    const view = renderSettings('?section=digest');
    const toggle = await view.findByRole('switch', { name: 'digestEnable' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(await view.findByRole('checkbox',{name:'/fixture/project'}));
    expect(view.queryByRole('combobox', { name: 'executor' })).toBeNull();
    expect(view.queryByLabelText('model')).toBeNull();
    expect(view.getByText('digestDisabledHint')).toBeTruthy();
    expect(view.getByText('auxiliaryRequired')).toBeTruthy();
    expect(toggle.matches(':disabled')).toBe(true);
    fireEvent.click(view.getAllByRole('button',{name:'identityTab'})[0]);
    expect(view.getByRole('switch',{name:'consolidationTitle'}).matches(':disabled')).toBe(true);
    expect(view.getByText('auxiliaryRequired')).toBeTruthy();
    fireEvent.click(view.getAllByRole('button',{name:'executionTab'})[0]);
    expect(view.getByRole('heading',{name:'auxiliaryTitle'})).toBeTruthy();
    expect(view.getAllByLabelText('executor').at(-1)?.textContent).toBe('Pi');
    await view.findAllByRole('option', { name: 'Light model' });
    fireEvent.change(view.getAllByLabelText('model')[1], { target: { value: 'fixture/light' } });
    fireEvent.change(view.getAllByLabelText('effort')[1], { target: { value: 'medium' } });
    fireEvent.click(view.getAllByRole('button',{name:'digestTitle'})[0]);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await view.findByText('common:messages.savedSuccessfully');
    expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      digest: expect.objectContaining({ excludedProjects:['/fixture/project'], enabled: false }),
      auxiliary: { provider: 'pi', model: 'fixture/light', effort: 'medium' },
    }));
    expect((view.getByRole('button', { name: 'digestScan' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows saved exclusions even on project load failure, and a distinct empty state without rules', async () => {
    rozApi.settings.mockResolvedValueOnce(Response.json({ provider: 'pi', digest: { excludedProjects: ['/saved/service'] } }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    projectsApi.mockRejectedValueOnce(new Error('Projects unavailable'));
    const view = renderSettings('?section=digest');
    const error = await view.findByText('Projects unavailable');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.classList.contains('text-destructive')).toBe(true);
    expect(view.getByText('service')).toBeTruthy();
    fireEvent.click(view.getByRole('checkbox', { name: '/saved/service' }));
    expect(view.queryByText('digestNoProjects')).toBeNull();
    view.unmount();

    rozApi.settings.mockResolvedValueOnce(Response.json({ provider: 'pi' }));
    projectsApi.mockResolvedValueOnce(Response.json([]));
    const empty = renderSettings('?section=digest');
    await empty.findByText('digestNoProjects');
    expect(empty.queryByRole('checkbox')).toBeNull();
  });

  it('keeps missing project rules removable and separates scan errors from progress', async () => {
    rozApi.settings.mockResolvedValue(Response.json({ provider: 'pi', auxiliary:{provider:'pi',model:'fixture'}, digest: { enabled: true, excludedProjects: ['/gone/repo'] } }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    rozApi.digestBackfill.mockRejectedValueOnce(new Error('Scan unavailable'));
    const view = renderSettings('?section=digest');
    const scan = await view.findByRole('button', { name: 'digestScan' });
    fireEvent.click(scan);
    expect(view.getByText('digestScanning')).toBeTruthy();
    const error = await view.findByText('Scan unavailable');
    expect(error.tagName).toBe('P');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.classList.contains('text-destructive')).toBe(true);
    expect(view.queryByText('digestScanning')).toBeNull();
    const missing = view.getByRole('checkbox', { name: '/gone/repo' }) as HTMLInputElement;
    expect(missing.checked).toBe(true);
    fireEvent.click(missing);
    expect(view.queryByRole('checkbox', { name: '/gone/repo' })).toBeNull();
    expect(view.getByRole('checkbox', { name: '/fixture/project' })).toBeTruthy();
  });

  it('polls running summaries every three seconds, then returns to fifteen seconds', async () => {
    rozApi.settings.mockResolvedValue(Response.json({provider:'pi',model:'fixture',digest:{enabled:true}}));
    rozApi.workspace.mockResolvedValue(Response.json({directory:'',target:'',error:''}));
    rozApi.models.mockImplementation(async () => Response.json({DEFAULT:'fixture',OPTIONS:[{value:'fixture'}]}));
    let running=true;
    rozApi.digestStatus.mockClear().mockImplementation(async () => Response.json({running,
      activeJob:running ? {title:'Active fixture',provider:'pi',cursor:12,total:24,slice:2,maxSlices:5} : null}));
    vi.useFakeTimers();
    try {
      const view=renderSettings('?section=digest');
      await act(async () => {await vi.advanceTimersByTimeAsync(0);});
      expect(view.getByText(/Active fixture/)).toBeTruthy();
      expect(view.getByRole('progressbar').getAttribute('value')).toBe('12');
      running=false;
      await act(async () => {await vi.advanceTimersByTimeAsync(2999);});
      expect(rozApi.digestStatus).toHaveBeenCalledTimes(1);
      await act(async () => {await vi.advanceTimersByTimeAsync(1);});
      expect(view.getByText('digestIdle')).toBeTruthy();
      await act(async () => {await vi.advanceTimersByTimeAsync(14999);});
      expect(rozApi.digestStatus).toHaveBeenCalledTimes(2);
      await act(async () => {await vi.advanceTimersByTimeAsync(1);});
      expect(rozApi.digestStatus).toHaveBeenCalledTimes(3);
      view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('links main discussion digests to Roz without offering ordinary session mutations', async () => {
    rozApi.settings.mockResolvedValue(Response.json({provider:'pi',model:'fixture',digest:{enabled:true}}));
    rozApi.workspace.mockResolvedValue(Response.json({directory:'',target:'',error:''}));
    rozApi.models.mockImplementation(async () => Response.json({DEFAULT:'fixture',OPTIONS:[{value:'fixture'}]}));
    rozApi.digestItems.mockImplementation(async () => Response.json({items:[{
      sessionId:'roz-main:2026-01-01',title:'Roz · 2026-01-01',provider:'Roz',status:'ready',summary:'Decision',
      topics:[],decisions:[],artifacts:[],openItems:[],link:'/roz',excluded:false,
    }]}));
    const view=renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('button',{name:'digestDetails'}));
    fireEvent.click(await view.findByText('Roz · 2026-01-01'));
    expect(view.getByRole('link',{name:'openSession'}).getAttribute('href')).toBe('/roz');
    expect(view.queryByText('digestRerun')).toBeNull();
    expect(view.queryByText('digestIgnore')).toBeNull();
  });

  it('refreshes expanded summary rows, controls and recent events', async () => {
    const initial = { provider:'pi',model:'fixture',effort:'low',permissionMode:'default',auxiliary:{provider:'pi',model:'light'},digest:{enabled:true} };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({directory:'',target:'',error:''}));
    rozApi.models.mockImplementation(async () => Response.json({DEFAULT:'fixture',OPTIONS:[{value:'fixture'}]}));
    const row={sessionId:'s',title:'Weekly',provider:'pi',status:'ready',summary:'Outcome',topics:['Topic'],
      decisions:[],artifacts:[],openItems:[],link:'/session/s',excluded:false};
    rozApi.digestItems.mockImplementation(async () => Response.json({items:[row]}));
    rozApi.digestExclude.mockImplementation(async (_id,value) => {row.excluded=value;return Response.json({excluded:value});});
    rozApi.digestRerun.mockImplementation(async () => Response.json({accepted:true}));
    const view=renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('button',{name:'digestDetails'}));
    fireEvent.click(await view.findByText('Weekly'));
    expect(view.getByText('Topic')).toBeTruthy();
    expect(view.queryByText('digestDecisions')).toBeNull();
    expect(view.getByRole('button', { name: /Weekly/ }).getAttribute('aria-expanded')).toBe('true');
    expect(view.getByRole('link',{name:'openSession'}).getAttribute('href')).toBe('/session/s');
    fireEvent.click(view.getByRole('button',{name:'digestIgnore'}));
    fireEvent.click(await view.findByRole('button',{name:'digestIncludeSession'}));
    await view.findByText('digestRestored');
    await waitFor(()=>expect((view.getByRole('button',{name:'digestRerun'}) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(view.getByRole('button',{name:'digestRerun'}));
    await view.findByText('digestQueued');
    fireEvent.click(view.getByRole('button', { name: 'indexFailed' }));
    await waitFor(()=>expect(rozApi.digestItems).toHaveBeenCalledWith('failed'));
    fireEvent.click(view.getByRole('button', { name: 'digestEvents' }));
    await view.findByText('digestEmpty');
  });

  it('does not scan an unsaved digest configuration and retries against the saved settings', async () => {
    const initial = { auxiliary: {provider:'pi', model:'light', effort:''}, provider: 'pi', model: 'fixture', effort: 'low', permissionMode: 'default',
      instructions: '', memory: '', profile: '' };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: 'fixture', OPTIONS: [{ value: 'fixture' }] }));
    rozApi.saveSettings.mockImplementation(async payload => Response.json({...initial,...payload}));
    rozApi.digestBackfill.mockImplementation(async () => Response.json({accepted:true}));
    const view = renderSettings('?section=digest');
    fireEvent.click(await view.findByRole('switch', {name:'digestEnable'}));
    const retry = view.getByRole('button',{name:'digestRetry'}) as HTMLButtonElement;
    assert.equal(retry.disabled,true);
    fireEvent.click(view.getByRole('button',{name:'saveSettings'}));
    await waitFor(()=>assert.equal(retry.disabled,false));
    fireEvent.click(retry);
    await view.findByText('digestQueued');
    expect(rozApi.digestBackfill).toHaveBeenCalledWith(true);
    fireEvent.click(view.getByRole('switch', { name: 'digestTasks' }));
    expect(retry.disabled).toBe(true);
    expect(view.getByText('saveDigestFirst')).toBeTruthy();
  });

  it('can opt into a task limit and clear it to restore parallel execution', async () => {
    const initial = { provider: 'codex', model: '', effort: '', permissionMode: 'default',
      instructions: '', memory: '', profile: '', maxConcurrentRuns: 0 };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    rozApi.saveSettings
      .mockResolvedValueOnce(Response.json({ ...initial, maxConcurrentRuns: 1 }))
      .mockResolvedValueOnce(Response.json(initial));
    const view = renderSettings('?section=execution');
    const limit = await view.findByRole('spinbutton', { name: 'parallelTaskLimit' }) as HTMLInputElement;
    const save = () => view.getByRole('button', { name: 'saveSettings' });
    assert.equal(limit.value, '');
    fireEvent.change(limit, { target: { value: '1' } });
    fireEvent.click(save());
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentRuns: 1 })));
    fireEvent.change(limit, { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentRuns: 0 })));
  });

  it('copies main permissions for review, switches to provider defaults and saves an independent mode', async () => {
    const initial = { provider: 'codex', model: '', effort: '', permissionMode: 'bypassPermissions',
      instructions: '', profile: '', memory: '', reviewExecution: null };
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async () => Response.json({ DEFAULT: '', OPTIONS: [] }));
    rozApi.saveSettings.mockImplementation(async patch => Response.json({ ...initial, ...patch }));
    const view = renderSettings('?section=execution');
    const toggle = await view.findByRole('switch', { name: 'reviewSeparate' });
    fireEvent.click(toggle);
    const modes = () => view.getAllByLabelText('chat:codex.permissionMode') as HTMLSelectElement[];
    expect(modes().map(select => select.value)).toEqual(['bypassPermissions', 'bypassPermissions']);
    fireEvent.change(view.getAllByLabelText('executor')[1], { target: { value: 'pi' } });
    expect(modes()[1].value).toBe('default');
    fireEvent.change(modes()[1], { target: { value: 'plan' } });
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      permissionMode: 'bypassPermissions',
      reviewExecution: { provider: 'pi', model: '', effort: '', permissionMode: 'plan' },
    })));
    fireEvent.click(toggle);
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => expect(rozApi.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ reviewExecution: null })));
  });

  it('RozSettings supports enabling, saving, and resetting a separate task default executor', async () => {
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
    rozApi.settings.mockResolvedValue(Response.json(initial));
    rozApi.workspace.mockResolvedValue(Response.json({ directory: '', target: '', error: '' }));
    rozApi.models.mockImplementation(async (provider?: string) => {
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
        permissionMode: 'default',
      },
    };
    rozApi.saveSettings
      .mockResolvedValueOnce(Response.json(savedWithTask))
      .mockResolvedValueOnce(Response.json(initial));

    const view = renderSettings('?section=execution');
    const toggle = await view.findByRole('switch', { name: 'taskExecutorSeparate' });
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.ok(view.getByText('taskExecutorInheritHint'));
    assert.equal(view.getAllByRole('combobox', {name:'executor'}).length, 1);

    // Enable separate task executor and switch it to Codex / gpt-5.6-sol without changing main executor.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    const executorSelects = view.getAllByRole('combobox', {name:'executor'});
    assert.equal(executorSelects.length, 2);
    fireEvent.change(executorSelects[1], { target: { value: 'codex' } });

    await waitFor(() => {
      const modelSelects = view.getAllByLabelText('model') as HTMLSelectElement[];
      expect(Array.from(modelSelects[1].options).map((o) => o.value)).toContain('gpt-5.6-sol');
    });
    fireEvent.change(view.getAllByLabelText('model')[1], { target: { value: 'gpt-5.6-sol' } });

    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(rozApi.saveSettings.mock.calls.length, 1));
    expect(rozApi.saveSettings.mock.calls[0][0]).toMatchObject({
      provider: 'opencode',
      model: 'openai/gpt-5',
      taskExecution: {
        provider: 'codex',
        model: 'gpt-5.6-sol',
        effort: '',
        permissionMode: 'default',
      },
    });

    // Disable separate task executor -> sends `taskExecution: null` to inherit main conversation defaults again.
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    fireEvent.click(view.getByRole('button', { name: 'saveSettings' }));
    await waitFor(() => assert.equal(rozApi.saveSettings.mock.calls.length, 2));
    expect(rozApi.saveSettings.mock.calls[1][0]).toMatchObject({
      provider: 'opencode',
      model: 'openai/gpt-5',
      taskExecution: null,
    });
  });
});
