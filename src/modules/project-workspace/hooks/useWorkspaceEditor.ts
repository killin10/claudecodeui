import { useContext, useLayoutEffect } from 'react';

import { useEditorSidebar } from '@/modules/code-editor';
import { EditorLeaveContext } from '@/modules/project-workspace/context/EditorLeaveContext';
import { workspaceFiles } from '@/modules/roz';
import type { useRozWorkspace } from '@/modules/roz';
import type { Project, ProjectSession } from '@/shared/types';

type Options = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  routeSessionId?: string | null;
  isMobile: boolean;
  isVisible: boolean;
  roz: ReturnType<typeof useRozWorkspace>;
};

/** Wait for route and project selection to agree before reading or writing a session's panel. */
export function useWorkspaceEditor({ selectedProject, selectedSession, routeSessionId, isMobile, isVisible, roz }: Options) {
  const guard = useContext(EditorLeaveContext);
  const session = selectedSession?.id;
  // The sidebar can deliver the destination session one render before its
  // project. Never validate (or evict) its saved file against the old root.
  const owner = selectedSession?.__projectId;
  const resolved = (!routeSessionId || routeSessionId === session)
    && (!owner || owner === selectedProject?.projectId);
  const panelKey = isVisible && selectedProject && resolved
    ? roz?.panelKey ?? (session ? 'session:' + session : 'project:' + selectedProject.projectId)
    : null;
  const editor = useEditorSidebar({
    selectedProject, panelKey, workspacePanels: workspaceFiles, isMobile,
    concealed: Boolean(roz?.selected), explicitOpen: roz?.explicitOpen,
  });
  const { confirmLeave } = editor;
  useLayoutEffect(() => guard?.register(confirmLeave), [confirmLeave, guard]);
  return editor;
}
