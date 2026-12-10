import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuickSettingsPanelView from '@/modules/quick-settings-panel/QuickSettingsPanelView';
import type { Project } from '@/shared/types';

const useProjectSlashCommandsMock = vi.fn();

vi.mock('@/shared/hooks/useProjectSlashCommands', () => ({
  useProjectSlashCommands: (...args: unknown[]) => useProjectSlashCommandsMock(...args),
}));

vi.mock('@/shared/hooks/useSelectedProvider', () => ({
  useSelectedProvider: () => 'pi',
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

describe('QuickSettingsPanelView Pi Personal Agent slash command filtering', () => {
  beforeEach(() => {
    useProjectSlashCommandsMock.mockReset();
    useProjectSlashCommandsMock.mockReturnValue({
      commands: [],
      isLoading: false,
      error: null,
    });
  });

  it('excludes /compact for Pi when mounted on the Personal Agent host route', () => {
    render(<QuickSettingsPanelView selectedProject={sampleProject} isAssistantHost />);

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
    render(<QuickSettingsPanelView selectedProject={sampleProject} isAssistantHost={false} />);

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
