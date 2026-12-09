import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

const checkProviderAuthStatus = vi.fn();
const refreshProviderAuthStatuses = vi.fn();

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

vi.mock('@/modules/provider-auth', () => ({
  useProviderAuthStatus: () => ({
    providerAuthStatus: {},
    checkProviderAuthStatus,
    refreshProviderAuthStatuses,
  }),
}));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  checkProviderAuthStatus.mockReset();
  checkProviderAuthStatus.mockResolvedValue({ authenticated: true, method: 'oauth' });
  refreshProviderAuthStatuses.mockReset();
  refreshProviderAuthStatuses.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.resetModules();
});

test('closing the ProviderLoginModal refreshes auth status for the active login provider', async () => {
  const { useSettingsController } = await import('@/modules/settings/hooks/useSettingsController');
  const { result } = renderHook(() => useSettingsController({ isOpen: true, initialTab: 'agents' }));

  act(() => {
    result.current.openLoginForProvider('pi');
  });
  assert.equal(result.current.showLoginModal, true);
  assert.equal(result.current.loginProvider, 'pi');

  act(() => {
    result.current.handleLoginClose();
  });

  assert.equal(result.current.showLoginModal, false);
  assert.deepEqual(checkProviderAuthStatus.mock.calls, [['pi']]);
});
