import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { resetProviderModelCatalogCacheForTests } from '@/shared/hooks/useProviderModelCatalog';
import type { LLMProvider, Project, ProviderCapabilitiesMap, ProviderModelsDefinition } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

let mockCapabilities: ProviderCapabilitiesMap | null = null;
const mockModels = vi.fn<(provider: LLMProvider, workspacePath?: string) => Promise<Response>>();
const mockDeleteModel = vi.fn<(provider: LLMProvider, recordId: number, workspacePath?: string) => Promise<Response>>();

vi.mock('@/shared/hooks/useProviderCapabilities', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useProviderCapabilities: () => mockCapabilities,
  };
});

vi.mock('@/shared/api', () => {
  const never = () => new Promise<Response>(() => {});
  return {
    api: {
      user: { savePreferences: never },
      providers: {
        models: (provider: LLMProvider, workspacePath?: string) => mockModels(provider, workspacePath),
        deleteModel: (provider: LLMProvider, recordId: number, workspacePath?: string) =>
          mockDeleteModel(provider, recordId, workspacePath),
        capabilities: never,
        projectSelection: never,
        sessionActiveModel: never,
        opencodeSessionAgent: never,
        setSessionActivePermissionMode: never,
      },
    },
  };
});

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const makeCapabilities = (
  provider: LLMProvider,
  catalogPolicy: NonNullable<ProviderCapabilitiesMap[LLMProvider]>['catalogPolicy'],
) => ({
  provider,
  permissionModes: ['default'],
  defaultPermissionMode: 'default',
  supportsImages: true,
  supportsFiles: true,
  supportsAbort: true,
  supportsPermissionRequests: true,
  supportsTokenUsage: true,
  supportsEffort: true,
  catalogPolicy,
});

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  resetProviderModelCatalogCacheForTests();
  mockCapabilities = null;
  mockModels.mockReset();
  mockDeleteModel.mockReset();
});

afterEach(() => {
  resetUserPreferences();
  localStorage.clear();
});

describe('useChatProviderState declarative catalogPolicy', () => {
  it('uses catalogPolicy.usesNativeOptions to defer effort reconciliation until catalog loads', () => {
    const never = () => new Promise<Response>(() => {});
    mockModels.mockImplementation(never);

    writeUserPreference('selectedProvider', 'claude');
    localStorage.setItem('claude-model', 'claude-sonnet');
    localStorage.setItem('claude-effort', 'custom-tier');
    localStorage.setItem('opencode-model', 'opencode-model');
    localStorage.setItem('opencode-effort', 'custom-tier');

    mockCapabilities = {
      claude: makeCapabilities('claude', { usesNativeOptions: true }),
      opencode: makeCapabilities('opencode', { usesNativeOptions: false }),
    };

    const { result } = renderHook(() =>
      useChatProviderState({ selectedSession: null, selectedProject: null }),
    );

    // Claude declares usesNativeOptions: true, so its unvalidated effort stays intact before catalog loads.
    expect(result.current.currentProviderEffort).toBe('custom-tier');
    expect(localStorage.getItem('claude-effort')).toBe('custom-tier');
    // OpenCode declares usesNativeOptions: false, so unknown effort is immediately reconciled to default.
    expect(localStorage.getItem('opencode-effort')).toBe('default');
  });

  it('uses catalogPolicy.nativeAliasOnly when deleting custom models', async () => {
    const claudeCatalog: ProviderModelsDefinition = {
      DEFAULT: 'default',
      OPTIONS: [
        { value: 'default', label: 'Default' },
        { value: 'custom-claude', label: 'My Claude', isCustom: true, recordId: 11 },
      ],
    };
    const piCatalog: ProviderModelsDefinition = {
      DEFAULT: 'pi-default',
      OPTIONS: [
        { value: 'pi-default', label: 'Pi CLI default', isCliDefault: true },
        { value: 'custom-pi', label: 'My Pi', isCustom: true, recordId: 22 },
      ],
    };

    mockModels.mockImplementation(async (provider) => {
      if (provider === 'claude') return jsonResponse({ success: true, data: { models: claudeCatalog } });
      if (provider === 'pi') return jsonResponse({ success: true, data: { models: piCatalog } });
      return jsonResponse({ success: true, data: { models: { DEFAULT: 'default', OPTIONS: [{ value: 'default', label: 'Default' }] } } });
    });

    mockDeleteModel.mockImplementation(async (provider) => {
      if (provider === 'claude') {
        return jsonResponse({
          success: true,
          data: {
            model: { value: 'custom-claude', label: 'My Claude' },
            models: { DEFAULT: 'default', OPTIONS: [{ value: 'default', label: 'Default' }, { value: 'custom-claude', label: 'custom-claude' }] },
          },
        });
      }
      return jsonResponse({
        success: true,
        data: {
          model: { value: 'custom-pi', label: 'My Pi' },
          models: { DEFAULT: 'pi-default', OPTIONS: [{ value: 'pi-default', label: 'Pi CLI default', isCliDefault: true }] },
        },
      });
    });

    localStorage.setItem('claude-model', 'custom-claude');
    localStorage.setItem('pi-model', 'custom-pi');
    mockCapabilities = {
      claude: makeCapabilities('claude', { nativeAliasOnly: true }),
      pi: makeCapabilities('pi', { nativeAliasOnly: false }),
    };

    const { result } = renderHook(() =>
      useChatProviderState({ selectedSession: null, selectedProject: null }),
    );
    await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));

    await act(async () => {
      await result.current.providerModelActions.remove('claude', {
        value: 'custom-claude',
        label: 'My Claude',
        isCustom: true,
        recordId: 11,
      });
    });
    // Because claude declares nativeAliasOnly: true, deleting the alias preserves the underlying model ID.
    expect(result.current.providerModels.claude).toBe('custom-claude');

    await act(async () => {
      await result.current.providerModelActions.remove('pi', {
        value: 'custom-pi',
        label: 'My Pi',
        isCustom: true,
        recordId: 22,
      });
    });
    // Because pi declares nativeAliasOnly: false, deleting the custom model resets to catalog DEFAULT.
    expect(result.current.providerModels.pi).toBe('pi-default');
  });

  it('uses catalogPolicy.projectScopedCatalog to invalidate catalogs on workspace change', async () => {
    let blockProjectB = false;
    mockModels.mockImplementation(async (provider, workspacePath) => {
      if (blockProjectB && workspacePath === '/project-b') {
        return new Promise<Response>(() => {});
      }
      return jsonResponse({
        success: true,
        data: {
          models: {
            DEFAULT: `${provider}-default`,
            OPTIONS: [{ value: `${provider}-default`, label: `${provider} @ ${workspacePath}` }],
          },
        },
      });
    });

    mockCapabilities = {
      claude: makeCapabilities('claude', { projectScopedCatalog: true }),
      opencode: makeCapabilities('opencode', { projectScopedCatalog: false }),
    };

    const projectA: Project = { projectId: 'a', displayName: 'A', fullPath: '/project-a' };
    const projectB: Project = { projectId: 'b', displayName: 'B', fullPath: '/project-b' };

    const { result, rerender } = renderHook(
      ({ selectedProject }: { selectedProject: Project | null }) =>
        useChatProviderState({ selectedSession: null, selectedProject }),
      { initialProps: { selectedProject: projectA } },
    );

    await waitFor(() => expect(result.current.providerModelsLoading).toBe(false));
    expect(result.current.providerModelCatalog.claude?.DEFAULT).toBe('claude-default');
    expect(result.current.providerModelCatalog.opencode?.DEFAULT).toBe('opencode-default');

    blockProjectB = true;
    rerender({ selectedProject: projectB });

    await waitFor(() => expect(result.current.providerModelCatalog.claude).toBeUndefined());
    // OpenCode declared projectScopedCatalog: false, so its previous catalog remains populated during reload.
    expect(result.current.providerModelCatalog.opencode?.DEFAULT).toBe('opencode-default');
  });
});
