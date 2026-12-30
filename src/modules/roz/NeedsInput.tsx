import { ChevronRight, Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { rozEventLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import type { RozPresence } from '@shared/roz';

const categories = [
  ['draft', 'needDraft', 'bg-amber-500', 'bg-amber-500/15 text-amber-800 dark:text-amber-200'],
  ['question', 'needQuestion', 'bg-primary', 'bg-primary/10 text-primary'],
  ['issue', 'needIssue', 'bg-red-500', 'bg-destructive/10 text-destructive'],
] as const;

/** RozPage uses the actual route as its cursor, including back/forward and cross-thread jumps. */
export function NeedsInput({ items }: { items: RozPresence['needsInput'] }) {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  const { hash } = useLocation();
  if (!items?.length) return null;
  const groups = categories.map(([kind, label, dot, tone]) => ({ label, dot, tone, rows: items.filter(row => row.kind === kind) }));
  const rows = groups.flatMap(group => group.rows);
  const cursor = rows.findIndex(row => row.eventId && hash === `#roz-event-${row.eventId}`);
  function jump(row: typeof rows[number]) {
    const origin = row.threadId ? '/roz?thread=' + encodeURIComponent(row.threadId) : '/roz';
    navigate(row.eventId ? rozEventLink(row.eventId, origin) : rozTaskLink(row.taskId));
  }
  return <section aria-label={t('needsInput')} className="shrink-0 border-b bg-card/50">
    <div className="mx-auto flex max-w-[860px] items-center gap-1 overflow-x-auto whitespace-nowrap px-2 py-1.5 text-xs sm:gap-2 sm:px-5">
      <strong className="flex items-center gap-1.5 font-semibold sm:text-sm"><Inbox size={15} className="hidden sm:block" />{t('needsInput')}</strong>
      {groups.map(({ label, dot, tone, rows: group }) => {
        const active = group.indexOf(rows[cursor]);
        return <button key={label} type="button" disabled={!group.length} aria-pressed={active >= 0}
          className={`flex items-center gap-1 rounded-lg px-1 py-2 hover:bg-muted disabled:opacity-50 sm:px-2 ${active >= 0 ? tone : 'text-muted-foreground'}`}
          onClick={() => jump(group[(active + 1) % group.length])}>
          <span className={`hidden size-1.5 rounded-full sm:block ${dot}`} />{t(label)} <b>{group.length}</b>
        </button>;
      })}
      <button type="button" className="ms-auto flex items-center rounded-lg px-1 py-2 hover:bg-muted" onClick={() => jump(rows[(cursor + 1) % rows.length])}>
        {t('nextNeed')}<ChevronRight size={14} className="hidden sm:block" />
      </button>
    </div>
  </section>;
}
