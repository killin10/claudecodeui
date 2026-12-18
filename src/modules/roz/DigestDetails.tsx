import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import type { RozDigestEvent, RozDigestItem } from '@shared/roz';
import { DigestDisclosure } from '@/modules/roz/DigestDisclosure';
import { Badge, Button, buttonVariants, Pill, PillBar } from '@/shared/ui';
import { cn, formatDateTime24 } from '@/shared/utils';

const LABELS: Record<string, string> = {
  all: 'digestAll', pending: 'indexPending', failed: 'indexFailed', ready: 'indexReady',
  excluded: 'digestExcluded', events: 'digestEvents', partial: 'digestPartial',
  skipped: 'digestSkipped', rate_limited: 'hourlyQuota',
};

type RowActions = {
  busy: boolean;
  canRun: boolean;
  act: (id: string, action: 'rerun' | boolean | null) => void;
};

function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation('roz');
  return (
    <Badge variant="secondary" className={cn(
      status === 'failed' && 'bg-destructive/10 text-destructive',
      status === 'ready' && 'bg-emerald-500/10 text-emerald-900 dark:text-emerald-200',
    )}>{LABELS[status] ? t(LABELS[status]) : status}</Badge>
  );
}

function RecentRuns({ events }: { events: RozDigestEvent[] }) {
  return (
    <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
      {events.map((event, index) => (
        <li key={`${event.at}-${index}`} className="space-y-1 p-3 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{event.title}</span>
            <StatusBadge status={event.outcome} />
            <span className="ms-auto text-xs tabular-nums text-muted-foreground">{event.provider} · {event.cursor} / {event.total}</span>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {formatDateTime24(new Date(event.at))} · {event.durationMs} ms · {event.model ?? event.mode ?? '—'}
            {event.reason && <> · <span className={event.outcome === 'failed' ? 'text-destructive' : undefined}>{event.reason}</span></>}
          </p>
        </li>
      ))}
    </ul>
  );
}

function DigestRow({ item, busy, canRun, act }: { item: RozDigestItem } & RowActions) {
  const { t } = useTranslation('roz');
  // Keep the row open as refreshed item data arrives for the same session.
  const [expanded, setExpanded] = useState(false);
  const sections = [
    ['digestTopics', item.topics], ['digestDecisions', item.decisions],
    ['outputs', item.artifacts], ['digestOpen', item.openItems],
  ] as const;
  const populated = sections.filter(([, values]) => values.length);
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <DigestDisclosure expanded={expanded} toggle={() => setExpanded(!expanded)}
        title={<><span>{item.title}</span> <span className="text-xs font-normal text-muted-foreground">{item.provider}</span></>}
        badges={<>
          <StatusBadge status={item.status} />
          {item.excludeReason && <Badge variant="outline">{t('digestReason_' + item.excludeReason)}</Badge>}
        </>}>
        {expanded && (
          <div className="space-y-3 p-3 [overflow-wrap:anywhere]">
            {item.summary && <p className="whitespace-pre-wrap leading-6">{item.summary}</p>}
            {populated.length ? populated.map(([label, values]) => (
              <div key={label}>
                <h4 className="font-medium">{t(label)}</h4>
                <ul className="list-disc ps-5 leading-6">{values.map((v, i) => <li key={i}>{v}</li>)}</ul>
              </div>
            )) : <p className="text-xs text-muted-foreground">{t('digestNoHighlights')}</p>}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs leading-5 text-muted-foreground">
              <span>{t('model')} {item.modelUsed ?? '—'}</span>
              <span>{t('digestMessages')} {item.sourceMsgCount}</span>
              <span>{t('latestUpdate')} {item.updatedAt ? formatDateTime24(new Date(item.updatedAt)) : '—'}</span>
              {item.nextRetryAt && <span>{t('digestRetryAt')} {formatDateTime24(new Date(item.nextRetryAt))}</span>}
            </div>
            {item.lastError && <p className="text-destructive">{item.lastError}</p>}
            <div className="flex flex-wrap items-center gap-2 [&>*]:h-auto [&>*]:min-h-9 [&>*]:whitespace-normal">
              <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} to={item.link}>{t('openSession')}</Link>
              {item.link !== '/roz' && <Button type="button" size="sm" variant="outline" disabled={busy || item.excluded || !canRun}
                onClick={() => act(item.sessionId, 'rerun')}>{t('digestRerun')}</Button>}
              {item.link !== '/roz' && <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => act(item.sessionId, !item.excluded)}>{t(item.excluded ? 'digestIncludeSession' : 'digestIgnore')}</Button>}
              {item.excludeOverride != null && (
                <Button type="button" size="sm" variant="outline" disabled={busy}
                  onClick={() => act(item.sessionId, null)}>{t('digestFollowRules')}</Button>
              )}
            </div>
          </div>
        )}
      </DigestDisclosure>
    </div>
  );
}

/** Used by SessionDigestSettings to inspect the queue or the bounded run history. */
export function DigestDetails({ items, events, filter, select, loading, ...actions }: {
  loading: boolean;
  items: RozDigestItem[];
  events: RozDigestEvent[];
  filter: string;
  select: (key: string) => void;
} & RowActions) {
  const { t } = useTranslation('roz');
  const showEvents = filter === 'events';
  const empty = !(showEvents ? events : items).length;
  const waiting = loading && !showEvents;
  return (
    <div className="min-w-0 space-y-3 p-4 text-sm">
      <PillBar role="group" aria-label={t('digestDetails')} className="flex w-full overflow-x-auto border border-input bg-card">
        {['all', 'pending', 'failed', 'ready', 'excluded', 'events'].map(key => (
          <Pill key={key} isActive={filter === key} aria-pressed={filter === key} onClick={() => select(key)}
            className={cn('h-8 whitespace-nowrap focus-visible:ring-ring', filter === key && 'bg-muted')}>
            {t(LABELS[key])}
          </Pill>
        ))}
      </PillBar>
      {waiting && <p role="status" className="text-muted-foreground">{t('common:status.loading')}</p>}
      {!waiting && empty && <p className="text-muted-foreground">{t('digestEmpty')}</p>}
      {showEvents && !empty && <RecentRuns events={events} />}
      {!showEvents && items.map(item => <DigestRow key={item.sessionId} item={item} {...actions} />)}
    </div>
  );
}
