import { useMatch } from 'react-router-dom';

/**
 * Derives the top-level workspace route flags shared by ProjectWorkspaceRoute,
 * ProjectMainRegion, and ProjectEffects so route patterns stay defined in one place.
 */
export function useWorkspaceRouteMode() {
  const isSchedules = Boolean(useMatch('/schedules'));
  const isAssistant = Boolean(useMatch('/assistant/*'));
  const isAssistantConversation = Boolean(useMatch('/assistant'));

  return {
    isSchedules,
    isAssistant,
    isAssistantConversation,
  };
}
