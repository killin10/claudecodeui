import { memo, useEffect, useMemo, useRef } from 'react';
import { useBlocker, useNavigate, useParams } from 'react-router-dom';

import { EditorLeaveContext } from '@/modules/project-workspace/context/EditorLeaveContext';
import { useRozSession } from '@/modules/roz';
import { PaletteOpsProvider } from '@/modules/command-palette';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';

const MemoizedProjectWorkspaceRouteContent = memo(ProjectWorkspaceRouteContent);

/** This module's only public export: rendered by App for project drafts, sessions, schedules and Roz, sharing one persistent workspace shell. */
export default function ProjectWorkspaceRoute() {
  const guard = useRef<(() => boolean) | null>(null);
  const editor = useMemo(() => ({
    register(confirm: () => boolean) {
      guard.current = confirm;
      return () => { guard.current = null; };
    },
    confirm: () => guard.current?.() !== false,
  }), []);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname && !editor.confirm());
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);

  return (
    <SessionProtectionProvider>
      <PaletteOpsProvider>
        <EditorLeaveContext.Provider value={editor}>
          <MemoizedProjectWorkspaceRouteContent />
        </EditorLeaveContext.Provider>
      </PaletteOpsProvider>
    </SessionProtectionProvider>
  );
}

function ProjectWorkspaceRouteContent() {
  const navigate = useNavigate();
  const { isProjectDraft, isSchedules, isRoz, isRozConversation } = useWorkspaceRouteMode();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const { ws, sendMessage, subscribe } = useWebSocket();
  const roz = useRozSession(isRozConversation, subscribe);
  const { isSessionProcessing } = useSessionProtectionActions();

  useVisualViewportKeyboardOffset();

  return (
    <ProjectsStateProvider
      autoSelectSingleProject={isProjectDraft}
      sessionId={isRoz ? roz.id || undefined : sessionId}
      rozSelection={isRoz ? roz.selection : undefined}
      isSessionViewVisible={isRozConversation || (!isSchedules && !isRoz)}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
    >
      <ProjectWorkspaceShell
        roz={isRoz ? roz : undefined}
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
      />
    </ProjectsStateProvider>
  );
}
