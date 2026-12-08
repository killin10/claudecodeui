import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ChatExecutionOverride, ProjectSession } from '@/shared/types';

const response = (data: unknown = null) => Promise.resolve({ ok: true, json: async () => ({ success: true, data }) });
vi.mock('@/shared/api', () => ({ api: {
  user: { savePreferences: () => response() },
  providers: {
    models: () => response(), capabilities: () => response(), sessionActiveModel: () => response(),
    opencodeSessionAgent: () => response({ agent: 'build' }),
    setSessionActivePermissionMode: () => response(),
  },
} }));

function renderState(session: ProjectSession | null = null) {
  return renderHook(({ selectedSession }) => useChatProviderState({ selectedSession, selectedProject: null }),
    { initialProps: { selectedSession: session } });
}

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  writeUserPreference('selectedProvider', 'codex');
});
afterEach(() => { resetUserPreferences(); localStorage.clear(); });

test('Codex global default wins over another conversation last mode', async () => {
  localStorage.setItem('permissionMode-last-codex', 'default');
  writeUserPreference('codexPermissions', { permissionMode: 'bypassPermissions' });
  const view = renderState({ id: 'unconfigured', __provider: 'codex' });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('bypassPermissions'));
});

test('an explicit session default wins over the global bypass setting and survives reload', async () => {
  writeUserPreference('codexPermissions', { permissionMode: 'bypassPermissions' });
  const session = { id: 'chosen', __provider: 'codex' as const };
  const view = renderState(session);
  await waitFor(() => expect(view.result.current.permissionMode).toBe('bypassPermissions'));
  act(() => view.result.current.selectPermissionMode('default'));
  view.unmount();
  const reopened = renderState(session);
  await waitFor(() => expect(reopened.result.current.permissionMode).toBe('default'));
});

test('preference hydration updates an inherited default but preserves an explicit draft choice', async () => {
  const view = renderState();
  await waitFor(() => expect(view.result.current.providerModelsLoading).toBe(false));
  act(() => writeUserPreference('codexPermissions', { permissionMode: 'bypassPermissions' }));
  expect(view.result.current.permissionMode).toBe('bypassPermissions');
  act(() => view.result.current.selectPermissionMode('default'));
  act(() => writeUserPreference('codexPermissions', { permissionMode: 'acceptEdits' }));
  expect(view.result.current.permissionMode).toBe('default');
  view.rerender({ selectedSession: { id: 'another', __provider: 'codex' } });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('acceptEdits'));
});

test.each([undefined, { permissionMode: 'invalid' }])('unconfigured or invalid defaults use the system policy', async settings => {
  localStorage.setItem('permissionMode-last-codex', 'bypassPermissions');
  if (settings) writeUserPreference('codexPermissions', settings);
  const view = renderState();
  await waitFor(() => expect(view.result.current.providerModelsLoading).toBe(false));
  expect(view.result.current.permissionMode).toBe('default');
});

test('a draft choice remains selected while provider capabilities hydrate', async () => {
  const view = renderState();
  act(() => view.result.current.selectPermissionMode('plan'));
  await waitFor(() => expect(view.result.current.providerModelsLoading).toBe(false));
  expect(view.result.current.permissionMode).toBe('plan');
});

test('Antigravity uses the account default, keeps explicit draft choices and restores last-mode behavior', async () => {
  writeUserPreference('selectedProvider', 'antigravity');
  localStorage.setItem('permissionMode-last-antigravity', 'auto');
  const view = renderState();
  await waitFor(() => expect(view.result.current.permissionMode).toBe('auto'));
  act(() => writeUserPreference('antigravityDefaultMode', 'plan'));
  expect(view.result.current.permissionMode).toBe('plan');
  act(() => view.result.current.selectPermissionMode('acceptEdits'));
  act(() => writeUserPreference('antigravityDefaultMode', 'default'));
  expect(view.result.current.permissionMode).toBe('acceptEdits');
  view.rerender({ selectedSession: { id: 'different', __provider: 'antigravity' } });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('default'));
  act(() => writeUserPreference('antigravityDefaultMode', ''));
  expect(view.result.current.permissionMode).toBe('acceptEdits');
});

test('OpenCode applies its configured mode to new chats and restores the opened session policy', async () => {
  writeUserPreference('selectedProvider', 'opencode');
  localStorage.setItem('permissionMode-last-opencode', 'acceptEdits');
  const view = renderState();
  await waitFor(() => expect(view.result.current.permissionMode).toBe('acceptEdits'));
  act(() => writeUserPreference('opencodeDefaultMode', 'bypassPermissions'));
  expect(view.result.current.permissionMode).toBe('bypassPermissions');
  expect(view.result.current.permissionModeExplicit).toBe(true);
  view.rerender({ selectedSession: { id: 'existing', __provider: 'opencode' } });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('default'));
  expect(view.result.current.permissionModeExplicit).toBe(false);
  view.rerender({ selectedSession: null });
  act(() => view.result.current.selectPermissionMode('plan'));
  act(() => writeUserPreference('opencodeDefaultMode', 'default'));
  expect(view.result.current.permissionMode).toBe('plan');
});

test('OpenCode permissionModeExplicit is true on the initial render without a 1-render effect lag', () => {
  writeUserPreference('selectedProvider', 'opencode');
  writeUserPreference('opencodeDefaultMode', 'bypassPermissions');
  const observed: Array<{ mode: string; explicit: boolean }> = [];
  renderHook(() => {
    const state = useChatProviderState({ selectedSession: null, selectedProject: null });
    observed.push({ mode: state.permissionMode, explicit: state.permissionModeExplicit });
    return state;
  });
  expect(observed[0]).toEqual({ mode: 'bypassPermissions', explicit: true });
});

test('ChatHostExtensionContext overrides provider consistently for permission modes and cycling', async () => {
  writeUserPreference('selectedProvider', 'claude');
  const updateDefaults = vi.fn();
  const execution: ChatExecutionOverride = {
    provider: 'opencode',
    model: 'anthropic/claude-sonnet-4-5',
    effort: 'high',
    permissionMode: 'default',
    updateDefaults,
  };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(ChatHostExtensionContext.Provider, { value: { execution } }, children);

  const view = renderHook(
    () => useChatProviderState({ selectedSession: null, selectedProject: null }),
    { wrapper },
  );

  expect(view.result.current.provider).toBe('opencode');
  // OpenCode does not have Claude's 'auto' mode.
  expect(view.result.current.availablePermissionModes).toEqual(['default', 'acceptEdits', 'bypassPermissions', 'plan']);
  expect(view.result.current.providerModels.opencode).toBe('anthropic/claude-sonnet-4-5');

  act(() => view.result.current.cyclePermissionMode());
  expect(updateDefaults).toHaveBeenCalledWith({ permissionMode: 'acceptEdits' });
});

test('returning to an OpenCode session after leaving does not resurrect a prior visit explicit plan pick over native build', async () => {
  writeUserPreference('selectedProvider', 'opencode');
  const sessionOne: ProjectSession = { id: 'opencode-s1', __provider: 'opencode' };
  const sessionTwo: ProjectSession = { id: 'opencode-s2', __provider: 'opencode' };

  const view = renderState(sessionOne);
  await waitFor(() => expect(view.result.current.permissionMode).toBe('default'));

  act(() => view.result.current.selectPermissionMode('plan'));
  expect(view.result.current.permissionMode).toBe('plan');
  expect(view.result.current.permissionModeExplicit).toBe(true);

  view.rerender({ selectedSession: sessionTwo });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('default'));
  expect(view.result.current.permissionModeExplicit).toBe(false);

  // Re-entering S1 must resolve from S1's native build agent ('default'), not the previous visit's 'plan'.
  view.rerender({ selectedSession: sessionOne });
  await waitFor(() => expect(view.result.current.permissionMode).toBe('default'));
  expect(view.result.current.permissionModeExplicit).toBe(false);
});

test('picking a permission mode while a seeded Antigravity session is not yet selected is not shadowed by the account default', async () => {
  writeUserPreference('selectedProvider', 'antigravity');
  writeUserPreference('antigravityDefaultMode', 'plan');

  const view = renderHook(
    ({ selectedSession, currentSessionId }: { selectedSession: ProjectSession | null; currentSessionId: string | null }) =>
      useChatProviderState({ selectedSession, selectedProject: null, currentSessionId }),
    { initialProps: { selectedSession: null, currentSessionId: 'seeded-ag-1' } },
  );

  await waitFor(() => expect(view.result.current.permissionMode).toBe('plan'));

  act(() => {
    view.result.current.seedSessionSelection({
      provider: 'antigravity',
      sessionId: 'seeded-ag-1',
      selection: { permissionMode: 'plan' },
      projectPath: null,
      newSessionTrigger: undefined,
    });
  });

  act(() => view.result.current.selectPermissionMode('acceptEdits'));
  expect(view.result.current.permissionMode).toBe('acceptEdits');
});
