import { memo, useMemo, useState } from 'react';

import { AssistantPresenceProvider } from '@/modules/personal-agent';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectQuickSettingsRegion from '@/modules/project-workspace/ProjectQuickSettingsRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';
import { PI_ASSISTANT_EXCLUDED_COMMANDS } from '@/shared/constants';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { WorkspaceHostValue } from '@/shared/context/WorkspaceHostContext';
import type { AppTab, ProjectWorkspaceShellProps } from '@/shared/types';

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  assistant,
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps & Pick<React.ComponentProps<typeof ProjectMainRegion>, 'assistant'>) {
  const { isSchedules, isAssistant, isAssistantConversation } = useWorkspaceRouteMode();
  // The embedded assistant workspace tracks its own active tab independently of the last project tab.
  const [assistantTab, setAssistantTab] = useState<AppTab>('chat');

  const workspaceHost = useMemo<WorkspaceHostValue>(() => {
    if (isSchedules) {
      return { mode: 'schedules' };
    }
    if (isAssistant) {
      const execution = assistant?.execution;
      return {
        mode: 'assistant',
        execution,
        displayTitle: execution?.displayTitle,
        activeTab: assistantTab,
        setActiveTab: setAssistantTab,
        excludedSlashCommands: execution?.provider === 'pi' ? PI_ASSISTANT_EXCLUDED_COMMANDS : undefined,
      };
    }
    return { mode: 'project' };
  }, [assistant?.execution, assistantTab, isAssistant, isSchedules]);

  return (
    <AssistantPresenceProvider bindingId={assistant?.id} chatOpen={isAssistantConversation && assistantTab === 'chat' && Boolean(assistant?.ready)}>
    <WorkspaceHostContext.Provider value={workspaceHost}>
      <div
        className="fixed inset-0 flex bg-background"
        style={{ bottom: 'var(--keyboard-height, 0px)' }}
      >
        <ProjectEffects navigate={navigate} />
        <ProjectSidebarRegion isMobile={isMobile} />

        <div className="flex min-w-0 flex-1 flex-col">
          <ProjectMainRegion
            assistant={assistant}
            isMobile={isMobile}
            ws={ws}
            sendMessage={sendMessage}
            navigate={navigate}
          />
        </div>

        <ProjectCommandPalette />
        {/* Last flex child on purpose: when pinned it docks to the right of the main region. */}
        <ProjectQuickSettingsRegion />
      </div>
    </WorkspaceHostContext.Provider>
    </AssistantPresenceProvider>
  );
}

export default memo(ProjectWorkspaceShell);
