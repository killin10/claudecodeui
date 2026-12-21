import { memo, useMemo, useState } from 'react';

import { RozPresenceProvider } from '@/modules/roz';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectQuickSettingsRegion from '@/modules/project-workspace/ProjectQuickSettingsRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';
import { PI_ROZ_EXCLUDED_COMMANDS } from '@/shared/constants';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { WorkspaceHostValue } from '@/shared/context/WorkspaceHostContext';
import type { AppTab, ProjectWorkspaceShellProps } from '@/shared/types';

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  roz,
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps & Pick<React.ComponentProps<typeof ProjectMainRegion>, 'roz'>) {
  const { isSchedules, isRoz, isRozConversation } = useWorkspaceRouteMode();
  // The embedded roz workspace tracks its own active tab independently of the last project tab.
  const [rozTab, setRozTab] = useState<AppTab>('chat');

  const workspaceHost = useMemo<WorkspaceHostValue>(() => {
    if (isSchedules) {
      return { mode: 'schedules' };
    }
    if (isRoz) {
      const execution = roz?.execution;
      return {
        mode: 'roz',
        execution,
        displayTitle: execution?.displayTitle,
        activeTab: rozTab,
        setActiveTab: setRozTab,
        excludedSlashCommands: execution?.provider === 'pi' ? PI_ROZ_EXCLUDED_COMMANDS : undefined,
      };
    }
    return { mode: 'project' };
  }, [roz?.execution, rozTab, isRoz, isSchedules]);

  return (
    <RozPresenceProvider bindingId={roz?.id} chatOpen={isRozConversation && rozTab === 'chat' && Boolean(roz?.ready)}>
    <WorkspaceHostContext.Provider value={workspaceHost}>
      <div
        className="fixed inset-0 flex bg-background"
        style={{ bottom: 'var(--keyboard-height, 0px)' }}
      >
        <ProjectEffects navigate={navigate} setRozTab={setRozTab} />
        <ProjectSidebarRegion isMobile={isMobile} />

        <div className="flex min-w-0 flex-1 flex-col">
          <ProjectMainRegion
            roz={roz}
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
    </RozPresenceProvider>
  );
}

export default memo(ProjectWorkspaceShell);
