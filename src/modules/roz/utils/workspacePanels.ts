import type { WorkspaceFilePanel } from '@/shared/types';
import { createSessionLru, parseWorkspaceFile } from '@/shared/utils';
import type { RozSessionRole } from '@shared/roz';

type TaskPanel = { kind: 'task'; taskId: string; role: RozSessionRole; pinnedSessionId?: string };

// Keep the original v1 records and a single recency order. Replacing a panel is
// one write, even when sessionStorage is unavailable or over quota.
export const workspacePanels = createSessionLru<WorkspaceFilePanel | TaskPanel>('workspace:panels:v1', panel => {
  if (panel.kind === 'file') return parseWorkspaceFile(panel);
  if (panel.kind !== 'task') return undefined;
  const { taskId, role, pinnedSessionId } = panel;
  if (typeof taskId !== 'string' || !taskId || (role !== 'executor' && role !== 'reviewer')) return undefined;
  return typeof pinnedSessionId === 'string' && pinnedSessionId
    ? { kind: 'task', taskId, role, pinnedSessionId }
    : { kind: 'task', taskId, role };
});

/** project-workspace hands the editor only the file view of the shared slot. */
export const workspaceFiles = {
  get(key: string) {
    const panel = workspacePanels.get(key);
    return panel?.kind === 'file' ? panel : undefined;
  },
  set(key: string, file: WorkspaceFilePanel) { workspacePanels.set(key, file); },
  delete: workspacePanels.delete,
};
