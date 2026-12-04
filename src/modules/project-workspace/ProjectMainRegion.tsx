import { useTranslation } from 'react-i18next';
import { Bot, CircleAlert } from 'lucide-react';
import { memo, useCallback, useEffect, useState } from 'react';
import { useLocation, useMatch } from 'react-router-dom';
import { AssistantExecutionContext } from '@/shared/context/AssistantExecutionContext';

import { usePaletteOps } from '@/modules/command-palette';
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

  const { openFileInEditor } = usePaletteOps();
  const outputPath = location.state?.assistantOutputPath;
  useEffect(() => {
    if (!conversation || !assistant?.ready || selectedSession?.id !== assistant.id || typeof outputPath !== 'string') return;
    openFileInEditor(outputPath);
    navigate('/assistant', { replace: true, state: null });
  }, [assistant?.ready, assistant?.id, conversation, selectedSession?.id, navigate, outputPath, openFileInEditor]);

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
  const ready = hasSession && assistant.ready;
  return (
    <AssistantPage mobileMenu={isMobile && <MobileMenuButton onMenuClick={handleOpenSidebar} />}>
      {hasSession && (
        <AssistantExecutionContext.Provider value={assistant.execution}>
          <div className={ready ? 'h-full' : 'hidden'}>{workspace}</div>
        </AssistantExecutionContext.Provider>
      )}
      {!ready && (
        <div className="flex h-full flex-col items-center justify-center gap-4 px-6 pb-[8vh] text-center">
          {assistant.error ? (
            <div role="alert" className="flex max-w-sm flex-col items-center gap-3">
              <CircleAlert aria-hidden="true" className="h-6 w-6 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{assistant.error}</p>
              <button
                onClick={assistant.retry}
                className="rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('common:buttons.retry')}
              </button>
            </div>
          ) : (
            <div role="status" className="flex flex-col items-center gap-4 motion-safe:animate-[settings-fade-in_180ms_ease-out_150ms_both]">
              <span aria-hidden="true" className="relative grid h-14 w-14 place-items-center rounded-full bg-primary/5 text-primary">
                <span className="absolute inset-0 rounded-full border-2 border-primary/10 border-t-primary/70 motion-safe:animate-[spin_1.6s_linear_infinite]" />
                <Bot className="h-6 w-6" strokeWidth={1.6} />
              </span>
              <span className="text-sm font-medium text-muted-foreground">{t('openConversation')}</span>
            </div>
          )}
        </div>
      )}
    </AssistantPage>
  );
}

export default memo(ProjectMainRegion);
