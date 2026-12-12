import { useMatch } from 'react-router-dom';

import { PROJECT_DRAFT_PATH } from '@/shared/constants';

/**
 * Derives the top-level workspace route flags shared by ProjectWorkspaceRoute,
 * ProjectMainRegion, and ProjectEffects so route patterns stay defined in one place.
 */
export function useWorkspaceRouteMode() {
  const isProjectDraft = Boolean(useMatch(PROJECT_DRAFT_PATH));
  const isSchedules = Boolean(useMatch('/schedules'));
  const isRoz = Boolean(useMatch('/roz/*'));
  const isRozConversation = Boolean(useMatch('/roz'));

  return {
    isProjectDraft,
    isSchedules,
    isRoz,
    isRozConversation,
  };
}
