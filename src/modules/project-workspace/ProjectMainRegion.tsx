import { memo, useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { usePaletteOps } from '@/modules/command-palette';
import { SchedulesPage } from '@/modules/schedules';
import { AssistantPage, type useAssistantSession } from '@/modules/personal-agent';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import type {
  AppTab,
  SessionEstablishedContext,
  SessionNavigationOptions,
  ProjectWorkspaceShellProps,
} from '@/shared/types';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to WorkspaceMain. */
function ProjectMainRegion({
  assistant,
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps & { assistant?: ReturnType<typeof useAssistantSession> }) {
  const location = useLocation();
  const { isSchedules, isAssistantConversation } = useWorkspaceRouteMode();
  // The embedded workspace opens on chat independently of the last project tab.
  const [assistantTab, setAssistantTab] = useState<AppTab>('chat');
  const {
    selectedProject,
    selectedSession,
    activeTab,
    setActiveTab,
    setSidebarOpen,
    isLoadingProjects,
    openSettings,
    externalMessageUpdate,
    newSessionTrigger,
    registerOptimisticSession,
    handleProjectSelect,
    refreshProjectsSilently,
    renameSession,
    routeSessionId,
  } = useProjectMainState();

  const handleOpenSidebar = useCallback(() => {
    setSidebarOpen(true);
  }, [setSidebarOpen]);

  const handleNavigateToSession = useCallback(
    (targetSessionId: string, options?: SessionNavigationOptions) => {
      if (assistant?.id === targetSessionId) return;
      navigate(`/session/${targetSessionId}`, { replace: Boolean(options?.replace) });
    },
    [assistant?.id, navigate],
  );

  const handleSessionEstablished = useCallback(
    (targetSessionId: string, context: SessionEstablishedContext) => {
      registerOptimisticSession({ sessionId: targetSessionId, ...context });
    },
    [registerOptimisticSession],
  );

  const handleProjectsRefresh = useCallback(() => {
    void refreshProjectsSilently();
  }, [refreshProjectsSilently]);

  const { openFileInEditor } = usePaletteOps();
  const outputPath = location.state?.assistantOutputPath;
  useEffect(() => {
    if (!isAssistantConversation || !assistant?.ready || selectedSession?.id !== assistant.id || typeof outputPath !== 'string') return;
    openFileInEditor(outputPath);
    navigate('/assistant', { replace: true, state: null });
  }, [assistant?.ready, assistant?.id, isAssistantConversation, selectedSession?.id, navigate, outputPath, openFileInEditor]);

  if (isSchedules) {
    return (
      <SchedulesPage
        key={location.search}
        mobileMenu={isMobile ? <MobileMenuButton onMenuClick={handleOpenSidebar} /> : undefined}
      />
    );
  }

  const workspace = (
    <WorkspaceMain
      selectedProject={selectedProject}
      selectedSession={selectedSession}
      routeSessionId={routeSessionId}
      isVisible={!assistant || (isAssistantConversation && assistant.ready)}
      activeTab={assistant ? assistantTab : activeTab}
      setActiveTab={assistant ? setAssistantTab : setActiveTab}
      ws={ws}
      sendMessage={sendMessage}
      isMobile={isMobile}
      onMenuClick={assistant ? undefined : handleOpenSidebar}
      isLoading={!assistant && isLoadingProjects}
      onNavigateToSession={handleNavigateToSession}
      onSessionEstablished={handleSessionEstablished}
      onShowSettings={openSettings}
      externalMessageUpdate={externalMessageUpdate}
      newSessionTrigger={newSessionTrigger}
      onProjectSelect={handleProjectSelect}
      onProjectsRefresh={handleProjectsRefresh}
      onRenameSession={renameSession}
    />
  );
  if (!assistant) return workspace;
  const hasSession = Boolean(
    assistant.id &&
      selectedSession?.id === assistant.id &&
      selectedProject &&
      selectedProject.projectId === selectedSession.__projectId,
  );
  return (
    <AssistantPage
      mobileMenu={isMobile && <MobileMenuButton onMenuClick={handleOpenSidebar} />}
      sessionState={{
        hasSession,
        ready: assistant.ready,
        error: assistant.error,
        execution: assistant.execution,
        retry: assistant.retry,
      }}
    >
      {workspace}
    </AssistantPage>
  );
}

export default memo(ProjectMainRegion);
