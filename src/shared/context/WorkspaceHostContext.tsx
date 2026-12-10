import { createContext, useContext } from 'react';

import type { AppTab, ChatExecutionOverride } from '@/shared/types';

export type WorkspaceHostValue = {
  /** Which top-level host surface currently owns the workspace shell. */
  mode: 'project' | 'assistant' | 'schedules';
  /** Host-managed execution defaults (provider, model, effort, permissionMode) when active. */
  execution?: ChatExecutionOverride;
  /** Localized display title substituted when a hosted session still carries its initialTitle. */
  displayTitle?: string;
  /** Host-owned active tab override (for example, the assistant's independent chat/files/git tab). */
  activeTab?: AppTab;
  /** Host-owned active tab setter paired with `activeTab`. */
  setActiveTab?: (tab: AppTab) => void;
  /** Slash commands hidden by the host for its active provider (for example, `/compact` on Pi assistant). */
  excludedSlashCommands?: readonly string[];
};

const DEFAULT_WORKSPACE_HOST: WorkspaceHostValue = {
  mode: 'project',
};

/**
 * Provided by `project-workspace/ProjectWorkspaceShell` so shell regions and
 * embedded feature modules (`chat`, `git-panel`, `quick-settings-panel`,
 * `command-palette`) share host route mode, execution overrides, tab control,
 * and slash-command restrictions without reverse cross-module imports.
 */
export const WorkspaceHostContext = createContext<WorkspaceHostValue>(DEFAULT_WORKSPACE_HOST);

/** Reads the active workspace host configuration; defaults to ordinary `'project'` mode outside the shell. */
export function useWorkspaceHost(): WorkspaceHostValue {
  return useContext(WorkspaceHostContext);
}
