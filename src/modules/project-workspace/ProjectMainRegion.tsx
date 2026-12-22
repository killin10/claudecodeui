import { memo, useCallback, useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import { getPageTitle } from '@/shared/utils';
import { SchedulesPage } from '@/modules/schedules';
import { RozPage } from '@/modules/roz';
import type { useRozSession } from '@/modules/roz';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';
import type {
  AppTab,
  SessionEstablishedContext,
  SessionNavigationOptions,
  ProjectWorkspaceShellProps,
} from '@/shared/types';
import WorkspaceMain from '@/modules/project-workspace/WorkspaceMain';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to WorkspaceMain. */
function ProjectMainRegion({
  roz,
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps & { roz?: ReturnType<typeof useRozSession> }) {
  const { isSchedules, isRozConversation } = useWorkspaceRouteMode();
  const workspaceHost = useWorkspaceHost();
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
    handleNewSession,
    refreshProjectsSilently,
    renameSession,
    routeSessionId,
  } = useProjectMainState();

  // The sidebar list isn't mounted on every route or at every viewport width.
  const storedTitle = getPageTitle(selectedProject, selectedSession);
  const showSessionTitle = isRozConversation && selectedSession && selectedSession.id === roz?.id
    && storedTitle !== roz.execution?.initialTitle;
  const pageTitle = roz && !showSessionTitle ? roz.displayName : storedTitle;
  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  const currentTab = workspaceHost.activeTab ?? activeTab;
  const hostSetActiveTab = workspaceHost.setActiveTab;
  const handleSetActiveTab = useCallback<Dispatch<SetStateAction<AppTab>>>(
    (nextTab) => {
      if (!hostSetActiveTab) {
        setActiveTab(nextTab);
        return;
      }
      const resolved = typeof nextTab === 'function' ? nextTab(currentTab) : nextTab;
      hostSetActiveTab(resolved);
    },
    [currentTab, hostSetActiveTab, setActiveTab],
  );

  const handleSelectChat = useCallback(() => handleSetActiveTab('chat'), [handleSetActiveTab]);

  const handleOpenSidebar = useCallback(() => {
    setSidebarOpen(true);
  }, [setSidebarOpen]);

  const handleNavigateToSession = useCallback(
    (targetSessionId: string, options?: SessionNavigationOptions) => {
      if (roz?.id === targetSessionId) return;
      navigate(`/session/${targetSessionId}`, { replace: Boolean(options?.replace) });
    },
    [roz?.id, navigate],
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

  if (isSchedules) {
    return (
      <SchedulesPage
        mobileMenu={isMobile ? <MobileMenuButton onMenuClick={handleOpenSidebar} /> : undefined}
      />
    );
  }

  const workspace = (
    <WorkspaceMain
      selectedProject={selectedProject}
      selectedSession={selectedSession}
      routeSessionId={routeSessionId}
      inspectSessionId={roz ? null : routeSessionId}
      isVisible={!roz || (isRozConversation && roz.ready)}
      activeTab={currentTab}
      setActiveTab={handleSetActiveTab}
      ws={ws}
      sendMessage={sendMessage}
      isMobile={isMobile}
      onMenuClick={roz ? undefined : handleOpenSidebar}
      isLoading={!roz && isLoadingProjects}
      onNavigateToSession={handleNavigateToSession}
      onNewSession={roz ? undefined : handleNewSession}
      onSessionEstablished={handleSessionEstablished}
      onShowSettings={openSettings}
      externalMessageUpdate={externalMessageUpdate}
      newSessionTrigger={newSessionTrigger}
      onProjectSelect={handleProjectSelect}
      onProjectsRefresh={handleProjectsRefresh}
      onRenameSession={renameSession}
    />
  );
  if (!roz) return workspace;
  const hasSession = Boolean(
    roz.id &&
      selectedSession?.id === roz.id &&
      selectedProject &&
      selectedProject.projectId === selectedSession.__projectId,
  );
  return (
    <RozPage
      isMobile={isMobile}
      activeTab={currentTab}
      onSelectChat={handleSelectChat}
      mobileMenu={isMobile && <MobileMenuButton onMenuClick={handleOpenSidebar} />}
      sessionState={{
        sessionId: roz.id,
        hasSession,
        ready: roz.ready,
        error: roz.error,
        execution: roz.execution,
        retry: roz.retry,
      }}
    >
      {workspace}
    </RozPage>
  );
}

export default memo(ProjectMainRegion);
