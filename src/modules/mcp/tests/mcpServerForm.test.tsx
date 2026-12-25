import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import McpServerFormModal from '@/modules/mcp/McpServerFormModal';
import type { McpCapabilitiesByProvider, McpScope, SaveMcpServerPayload } from '@/shared/types';

const capabilities: McpCapabilitiesByProvider = {
  pi: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] },
  claude: { scopes: ['user', 'local', 'project'], transports: ['stdio', 'http', 'sse'], fields: [] },
  cursor: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] },
  codex: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd', 'envVars', 'bearerTokenEnvVar', 'envHttpHeaders'] },
  antigravity: { scopes: ['user'], transports: ['stdio', 'http'], fields: [] },
  opencode: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: [] },
};

const renderModal = (options?: {
  scopeOptions?: McpScope[];
  workspacePath?: string;
  capabilities?: McpCapabilitiesByProvider;
  onSubmit?: (payload: SaveMcpServerPayload) => Promise<void>;
}) => {
  const onSubmit = options?.onSubmit ?? vi.fn(async () => {});
  render(
    <McpServerFormModal
      editingServer={null}
      scopeOptions={options?.scopeOptions ?? ['user']}
      workspacePath={options?.workspacePath ?? ''}
      capabilities={options?.capabilities ?? capabilities}
      onClose={vi.fn()}
      onSubmit={onSubmit}
    />,
  );
  const dialog = screen.getByText('Add MCP Server', { selector: 'h3' }).closest('div.max-h-\\[90vh\\]') as HTMLElement;
  return { dialog, onSubmit };
};

test('the edit form keeps the sole Pi definition when unchecked and reads disabled copies as unchecked', async () => {
  const absent = { presence: 'absent', differs: false } as const;
  for (const enabled of [true, false]) {
    const submitted: SaveMcpServerPayload[] = [];
    const { unmount } = render(
      <McpServerFormModal
        editingServer={{
          name: 'pi-only', scope: 'user', managed: false, hasDrift: false,
          definition: { transport: 'stdio', command: 'node', cwd: '/work' },
          providers: {
            claude: absent, cursor: absent, codex: absent, antigravity: absent, opencode: absent,
            pi: { presence: 'present', differs: false, enabled },
          },
        }}
        scopeOptions={['user']} workspacePath="" capabilities={capabilities} onClose={vi.fn()}
        onSubmit={async (payload) => { submitted.push(payload); }}
      />,
    );
    const checkbox = screen.getByRole('checkbox', { name: 'Pi' });
    assert.equal(checkbox.getAttribute('aria-checked'), String(enabled));
    fireEvent.click(checkbox);
    const submit = screen.getByRole('button', { name: 'Update Server' }) as HTMLButtonElement;
    assert.equal(submit.disabled, false);
    fireEvent.click(submit);
    await waitFor(() => assert.equal(submitted.length, 1));
    assert.deepEqual(submitted[0].providers, ['pi']);
    assert.equal(submitted[0].piEnabled, !enabled);
    assert.equal(submitted[0].cwd, '/work');
    unmount();
  }
});

test('JSON mode validates providers against the parsed sse transport and filters unsupported providers', async () => {
  const submitted: SaveMcpServerPayload[] = [];
  const { dialog } = renderModal({
    onSubmit: async (payload) => {
      submitted.push(payload);
    },
  });
  const checkbox = (name: string) => within(dialog).getByRole('checkbox', { name }) as HTMLButtonElement;

  fireEvent.click(within(dialog).getByRole('button', { name: 'JSON Import' }));
  fireEvent.change(within(dialog).getByLabelText(/Server Name/), { target: { value: 'events-json' } });
  fireEvent.change(within(dialog).getByLabelText(/JSON Configuration/), {
    target: { value: JSON.stringify({ type: 'sse', url: 'https://events.example/sse' }) },
  });

  // Only Claude supports sse; other providers are unticked and disabled with transport rejection tooltips.
  assert.equal(checkbox('Claude').getAttribute('aria-checked'), 'true');
  assert.equal(checkbox('Claude').disabled, false);
  assert.equal(checkbox('Codex').getAttribute('aria-checked'), 'false');
  assert.equal(checkbox('Codex').disabled, true);
  assert.equal(checkbox('Cursor').getAttribute('aria-checked'), 'false');
  assert.equal(checkbox('Cursor').disabled, true);
  assert.equal(checkbox('OpenCode').getAttribute('aria-checked'), 'false');
  assert.equal(checkbox('OpenCode').disabled, true);
  assert.equal(checkbox('Antigravity').getAttribute('aria-checked'), 'false');
  assert.equal(checkbox('Antigravity').disabled, true);

  // Clicking a disabled provider does not re-enable it.
  fireEvent.click(checkbox('Codex'));
  assert.equal(checkbox('Codex').getAttribute('aria-checked'), 'false');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Add Server' }));
  await waitFor(() => assert.equal(submitted.length, 1));
  assert.deepEqual(submitted[0]?.providers, ['claude']);
  assert.equal(submitted[0]?.transport, 'sse');
});

test('switching scope reconciles unsupported form transport and re-validates JSON transport', () => {
  // Local scope supports sse (via Claude), while project scope supports only stdio/http.
  const splitCapabilities: McpCapabilitiesByProvider = {
    claude: { scopes: ['local'], transports: ['stdio', 'http', 'sse'], fields: [] },
    codex: { scopes: ['project'], transports: ['stdio', 'http'], fields: [] },
  };

  const { dialog } = renderModal({
    scopeOptions: ['local', 'project'],
    workspacePath: '/work/alpha',
    capabilities: splitCapabilities,
  });

  // In form mode, pick sse under local, then switch to project: transport falls back to stdio.
  const transportSelect = within(dialog).getByLabelText(/Transport Type/) as HTMLSelectElement;
  fireEvent.change(transportSelect, { target: { value: 'sse' } });
  assert.equal(transportSelect.value, 'sse');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Project' }));
  assert.equal(transportSelect.value, 'stdio');

  // Switch back to local, re-select Claude, enter JSON mode with sse, then switch to project: JSON validation rejects sse.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Claude Local' }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Claude' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'JSON Import' }));
  fireEvent.change(within(dialog).getByLabelText(/Server Name/), { target: { value: 'sse-server' } });
  fireEvent.change(within(dialog).getByLabelText(/JSON Configuration/), {
    target: { value: JSON.stringify({ type: 'sse', url: 'https://events.example/sse' }) },
  });

  const submitButton = within(dialog).getByRole('button', { name: 'Add Server' }) as HTMLButtonElement;
  assert.equal(submitButton.disabled, false);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Project' }));
  assert.equal(submitButton.disabled, true);
  assert.ok(within(dialog).getByText(/No agent in this scope supports sse/i));
});
