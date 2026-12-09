import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { Project } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

const runtimeState = vi.hoisted(() => ({
  isConnected: false,
  isInitialized: true,
  isConnecting: false,
}));

vi.mock('@/modules/shell/hooks/useShellRuntime', () => ({
  useShellRuntime: () => ({
    terminalContainerRef: { current: null },
    terminalRef: { current: null },
    wsRef: { current: null },
    isConnected: runtimeState.isConnected,
    isInitialized: runtimeState.isInitialized,
    isConnecting: runtimeState.isConnecting,
    isClaudeThemeOutdated: false,
    connectToShell: vi.fn(),
    disconnectFromShell: vi.fn(),
  }),
}));

vi.mock('@/modules/shell/TerminalShortcutsPanel', () => ({
  default: () => null,
}));

const { default: Shell } = await import('@/modules/shell/Shell');

const PROJECT: Project = {
  projectId: 'proj-1',
  displayName: 'demo-repo',
  fullPath: '/work/demo-repo',
  path: '/work/demo-repo',
};

describe('Shell overlay provider display name', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUserPreferences();
    runtimeState.isConnected = false;
    runtimeState.isInitialized = true;
    runtimeState.isConnecting = false;
  });

  afterEach(() => {
    resetUserPreferences();
    localStorage.clear();
  });

  it('shows Pi in the connect overlay description when Pi is the selected provider', () => {
    writeUserPreference('selectedProvider', 'pi');

    render(<Shell selectedProject={PROJECT} />);

    expect(screen.getByText('Start a new Pi session')).toBeTruthy();
  });

  it('shows Pi in the connecting overlay description while starting the CLI', () => {
    writeUserPreference('selectedProvider', 'pi');
    runtimeState.isConnecting = true;

    render(<Shell selectedProject={PROJECT} />);

    expect(screen.getByText('Starting Pi CLI in demo-repo')).toBeTruthy();
  });

  it('shows Codex in the connect overlay description when Codex is selected', () => {
    writeUserPreference('selectedProvider', 'codex');

    render(<Shell selectedProject={PROJECT} />);

    expect(screen.getByText('Start a new Codex session')).toBeTruthy();
  });
});
