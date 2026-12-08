import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { CodexPermissionMode } from '@/shared/types';

vi.mock('@/shared/api', () => {
  const ok = async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  return {
    api: {
      settings: {
        notificationPreferences: () => Promise.resolve({ ok: false }),
        saveNotificationPreferences: () => Promise.resolve({ ok: true, json: async () => ({}) }),
      },
      user: {
        preferences: async () => new Response(JSON.stringify({ preferences: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
        savePreferences: ok,
        drafts: ok,
        saveDraft: ok,
        deleteDraft: ok,
      },
    },
  };
});

vi.mock('@/shared/context/ThemeContext', () => {
  const theme = { isDarkMode: false, toggleDarkMode: () => undefined };
  return { useTheme: () => theme };
});

vi.mock('@/modules/provider-auth', () => {
  const authStatus = {
    providerAuthStatus: {},
    checkProviderAuthStatus: () => Promise.resolve({ authenticated: false }),
    refreshProviderAuthStatuses: () => Promise.resolve(),
  };
  return { useProviderAuthStatus: () => authStatus };
});

const MIRROR_STORAGE_KEY = 'user-preferences';

const seedPreferences = (preferences: Record<string, unknown>) => {
  localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(preferences));
};

const storedCodexPermissionMode = (): unknown => {
  const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
  if (raw === null) return undefined;
  return (JSON.parse(raw) as { codexPermissions?: { permissionMode?: unknown } }).codexPermissions?.permissionMode;
};

const renderSettings = async () => {
  const { useSettingsController } = await import('@/modules/settings/hooks/useSettingsController');
  return renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));
};

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

afterEach(() => {
  vi.resetModules();
});

test.each<CodexPermissionMode>(['auto', 'plan', 'acceptEdits', 'bypassPermissions', 'default'])(
  'Codex permission mode "%s" round-trips through useSettingsController without coercion',
  async (mode) => {
    seedPreferences({ codexPermissions: { permissionMode: mode } });

    const { result } = await renderSettings();
    await waitFor(() => {
      assert.equal(result.current.codexPermissionMode, mode);
    });

    // Triggering an unrelated settings save must preserve the loaded Codex permission mode.
    act(() => {
      result.current.setProjectSortOrder('date');
    });

    await waitFor(() => {
      assert.equal(result.current.saveStatus, 'success');
    });

    assert.equal(result.current.codexPermissionMode, mode);
    assert.equal(storedCodexPermissionMode(), mode);
  },
);

test('unknown stored Codex permission mode falls back to default', async () => {
  seedPreferences({ codexPermissions: { permissionMode: 'not-a-mode' } });

  const { result } = await renderSettings();
  await waitFor(() => {
    assert.equal(result.current.codexPermissionMode, 'default');
  });
});
