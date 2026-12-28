import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useWorkspaceRouteMode } from '@/modules/project-workspace/hooks/useWorkspaceRouteMode';
import { isNotificationPath } from '@shared/notificationPath';
import type { LLMProvider, ProjectWorkspaceShellProps } from '@/shared/types';

/** Headless controller rendered by ProjectWorkspaceShell to register palette operations and handle service-worker navigation messages. */
export default function ProjectEffects({
  navigate,
  setRozTab,
}: Pick<ProjectWorkspaceShellProps, 'navigate'> & { setRozTab: (tab: 'chat') => void }) {
  const {
    openSettings,
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
    setShowSettings,
  } = useProjectEffectsState();

  const location = useLocation();
  const { isRoz } = useWorkspaceRouteMode();
  useEffect(() => {
    if (!isRoz) return;
    setSidebarOpen(false);
    if (location.state?.rozChat) setRozTab('chat');
  }, [isRoz, location.key, location.state, setRozTab, setSidebarOpen]);

  usePaletteOpsRegister({
    openSettings,
    refreshProjects: refreshProjectsSilently,
  });

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }

    const worker = navigator.serviceWorker;
    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.type !== 'notification:navigate') {
        return;
      }

      const fallback = typeof message.sessionId === 'string' && message.sessionId
        ? `/session/${encodeURIComponent(message.sessionId)}` : '/roz';
      const target = isNotificationPath(message.urlPath) ? message.urlPath : fallback;
      if (/^\/roz(?:[/?#]|$)/.test(target)) {
        setRozTab('chat');
      } else {
        if (typeof message.provider === 'string' && message.provider.trim()) {
          writeSelectedProvider(message.provider as LLMProvider);
        }
        setActiveTab('chat');
      }
      setShowSettings(false);
      setSidebarOpen(false);
      void refreshProjectsSilently();
      navigate(target);
    };

    worker.addEventListener('message', handleServiceWorkerMessage);

    return () => {
      worker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [navigate, refreshProjectsSilently, setActiveTab, setRozTab, setShowSettings, setSidebarOpen]);

  return null;
}
