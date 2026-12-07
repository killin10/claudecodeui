import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, it, vi } from 'vitest';

import {
  AssistantTaskEventCard,
  formatAssistantTaskReplyPrefix,
  replaceAssistantTaskReplyPrefix,
} from '@/modules/personal-agent/AssistantTaskEventCard';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import type { AgentTaskEvent } from '@shared/personal-agent';

const personalAgentApi = vi.hoisted(() => ({
  workspace: vi.fn(),
  previewWorkspaceMove: vi.fn(),
  moveWorkspace: vi.fn(),
}));

const wsListeners = vi.hoisted(() => new Set<(event: { kind?: string }) => void>());

vi.mock('@/shared/api', () => ({
  api: { personalAgent: personalAgentApi },
  readPersonalAgentJson: async (response: Response) => response.json(),
}));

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

vi.mock('@/modules/project-creation-wizard', () => ({
  WorkspacePathField: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <input aria-label="workspace-path" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('personal-agent UI', () => {
  beforeEach(() => {
    personalAgentApi.workspace.mockReset();
    personalAgentApi.previewWorkspaceMove.mockReset();
    personalAgentApi.moveWorkspace.mockReset();
    wsListeners.clear();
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
      body: 'Draft is ready.',
      time: 1000,
      run: 'run-1',
      artifacts: [{ id: 'a1', title: 'Summary', path: '/tmp/summary.md' }],
      files: [{ path: '/tmp/report.md', change: 'created' }],
    };

    const { getByText, rerender, queryByText } = render(
      <MemoryRouter>
        <AssistantTaskEventCard
          event={activeEvent}
          onFileOpen={(filePath) => opened.push(filePath)}
          onReply={(id, title) => replied.push([id, title])}
        />
      </MemoryRouter>,
    );

    fireEvent.click(getByText('Summary'));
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
});
