import { useContext, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Bookmark, X } from 'lucide-react';

import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import type { ChatHostExtension } from '@/shared/types';

/** Keep the reference object stable while snapshots and WS invalidations change. */
export function useFollowupDraft(): ChatHostExtension['draftReference'] {
  const { t } = useTranslation('roz');
  const { session, draft, accepted, compose, dispatch, active, mode } = useContext(FollowupsContext)!;
  const kind = draft?.anchor.kind;
  const sourceLabel = kind === 'task' || kind === 'task_delivery'
    ? draft?.source.available ? (kind === 'task' ? 'taskDetails' : 'eventDelivery') : 'deletedTask'
    : kind === 'session' || kind === 'main_message' ? 'conversation' : null;
  return useMemo(
    () =>
      draft && (active || !mode)
        ? {
            session,
            accepted,
            compose,
            dispatch,
            bar: (
              <div
                className="mb-1 flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs shadow-sm"
                data-followup-reference
              >
                <Bookmark size={15} className="shrink-0 text-teal-700 dark:text-teal-300" />
                <div className="min-w-0 flex-1 border-s-2 border-teal-600/50 ps-2">
                  <div className="truncate font-semibold" dir="auto">
                    {draft.title}
                  </div>
                  <p className="line-clamp-2 break-words text-muted-foreground" dir="auto">
                    {draft.point}
                  </p>
                </div>
                {sourceLabel && (
                  <span className="max-w-[25%] truncate text-muted-foreground">{t(sourceLabel)}</span>
                )}
                <button
                  className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg hover:bg-muted"
                  type="button"
                  onClick={accepted}
                  aria-label={t('followupClose')}
                >
                  <X size={15} />
                </button>
              </div>
            ),
          }
        : undefined,
    [draft, active, mode, session, accepted, compose, dispatch, sourceLabel, t],
  );
}
