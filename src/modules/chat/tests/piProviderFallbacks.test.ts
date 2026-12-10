import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { PI_PERMISSION_MODES } from '@/shared/constants';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

vi.mock('@/shared/api', () => {
  const never = () => new Promise<Response>(() => {});
  return {
    api: {
      user: { savePreferences: never },
      providers: {
        models: never,
        capabilities: never,
        sessionActiveModel: never,
        opencodeSessionAgent: never,
        setSessionActivePermissionMode: never,
      },
    },
  };
});

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  writeUserPreference('selectedProvider', 'pi');
});

afterEach(() => {
  resetUserPreferences();
  localStorage.clear();
});

test('Pi exposes all five fallback permission modes and all six fallback effort levels before capabilities load', () => {
  const { result } = renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );

  expect(result.current.provider).toBe('pi');
  expect(result.current.availablePermissionModes).toEqual([...PI_PERMISSION_MODES]);
  expect(result.current.currentProviderEffortOptions.map((option) => option.value)).toEqual([
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
});

test('Antigravity CLI default exposes no fallback effort options before the model catalog loads', () => {
  writeUserPreference('selectedProvider', 'antigravity');
  const { result } = renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );

  expect(result.current.provider).toBe('antigravity');
  expect(result.current.currentProviderModel).toBe('acp-default');
  expect(result.current.currentProviderEffortOptions).toEqual([]);
});

test('Antigravity named model keeps fallback effort options before the model catalog loads', () => {
  writeUserPreference('selectedProvider', 'antigravity');
  localStorage.setItem('antigravity-model', 'neon');
  const { result } = renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );

  expect(result.current.provider).toBe('antigravity');
  expect(result.current.currentProviderModel).toBe('neon');
  expect(result.current.currentProviderEffortOptions.map((option) => option.value)).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
});
