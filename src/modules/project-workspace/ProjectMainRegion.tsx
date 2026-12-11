import { memo, useCallback, useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import { getPageTitle } from '@/shared/utils';
import { SchedulesPage } from '@/modules/schedules';
import { AssistantPage } from '@/modules/personal-agent';
import type { useAssistantSession } from '@/modules/personal-agent';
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
  assistant,
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps & { assistant?: ReturnType<typeof useAssistantSession> }) {
  const { isSchedules, isAssistantConversation } = useWorkspaceRouteMode();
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
  const showSessionTitle = isAssistantConversation && selectedSession && selectedSession.id === assistant?.id
    && storedTitle !== assistant.execution?.initialTitle;
  const pageTitle = assistant && !showSessionTitle ? assistant.displayName : storedTitle;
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
      inspectSessionId={assistant ? null : routeSessionId}
      isVisible={!assistant || (isAssistantConversation && assistant.ready)}
      activeTab={currentTab}
      setActiveTab={handleSetActiveTab}
      ws={ws}
      sendMessage={sendMessage}
      isMobile={isMobile}
      onMenuClick={assistant ? undefined : handleOpenSidebar}
      isLoading={!assistant && isLoadingProjects}
      onNavigateToSession={handleNavigateToSession}
      onNewSession={assistant ? undefined : handleNewSession}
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
      activeTab={currentTab}
      onSelectChat={handleSelectChat}
      mobileMenu={isMobile && <MobileMenuButton onMenuClick={handleOpenSidebar} />}
      sessionState={{
        sessionId: assistant.id,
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
