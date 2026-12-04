import { useTranslation } from 'react-i18next';
import { memo, useCallback, useState } from 'react';
import { useLocation, useMatch } from 'react-router-dom';
import { AssistantExecutionContext } from '@/shared/context/AssistantExecutionContext';

import { SchedulesPage } from '@/modules/schedules';
import { AssistantPage, type useAssistantSession } from '@/modules/personal-agent';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import { useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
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
  const { t } = useTranslation('assistant');
  const location = useLocation();
  const isSchedules = Boolean(useMatch('/schedules'));
  const conversation = Boolean(useMatch('/assistant'));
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
      isVisible={!assistant || (conversation && assistant.ready)}
      activeTab={assistant ? assistantTab : activeTab}
      setActiveTab={assistant ? setAssistantTab : setActiveTab}
      ws={ws}
      sendMessage={sendMessage}
      isMobile={isMobile}
      onMenuClick={handleOpenSidebar}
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
  const ready = hasSession && assistant.ready;
  // The native workspace provides its own mobile sidebar button when visible.
  const showMenu = isMobile && !(conversation && ready);
  return (
    <AssistantPage mobileMenu={showMenu && <MobileMenuButton onMenuClick={handleOpenSidebar} />}>
      {hasSession && (
        <AssistantExecutionContext.Provider value={assistant.execution}>
          <div className={ready ? 'h-full' : 'hidden'}>{workspace}</div>
        </AssistantExecutionContext.Provider>
      )}
      {assistant.error ? (
        <div role="alert">
          {assistant.error} <button onClick={assistant.retry}>{t('common:buttons.retry')}</button>
        </div>
      ) : (
        !ready && <p role="status">{t('openConversation')}</p>
      )}
    </AssistantPage>
  );
}

export default memo(ProjectMainRegion);
