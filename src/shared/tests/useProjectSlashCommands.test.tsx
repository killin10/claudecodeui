import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * The composer's `/` menu and the quick settings Commands tab must offer the
 * same list, so both read it from this hook. It assembles the server's
 * built-in and custom commands with the provider's skills — each skill once,
 * however many plugin folders expose it — and reports loading and failure so a
 * list can tell "nothing yet" from "nothing" from "broken".
 */

const listCommands = vi.fn();
const listSkills = vi.fn();
const capabilities = vi.fn();
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  loadCapabilities: () => capabilities(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    commands: { list: (...args: unknown[]) => listCommands(...args) },
    providers: { skills: (...args: unknown[]) => listSkills(...args) },
  },
}));

const project: Project = {
  projectId: 'p1',
  displayName: 'Triage',
  fullPath: '/work/triage-repo',
};

const jsonResponse = (body: unknown, ok = true) => ({ ok, json: async () => body });

beforeEach(() => {
  listCommands.mockReset();
  listSkills.mockReset();
  capabilities.mockReset();
  capabilities.mockResolvedValue({});
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('assembles built-in, deduped skills and custom commands in that order', async () => {
  listCommands.mockResolvedValue(jsonResponse({
    builtIn: [{ name: '/help', description: 'Show help' }],
    custom: [{ name: '/deploy', description: 'Deploy it' }],
  }));
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      skills: [
        { name: 'review', command: '/review', scope: 'plugin', description: 'Review code', pluginName: 'a', sourcePath: '/a' },
        { name: 'review', command: '/review', scope: 'plugin', description: 'Review code', pluginName: 'b', sourcePath: '/b' },
        { name: 'commit', command: '/commit', scope: 'user', description: 'Write a commit' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type]),
    [['/help', 'built-in'], ['/review', 'skill'], ['/commit', 'skill'], ['/deploy', 'custom']],
  );
  const review = result.current.commands[1];
  assert.equal(review.namespace, 'skill');
  assert.equal(review.path, '/a');
  assert.deepEqual(review.metadata, {
    type: 'plugin',
    scope: 'plugin',
    sourcePath: '/a',
    pluginName: 'a',
    pluginId: undefined,
    skillName: 'review',
  });
  assert.equal(result.current.error, false);
  assert.deepEqual(listCommands.mock.calls[0], ['/work/triage-repo']);
  assert.deepEqual(listSkills.mock.calls[0], ['claude', { workspacePath: '/work/triage-repo' }]);
});

test('no project yields an empty list without a request', async () => {
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(null, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(result.current.commands, []);
  assert.equal(result.current.error, false);
  assert.equal(listCommands.mock.calls.length, 0);
});

test('Antigravity text chat does not load another provider’s commands', async () => {
  capabilities.mockResolvedValue({
    antigravity: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({ data: { invocations: [
    { name: '/plan', description: 'Plan', kind: 'command' },
  ] } }));
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'antigravity'));
  await waitFor(() => assert.deepEqual(result.current.commands.map(command => command.name), ['/btw', '/clear', '/plan']));
  assert.equal(listCommands.mock.calls.length, 0);
  assert.deepEqual(listSkills.mock.calls[0], ['antigravity', { workspacePath: '/work/triage-repo' }]);
});

test('a failed command request yields an empty list and the error flag', async () => {
  listCommands.mockResolvedValue(jsonResponse({}, false));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.error, true));
  assert.deepEqual(result.current.commands, []);
  assert.equal(result.current.isLoading, false);
});

test('a failed skills request keeps the server commands', async () => {
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/clear' }], custom: [] }));
  listSkills.mockResolvedValue(jsonResponse({}, false));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(result.current.commands.map((command) => command.name), ['/clear']);
  assert.equal(result.current.error, false);
});

test('a disabled consumer does not request until it is enabled', async () => {
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/help' }], custom: [] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [] } }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result, rerender } = renderHook(
    ({ enabled }: { enabled: boolean }) => useProjectSlashCommands(project, 'claude', { enabled }),
    { initialProps: { enabled: false } },
  );

  assert.equal(listCommands.mock.calls.length, 0);
  assert.deepEqual(result.current.commands, []);

  rerender({ enabled: true });
  await waitFor(() => assert.equal(result.current.commands.length, 1));
  assert.equal(listCommands.mock.calls.length, 1);
});

test('OpenCode uses its native catalog and overrides compact without offering Claude custom commands', async () => {
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/help' }, { name: '/compact' }], custom: [{ name: '/claude-only' }] }));
  listSkills.mockResolvedValue(jsonResponse({ data: {
    skills: [{ name: 'stale', command: '/stale', scope: 'project' }],
    invocations: [{ name: '/compact', kind: 'command' }, { name: '/review', kind: 'skill', path: '/skill.md' }],
  } }));
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'opencode'));
  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type, command.namespace]),
    [['/help', 'built-in', undefined], ['/compact', 'native', 'builtin'], ['/review', 'skill', 'skill']],
  );
});

test('Pi maps native skills to skill namespace and native commands to builtin namespace', async () => {
  capabilities.mockResolvedValue({
    pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      skills: [{ name: 'review', command: '/review', scope: 'user', description: 'Disk skill' }],
      invocations: [
        { name: '/compact', description: 'Compact context', kind: 'command' },
        { name: '/skill:review', description: 'Review PR', kind: 'skill' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'pi'));
  await waitFor(() => assert.equal(result.current.isLoading, false));

  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type, command.namespace]),
    [
      ['/btw', 'built-in', 'builtin'],
      ['/clear', 'built-in', 'builtin'],
      ['/compact', 'native', 'builtin'],
      ['/skill:review', 'skill', 'skill'],
    ],
  );
  assert.equal(listCommands.mock.calls.length, 0);
});

test('Pi falls back to filesystem skills when native invocations probe returns empty', async () => {
  capabilities.mockResolvedValue({
    pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      skills: [{ name: 'review', command: '/review', scope: 'user', description: 'Review code' }],
      invocations: [],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'pi'));
  await waitFor(() => assert.equal(result.current.isLoading, false));

  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type, command.namespace]),
    [
      ['/btw', 'built-in', 'builtin'],
      ['/clear', 'built-in', 'builtin'],
      ['/review', 'skill', 'skill'],
    ],
  );
});

test('Pi merges deduplicated filesystem skills when native invocations only contain non-skill commands', async () => {
  capabilities.mockResolvedValue({
    pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      skills: [
        { name: 'compact', command: '/compact', scope: 'user', description: 'Duplicate name' },
        { name: 'review', command: '/review', scope: 'project', description: 'Review code' },
      ],
      invocations: [
        { name: '/compact', description: 'Compact Pi context', kind: 'command' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'pi'));
  await waitFor(() => assert.equal(result.current.isLoading, false));

  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type, command.namespace]),
    [
      ['/btw', 'built-in', 'builtin'],
      ['/clear', 'built-in', 'builtin'],
      ['/compact', 'native', 'builtin'],
      ['/review', 'skill', 'skill'],
    ],
  );
});

test('stably sorts interleaved native commands and skills into CommandMenu visual namespace order', async () => {
  capabilities.mockResolvedValue({
    pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      invocations: [
        { name: '/skill:alpha', description: 'Alpha skill', kind: 'skill' },
        { name: '/compact', description: 'Compact Pi context', kind: 'command' },
        { name: '/skill:beta', description: 'Beta skill', kind: 'skill' },
        { name: '/help', description: 'Pi native help', kind: 'command' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'pi'));
  await waitFor(() => assert.equal(result.current.isLoading, false));

  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.namespace]),
    [
      ['/btw', 'builtin'],
      ['/clear', 'builtin'],
      ['/compact', 'builtin'],
      ['/help', 'builtin'],
      ['/skill:alpha', 'skill'],
      ['/skill:beta', 'skill'],
    ],
  );
});

for (const provider of ['claude', 'codex', 'opencode', 'cursor'] as const) {
  test(`/btw is listed once according to ${provider} capabilities`, async () => {
    const supported = provider !== 'cursor';
    capabilities.mockResolvedValue({ [provider]: { supportsSideQuestions: supported } });
    listCommands.mockResolvedValue(jsonResponse({ builtIn: [], custom: [{ name: '/btw' }] }));
    listSkills.mockResolvedValue(jsonResponse({ success: true, data: { skills: [
      { name: 'btw', command: '/btw', scope: 'user' },
    ] } }));
    const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
    const { result } = renderHook(() => useProjectSlashCommands(project, provider));
    await waitFor(() => assert.equal(result.current.isLoading, false));
    const commands = result.current.commands.filter(command => command.name === '/btw');
    assert.equal(commands.length, supported ? 1 : 0);
    if (supported) assert.equal(commands[0].metadata?.inputOnly, true);
  });
}

test('excludeCommands filters out unsupported commands without dropping the rest of the catalog', async () => {
  capabilities.mockResolvedValue({
    pi: { supportsSideQuestions: true, supportsContextClearing: true, usesNativeSlashCommands: true },
  });
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      invocations: [
        { name: '/compact', description: 'Compact Pi context', kind: 'command' },
        { name: '/skill:review', description: 'Review PR', kind: 'skill' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result, rerender } = renderHook(
    ({ excludeCommands }: { excludeCommands?: readonly string[] }) =>
      useProjectSlashCommands(project, 'pi', { excludeCommands }),
    { initialProps: { excludeCommands: ['/compact'] as readonly string[] | undefined } },
  );
  await waitFor(() => assert.equal(result.current.isLoading, false));

  assert.deepEqual(
    result.current.commands.map((command) => command.name),
    ['/btw', '/clear', '/skill:review'],
  );

  // Removing the exclusion restores /compact immediately without a second fetch.
  rerender({ excludeCommands: undefined });
  assert.deepEqual(
    result.current.commands.map((command) => command.name),
    ['/btw', '/clear', '/compact', '/skill:review'],
  );
  assert.equal(listSkills.mock.calls.length, 1);
});
