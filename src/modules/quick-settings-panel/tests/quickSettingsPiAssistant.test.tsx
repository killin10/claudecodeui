import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuickSettingsPanelView from '@/modules/quick-settings-panel/QuickSettingsPanelView';
import { PI_ASSISTANT_EXCLUDED_COMMANDS } from '@/shared/constants';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { ChatExecutionOverride, LLMProvider, Project } from '@/shared/types';

const useProjectSlashCommandsMock = vi.fn();
const selectedProviderState = vi.hoisted(() => ({ current: 'pi' as LLMProvider }));

vi.mock('@/shared/hooks/useProjectSlashCommands', () => ({
  useProjectSlashCommands: (...args: unknown[]) => useProjectSlashCommandsMock(...args),
}));

vi.mock('@/shared/hooks/useSelectedProvider', () => ({
  useSelectedProvider: () => selectedProviderState.current,
}));

vi.mock('@/shared/hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: false }),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: vi.fn() }),
}));

vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({
    showRawParameters: false,
    showThinking: true,
    sendByCtrlEnter: false,
    voiceEnabled: false,
  }),
  useSetUiPreference: () => vi.fn(),
}));

vi.mock('@/modules/quick-settings-panel/hooks/useQuickSettingsPanelState', () => ({
  useQuickSettingsPanelState: () => ({
    isOpen: true,
    isPinned: false,
    activeTab: 'commands',
    close: vi.fn(),
    toggle: vi.fn(),
    selectTab: vi.fn(),
    togglePin: vi.fn(),
  }),
}));

vi.mock('@/modules/quick-settings-panel/hooks/useQuickSettingsDrag', () => ({
  useQuickSettingsDrag: () => ({
    isDragging: false,
    handleStyle: undefined,
    startDrag: vi.fn(),
    consumeSuppressedClick: () => false,
  }),
}));

vi.mock('@/modules/quick-settings-panel/QuickSettingsCommandsTab', () => ({
  default: () => null,
}));
vi.mock('@/modules/quick-settings-panel/QuickSettingsContent', () => ({
  default: () => null,
}));
vi.mock('@/modules/quick-settings-panel/QuickSettingsHandle', () => ({
  default: () => null,
}));
vi.mock('@/modules/quick-settings-panel/QuickSettingsPanelHeader', () => ({
  default: () => null,
}));
vi.mock('@/modules/quick-settings-panel/QuickSettingsTabs', () => ({
  default: () => null,
}));

const sampleProject: Project = {
  projectId: 'assistant-project',
  name: 'assistant',
  path: '/tmp/assistant',
  fullPath: '/tmp/assistant',
  displayName: 'Assistant',
  sessions: [],
};

const piExecution: ChatExecutionOverride = {
  provider: 'pi',
  model: 'pi-default',
  effort: '',
  permissionMode: 'default',
  updateDefaults: () => {},
};

describe('QuickSettingsPanelView WorkspaceHostContext slash command filtering', () => {
  beforeEach(() => {
    selectedProviderState.current = 'pi';
    useProjectSlashCommandsMock.mockReset();
    useProjectSlashCommandsMock.mockReturnValue({
      commands: [],
      isLoading: false,
      error: null,
    });
  });

  it('uses WorkspaceHostContext execution provider and excludedSlashCommands even when global selectedProvider differs', () => {
    selectedProviderState.current = 'claude';

    render(
      <WorkspaceHostContext.Provider
        value={{
          mode: 'assistant',
          execution: piExecution,
          excludedSlashCommands: PI_ASSISTANT_EXCLUDED_COMMANDS,
        }}
      >
        <QuickSettingsPanelView selectedProject={sampleProject} />
      </WorkspaceHostContext.Provider>,
    );

    expect(useProjectSlashCommandsMock).toHaveBeenCalledWith(
      sampleProject,
      'pi',
      expect.objectContaining({
        enabled: true,
        excludeCommands: ['/compact'],
      }),
    );
  });

  it('excludes /compact for Pi when mounted on the Personal Agent host route', () => {
    render(
      <WorkspaceHostContext.Provider value={{ mode: 'assistant', execution: piExecution }}>
        <QuickSettingsPanelView selectedProject={sampleProject} />
      </WorkspaceHostContext.Provider>,
    );

    expect(useProjectSlashCommandsMock).toHaveBeenCalledWith(
      sampleProject,
      'pi',
      expect.objectContaining({
        enabled: true,
        excludeCommands: ['/compact'],
      }),
    );
  });

  it('keeps /compact for Pi on ordinary project routes', () => {
    render(
      <WorkspaceHostContext.Provider value={{ mode: 'project' }}>
        <QuickSettingsPanelView selectedProject={sampleProject} />
      </WorkspaceHostContext.Provider>,
    );

    expect(useProjectSlashCommandsMock).toHaveBeenCalledWith(
      sampleProject,
      'pi',
      expect.objectContaining({
        enabled: true,
        excludeCommands: undefined,
      }),
    );
  });
});
