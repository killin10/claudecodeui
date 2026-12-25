import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import McpServers from '@/modules/mcp/McpServers';
import type { AggregatedMcpServer, McpScope } from '@/shared/types';

/**
 * The MCP settings page is one list across every coding agent: a row per
 * server name, a chip per agent showing whether it holds a copy. Chips write
 * or remove that one agent's copy; Delete removes the row from every agent.
 */

type Call = { name: string; args: unknown[] };
const calls: Call[] = [];
let scopes: Record<McpScope, AggregatedMcpServer[]> = { user: [], project: [], local: [] };
let scopesByWorkspace: Record<string, Record<McpScope, AggregatedMcpServer[]>> = {};
let aggregatedGate: (() => Promise<void>) | null = null;
let saveMcpServerGate: (() => Promise<void>) | null = null;
let deleteEverywhereGate: (() => Promise<void>) | null = null;
let deleteEverywhereResults: Array<{ provider: string; removed?: boolean; error?: string }> = [];

const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const record = (name: string) => async (...args: unknown[]) => {
    calls.push({ name, args });
    return json({ results: [] });
  };
  return {
    ...actual,
    api: {
      providers: {
        capabilities: async () => json({
          providers: [
            { provider: 'claude', mcp: { scopes: ['user', 'local', 'project'], transports: ['stdio', 'http', 'sse'], fields: [] } },
            { provider: 'cursor', mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] } },
            { provider: 'codex', mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd', 'envVars', 'bearerTokenEnvVar', 'envHttpHeaders'] } },
            { provider: 'antigravity', mcp: { scopes: ['user'], transports: ['stdio', 'http'], fields: [] } },
            { provider: 'opencode', mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: [] } },
            { provider: 'pi', mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] } },
          ],
        }),
        aggregatedMcpServers: async (...args: unknown[]) => {
          calls.push({ name: 'aggregated', args });
          if (aggregatedGate) {
            await aggregatedGate();
          }
          const params = (args[0] ?? {}) as { workspacePath?: string };
          const selectedScopes = (params.workspacePath && scopesByWorkspace[params.workspacePath]) || scopes;
          return json({ scopes: selectedScopes });
        },
        saveMcpServer: async (...args: unknown[]) => {
          calls.push({ name: 'saveMcpServer', args });
          if (saveMcpServerGate) {
            await saveMcpServerGate();
          }
          return json({ results: [] });
        },
        setMcpServerEnabled: record('setMcpServerEnabled'),
        deleteMcpServer: record('deleteMcpServer'),
        saveMcpServerToProviders: record('saveToProviders'),
        deleteMcpServerFromAllProviders: async (...args: unknown[]) => {
          calls.push({ name: 'deleteEverywhere', args });
          if (deleteEverywhereGate) {
            await deleteEverywhereGate();
          }
          return json({ results: deleteEverywhereResults });
        },
      },
    },
  };
});

const row = (overrides: Partial<AggregatedMcpServer>): AggregatedMcpServer => ({
  name: 'shared',
  scope: 'user',
  definition: { transport: 'http', url: 'https://a.example/mcp', headers: {} },
  providers: {
    claude: { presence: 'present', differs: false },
    cursor: { presence: 'present', differs: false },
    codex: { presence: 'present', differs: true },
    opencode: { presence: 'absent', differs: false },
    antigravity: { presence: 'absent', differs: false },
    pi: { presence: 'absent', differs: false },
  },
  hasDrift: true,
  managed: false,
  ...overrides,
});

const projects = [
  { projectId: 'p1', displayName: 'Alpha', path: '/work/alpha' },
  { projectId: 'p2', displayName: 'Beta', path: '/work/beta' },
];

const renderPage = () => render(<McpServers currentProjects={projects} />);

const chip = (rowElement: HTMLElement, provider: string) => within(rowElement).getByRole('switch', { name: provider });

beforeEach(() => {
  calls.length = 0;
  aggregatedGate = null;
  saveMcpServerGate = null;
  deleteEverywhereGate = null;
  deleteEverywhereResults = [];
  scopesByWorkspace = {};
  scopes = {
    user: [row({}), row({ name: 'cloudcli-browser', managed: true, hasDrift: false, definition: { transport: 'stdio', command: 'node' } })],
    project: [row({ name: 'repo-tool', scope: 'project', workspacePath: '/work/alpha', hasDrift: false, providers: {
      claude: { presence: 'present', differs: false },
      cursor: { presence: 'absent', differs: false },
      codex: { presence: 'absent', differs: false },
      opencode: { presence: 'absent', differs: false },
      antigravity: { presence: 'unsupported', differs: false },
      pi: { presence: 'absent', differs: false },
    } })],
    local: [row({ name: 'claude-only', scope: 'local', workspacePath: '/work/alpha', hasDrift: false, providers: {
      claude: { presence: 'present', differs: false },
      cursor: { presence: 'unsupported', differs: false },
      codex: { presence: 'unsupported', differs: false },
      opencode: { presence: 'unsupported', differs: false },
      antigravity: { presence: 'unsupported', differs: false },
      pi: { presence: 'unsupported', differs: false },
    } })],
  };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('the user view lists one row per server with a chip per agent and flags drifted copies', async () => {
  renderPage();
  const shared = (await screen.findByText('shared')).closest('div.rounded-lg') as HTMLElement;

  assert.equal(chip(shared, 'Claude').getAttribute('aria-checked'), 'true');
  assert.equal(chip(shared, 'OpenCode').getAttribute('aria-checked'), 'false');
  assert.ok(within(shared).getByText('Differs'));
  assert.match(chip(shared, 'Codex').getAttribute('title') ?? '', /different copy/);

  // Managed rows have no edit or delete buttons and their chips are inert.
  const managed = screen.getByText('cloudcli-browser').closest('div.rounded-lg') as HTMLElement;
  assert.equal(within(managed).queryByRole('button', { name: 'Delete server' }), null);
  assert.equal((chip(managed, 'Claude') as HTMLButtonElement).disabled, true);
});

test('a chip writes or removes that one agent\'s copy, and the last copy is guarded', async () => {
  renderPage();
  const shared = (await screen.findByText('shared')).closest('div.rounded-lg') as HTMLElement;

  fireEvent.click(chip(shared, 'Antigravity'));
  await waitFor(() => assert.ok(calls.some((call) => call.name === 'saveMcpServer')));
  const save = calls.find((call) => call.name === 'saveMcpServer');
  assert.equal(save?.args[0], 'antigravity');
  assert.deepEqual(save?.args[1], {
    transport: 'http', url: 'https://a.example/mcp', headers: {}, name: 'shared', scope: 'user', workspacePath: undefined,
  });

  fireEvent.click(chip(shared, 'Cursor'));
  await waitFor(() => assert.ok(calls.some((call) => call.name === 'deleteMcpServer')));
  assert.deepEqual(calls.find((call) => call.name === 'deleteMcpServer')?.args, ['cursor', 'shared', { scope: 'user', workspacePath: undefined }]);

  // claude-only rows: the sole present chip cannot be unticked; Delete is the way out.
  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  const claudeOnly = (await screen.findByText('claude-only')).closest('div.rounded-lg') as HTMLElement;
  assert.equal((chip(claudeOnly, 'Claude') as HTMLButtonElement).disabled, true);
  assert.equal((chip(claudeOnly, 'Codex') as HTMLButtonElement).disabled, true);

  fireEvent.click(within(claudeOnly).getByRole('button', { name: 'Delete server' }));
  await waitFor(() => assert.ok(calls.some((call) => call.name === 'deleteEverywhere')));
  assert.deepEqual(calls.find((call) => call.name === 'deleteEverywhere')?.args, ['claude-only', { scope: 'local', workspacePath: '/work/alpha' }]);
});

test('the sole Pi chip disables and restores the stored copy after refresh, without deleting it', async () => {
  const server = row({ name: 'zai-search', hasDrift: false });
  for (const copy of Object.values(server.providers)) {
    copy.presence = 'absent';
    copy.differs = false;
  }
  server.providers.pi = { presence: 'present', differs: false, enabled: true };
  scopes.user = [server];
  renderPage();
  const pi = await screen.findByRole('switch', { name: 'Pi' }) as HTMLButtonElement;
  assert.equal(pi.disabled, false);
  for (const enabled of [false, true]) {
    server.providers.pi.enabled = enabled;
    fireEvent.click(pi);
    await waitFor(() => assert.equal(pi.getAttribute('aria-checked'), String(enabled)));
    assert.deepEqual(calls.filter(call => call.name !== 'aggregated').at(-1), {
      name: 'setMcpServerEnabled', args: ['pi', 'zai-search', { scope: 'user', workspacePath: undefined, enabled }],
    });
  }
});

test('unchecking only Pi in a shared server form does not rewrite other agents or copy their credentials', async () => {
  const shared = row({});
  shared.providers.pi = { presence: 'present', differs: true, enabled: true };
  scopes.user = [shared];
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit server' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Pi' }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Server' }));
  await waitFor(() => assert.deepEqual(calls.filter(call => call.name !== 'aggregated'), [{
    name: 'setMcpServerEnabled', args: ['pi', 'shared', { scope: 'user', workspacePath: undefined, enabled: false }],
  }]));
});

test('the project view loads the selected workspace and shows its project and Claude-local rows', async () => {
  renderPage();
  await screen.findByText('shared');
  assert.deepEqual(calls.filter((call) => call.name === 'aggregated').at(-1)?.args, [{}]);

  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await screen.findByText('repo-tool');
  assert.deepEqual(calls.filter((call) => call.name === 'aggregated').at(-1)?.args, [{ workspacePath: '/work/alpha' }]);
  assert.equal(screen.queryByText('shared'), null);
  const local = screen.getByText('claude-only').closest('div.rounded-lg') as HTMLElement;
  assert.ok(within(local).getByText('Claude Local'));
});

test('the add form writes to every ticked agent and unticks agents that cannot speak the chosen transport', async () => {
  renderPage();
  await screen.findByText('shared');
  fireEvent.click(screen.getByRole('button', { name: 'Add MCP Server' }));

  const dialog = await screen.findByText('Add MCP Server', { selector: 'h3' });
  const form = dialog.closest('div.max-h-\\[90vh\\]') as HTMLElement;
  const checkbox = (name: string) => within(form).getByRole('checkbox', { name }) as HTMLButtonElement;
  // Every agent that can take a user-scoped stdio server starts ticked.
  assert.equal(checkbox('Claude').getAttribute('aria-checked'), 'true');
  assert.equal(checkbox('OpenCode').getAttribute('aria-checked'), 'true');

  fireEvent.change(within(form).getByLabelText(/Transport Type/), { target: { value: 'sse' } });
  assert.equal(checkbox('Claude').getAttribute('aria-checked'), 'true');
  assert.equal(checkbox('Codex').getAttribute('aria-checked'), 'false');
  assert.equal(checkbox('Codex').disabled, true);

  fireEvent.change(within(form).getByLabelText(/Server Name/), { target: { value: 'events' } });
  fireEvent.change(within(form).getByLabelText(/URL/), { target: { value: 'https://events.example/sse' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Add Server' }));

  await waitFor(() => assert.ok(calls.some((call) => call.name === 'saveToProviders')));
  const save = calls.find((call) => call.name === 'saveToProviders');
  assert.equal(save?.args[0], 'events');
  const payload = save?.args[1] as Record<string, unknown>;
  assert.deepEqual(payload.providers, ['claude']);
  assert.equal(payload.transport, 'sse');
  assert.equal(payload.scope, 'user');
  assert.equal(payload.previousName, undefined);
});

test('switching views while a mutation is in flight never overwrites the new view with stale rows', async () => {
  let resolveToggle!: () => void;
  saveMcpServerGate = () => new Promise<void>((resolve) => {
    resolveToggle = resolve;
  });

  renderPage();
  const shared = (await screen.findByText('shared')).closest('div.rounded-lg') as HTMLElement;

  // Start a mutation on the user view and immediately switch to the project view.
  fireEvent.click(chip(shared, 'Antigravity'));
  await waitFor(() => assert.ok(calls.some((call) => call.name === 'saveMcpServer')));

  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await screen.findByText('repo-tool');
  const loadsBeforeResolve = calls.filter((call) => call.name === 'aggregated').length;

  // Resolving the earlier user-view mutation must not trigger a stale user-view refresh.
  resolveToggle();
  await waitFor(() => assert.equal(screen.getByText('repo-tool').textContent, 'repo-tool'));
  assert.equal(screen.queryByText('shared'), null);
  assert.equal(calls.filter((call) => call.name === 'aggregated').length, loadsBeforeResolve);
});

test('switching projects while a delete is in flight never clobbers the newly selected project', async () => {
  scopesByWorkspace = {
    '/work/alpha': scopes,
    '/work/beta': {
      user: scopes.user,
      project: [row({ name: 'beta-tool', scope: 'project', workspacePath: '/work/beta', hasDrift: false })],
      local: [],
    },
  };
  let resolveDelete!: () => void;
  deleteEverywhereGate = () => new Promise<void>((resolve) => {
    resolveDelete = resolve;
  });

  renderPage();
  await screen.findByText('shared');
  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  const alphaRow = (await screen.findByText('repo-tool')).closest('div.rounded-lg') as HTMLElement;

  fireEvent.click(within(alphaRow).getByRole('button', { name: 'Delete server' }));
  await waitFor(() => assert.ok(calls.some((call) => call.name === 'deleteEverywhere')));

  fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/work/beta' } });
  await screen.findByText('beta-tool');
  const loadsBeforeResolve = calls.filter((call) => call.name === 'aggregated').length;

  resolveDelete();
  await waitFor(() => assert.equal(screen.getByText('beta-tool').textContent, 'beta-tool'));
  assert.equal(screen.queryByText('repo-tool'), null);
  assert.equal(calls.filter((call) => call.name === 'aggregated').length, loadsBeforeResolve);
});

test('clicking the already-active scope pill while a fetch is pending does not freeze loading state', async () => {
  let resolveInitialLoad!: () => void;
  aggregatedGate = () => new Promise<void>((resolve) => {
    resolveInitialLoad = resolve;
  });

  renderPage();
  await waitFor(() => assert.equal(calls.filter((call) => call.name === 'aggregated').length, 1));
  assert.ok(screen.getByText(/loading/i));

  // Clicking the already-active User pill must be a no-op rather than invalidating the in-flight load.
  fireEvent.click(screen.getByRole('button', { name: 'User' }));

  resolveInitialLoad();
  await screen.findByText('shared');
  assert.equal(screen.queryByText(/loading/i), null);
  assert.equal(calls.filter((call) => call.name === 'aggregated').length, 1);

  // Repeat for the Project scope: clicking Project or re-selecting the active project while pending keeps it loading cleanly.
  let resolveProjectLoad!: () => void;
  aggregatedGate = () => new Promise<void>((resolve) => {
    resolveProjectLoad = resolve;
  });

  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await waitFor(() => assert.equal(calls.filter((call) => call.name === 'aggregated').length, 2));

  fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: '/work/alpha' } });

  resolveProjectLoad();
  await screen.findByText('repo-tool');
  assert.equal(screen.queryByText(/loading/i), null);
  assert.equal(calls.filter((call) => call.name === 'aggregated').length, 2);
});

test('deleteServer surfaces per-provider fan-out failures instead of reporting success', async () => {
  deleteEverywhereResults = [
    { provider: 'claude', removed: true },
    { provider: 'codex', removed: false, error: 'Permission denied' },
  ];

  renderPage();
  const shared = (await screen.findByText('shared')).closest('div.rounded-lg') as HTMLElement;
  const loadsBeforeDelete = calls.filter((call) => call.name === 'aggregated').length;

  fireEvent.click(within(shared).getByRole('button', { name: 'Delete server' }));

  const alert = await screen.findByRole('alert');
  assert.equal(alert.textContent, 'Codex: Permission denied');
  assert.equal(screen.queryByText('Settings saved successfully!'), null);
  assert.equal(calls.filter((call) => call.name === 'aggregated').length, loadsBeforeDelete + 1);
});
