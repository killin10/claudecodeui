import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { OpenCodePermissionsContent } from '@/modules/settings';
import { useOpenCodePermissions } from '@/modules/settings/hooks/useOpenCodePermissions';
import DefaultPermissionModeContent from '@/modules/settings/tabs/agents-settings/sections/content/DefaultPermissionModeContent';
import AgentCategoryContentSection from '@/modules/settings/tabs/agents-settings/sections/AgentCategoryContentSection';
import type { OpenCodePermissionSettings } from '@/shared/types';
import { readUserPreference, resetUserPreferences } from '@/shared/userSettings';
import type * as SharedApi from '@/shared/api';
import '@/modules/i18n';

const mocks = vi.hoisted(() => ({ preference: vi.fn(), load: vi.fn(), save: vi.fn(), change: vi.fn() }));
vi.mock('@/shared/api', async (original) => {
  const actual = await original<typeof SharedApi>();
  return { ...actual, api: { ...actual.api, user: { ...actual.api.user, savePreferences: mocks.preference }, providers: { ...actual.api.providers,
    opencodeSettingsPermissions: mocks.load, saveOpenCodeSettingsPermissions: mocks.save, changeOpenCodeSavedPermission: mocks.change,
  } } };
});

const settings: OpenCodePermissionSettings = {
  directory: '/home/test',
  editable: { path: '/home/test/.config/opencode/opencode.jsonc', revision: 'rev-1', rules: [{ action: 'shell', resource: 'git *', effect: 'ask' }] },
  sources: [{ path: '/project/opencode.json', rules: [{ action: 'edit', resource: '*', effect: 'deny' }], agents: [] }],
  saved: [{ id: 'saved_1', action: 'shell', resource: 'pwd' }],
};
const success = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });

beforeEach(() => {
  mocks.preference.mockReset().mockImplementation(async preferences => Response.json({ success: true, preferences }));
  mocks.load.mockReset().mockImplementation(async () => success(settings));
  mocks.change.mockReset().mockImplementation(async () => success({ id: 'saved_1' }));
  mocks.save.mockReset().mockImplementation(async () => success(settings.editable));
});

test('OpenCode permissions category renders its native settings panel', async () => {
  render(<AgentCategoryContentSection selectedAgent="opencode" selectedCategory="permissions" projects={[]}
    agentContextById={{} as never} claudePermissions={{} as never} cursorPermissions={{} as never}
    onClaudePermissionsChange={() => {}} onCursorPermissionsChange={() => {}} codexPermissionMode="default" onCodexPermissionModeChange={() => {}} />);
  expect(await screen.findByText(settings.editable.path)).toBeTruthy();
  expect(screen.getByText('/project/opencode.json')).toBeTruthy();
  expect(screen.getByText('shell · pwd → allow')).toBeTruthy();
  const modes = screen.getAllByRole('radio') as HTMLInputElement[];
  expect(modes.map(input => input.value)).toEqual(['', 'default', 'acceptEdits', 'bypassPermissions', 'plan']);
  fireEvent.click(modes[4]);
  expect(modes[4].checked).toBe(true);
  expect(readUserPreference('opencodeDefaultMode', '')).toBe('plan');
  await waitFor(() => expect(modes[4].matches(':disabled')).toBe(false));
  expect(mocks.preference).toHaveBeenCalledWith({ opencodeDefaultMode: 'plan' });
  expect(mocks.save).not.toHaveBeenCalled();
  resetUserPreferences();
});

test('Antigravity cards persist its own mode and can restore the last-selected behavior', async () => {
  render(<DefaultPermissionModeContent provider="antigravity" />);
  const modes = screen.getAllByRole('radio') as HTMLInputElement[];
  expect(modes.map(input => input.value)).toEqual(['', 'default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan']);
  fireEvent.click(modes[2]);
  expect(readUserPreference('antigravityDefaultMode', '')).toBe('auto');
  await waitFor(() => expect(modes[0].matches(':disabled')).toBe(false));
  fireEvent.click(modes[0]);
  await waitFor(() => expect(modes[0].matches(':disabled')).toBe(false));
  expect(mocks.preference).toHaveBeenLastCalledWith({ antigravityDefaultMode: '' });
  expect(readUserPreference('antigravityDefaultMode', '')).toBe('');
  resetUserPreferences();
});

test('OpenCode rejects a successful HTTP response missing the requested mode', async () => {
  mocks.preference.mockResolvedValueOnce(Response.json({ success: true, preferences: {} }));
  render(<DefaultPermissionModeContent provider="opencode" />);
  const modes = screen.getAllByRole('radio') as HTMLInputElement[];
  fireEvent.click(modes[3]);
  await screen.findByRole('alert');
  expect(modes[0].checked).toBe(true);
  expect(readUserPreference('opencodeDefaultMode', '')).toBe('');
});

test('failed permission save restores the confirmed mode and permits retry', async () => {
  mocks.preference.mockResolvedValueOnce(new Response(null, { status: 500 }));
  render(<DefaultPermissionModeContent provider="antigravity" />);
  const modes = screen.getAllByRole('radio') as HTMLInputElement[];
  fireEvent.click(modes[4]);
  await screen.findByRole('alert');
  expect(modes[0].checked).toBe(true);
  fireEvent.click(modes[4]);
  await waitFor(() => expect(modes[4].matches(':disabled')).toBe(false));
  expect(modes[4].checked).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  resetUserPreferences();
});

test('rule edits save typed native rules and revision; a conflict keeps the draft', async () => {
  render(<OpenCodePermissionsContent projects={[]} />);
  await screen.findByText(settings.editable.path);
  fireEvent.change(screen.getByLabelText('Resource 1'), { target: { value: 'git status *' } });
  fireEvent.change(screen.getByLabelText('Effect 1'), { target: { value: 'allow' } });
  mocks.save.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Config changed; reload' } }), { status: 409 }));
  fireEvent.click(screen.getByRole('button', { name: 'Save user rules' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Config changed; reload');
  expect((screen.getByLabelText('Resource 1') as HTMLInputElement).value).toBe('git status *');
  expect(mocks.save).toHaveBeenCalledWith({ revision: 'rev-1', rules: [{ action: 'shell', resource: 'git status *', effect: 'allow' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Save user rules' }));
  await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
});

test('source directory selection reloads project rules and load errors stay visible', async () => {
  render(<OpenCodePermissionsContent projects={[{ name: 'p1', displayName: 'Project', fullPath: '/project' }]} />);
  await screen.findByText(settings.editable.path);
  mocks.load.mockRejectedValueOnce(new Error('OpenCode unavailable'));
  fireEvent.change(screen.getByLabelText('Inspect rules for'), { target: { value: '/project' } });
  expect((await screen.findByRole('alert')).textContent).toContain('OpenCode unavailable');
  expect(mocks.load).toHaveBeenLastCalledWith('/project');
  expect(screen.queryByRole('button', { name: 'Save user rules' })).toBeNull();
});


test('saved approval edits and revocation preserve user-rule drafts, and failed changes keep the approval', async () => {
  render(<OpenCodePermissionsContent projects={[]} />);
  await screen.findByText(settings.editable.path);
  fireEvent.change(screen.getByLabelText('Resource 1'), { target: { value: 'unsaved draft' } });
  fireEvent.change(screen.getByLabelText('Resource saved_1'), { target: { value: 'git status' } });
  fireEvent.click(screen.getByRole('button', { name: 'Update approval' }));
  await screen.findByText('shell · git status → allow');
  expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining({ operation: 'update', id: 'saved_1', expected: { action: 'shell', resource: 'pwd' }, rule: { action: 'shell', resource: 'git status' } }));
  mocks.change.mockRejectedValueOnce(new Error('Native host unavailable'));
  fireEvent.click(screen.getByRole('button', { name: 'Revoke approval' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Native host unavailable');
  expect(screen.getByText('shell · git status → allow')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke approval' }));
  await waitFor(() => expect(screen.queryByText('shell · git status → allow')).toBeNull());
  expect((screen.getByLabelText('Resource 1') as HTMLInputElement).value).toBe('unsaved draft');
});

test('post-save reload failure invalidates the stale revision and blocks resubmitting it until reload succeeds', async () => {
  const updatedSettings: OpenCodePermissionSettings = {
    ...settings,
    editable: { ...settings.editable, revision: 'rev-2', rules: [{ action: 'shell', resource: 'git status *', effect: 'allow' }] },
  };
  mocks.load
    .mockResolvedValueOnce(success(settings))
    .mockRejectedValueOnce(new Error('Reload timed out'))
    .mockResolvedValueOnce(success(updatedSettings));

  render(<OpenCodePermissionsContent projects={[]} />);
  await screen.findByText(settings.editable.path);
  fireEvent.change(screen.getByLabelText('Resource 1'), { target: { value: 'git status *' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save user rules' }));

  expect((await screen.findByRole('alert')).textContent).toContain('Reload timed out');
  // Stale snapshot (rev-1) is cleared so the user cannot submit an outdated revision.
  expect(screen.queryByRole('button', { name: 'Save user rules' })).toBeNull();
  const reloadButton = screen.getByRole('button', { name: 'Reload' }) as HTMLButtonElement;
  expect(reloadButton.disabled).toBe(false);

  // Explicit reload recovers with the new rev-2 snapshot.
  fireEvent.click(reloadButton);
  await screen.findByText(updatedSettings.editable.path);
  expect((screen.getByLabelText('Resource 1') as HTMLInputElement).value).toBe('git status *');
  fireEvent.click(screen.getByRole('button', { name: 'Save user rules' }));
  await waitFor(() => expect(mocks.save).toHaveBeenLastCalledWith({
    revision: 'rev-2',
    rules: [{ action: 'shell', resource: 'git status *', effect: 'allow' }],
  }));
});

test('switching workspaces immediately clears unsaved rules so another project never flashes stale drafts', async () => {
  let resolveProjectB!: (response: Response) => void;
  mocks.load
    .mockResolvedValueOnce(success(settings))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveProjectB = resolve; }));

  const { result, rerender } = renderHook(
    ({ workspacePath }) => useOpenCodePermissions(workspacePath),
    { initialProps: { workspacePath: '/project-a' } },
  );

  await waitFor(() => expect(result.current.status).toBe('ready'));
  act(() => {
    result.current.setRules([{ action: 'shell', resource: 'unsaved-project-a', effect: 'deny' }]);
  });
  expect(result.current.rules).toEqual([{ action: 'shell', resource: 'unsaved-project-a', effect: 'deny' }]);

  rerender({ workspacePath: '/project-b' });
  expect(result.current.status).toBe('loading');
  expect(result.current.settings).toBeNull();
  expect(result.current.rules).toEqual([]);

  const projectBSettings: OpenCodePermissionSettings = {
    ...settings,
    directory: '/project-b',
    editable: { ...settings.editable, revision: 'rev-b', rules: [{ action: 'edit', resource: 'src/*', effect: 'allow' }] },
  };
  await act(async () => {
    resolveProjectB(success(projectBSettings));
  });
  await waitFor(() => expect(result.current.status).toBe('ready'));
  expect(result.current.rules).toEqual([{ action: 'edit', resource: 'src/*', effect: 'allow' }]);
});
