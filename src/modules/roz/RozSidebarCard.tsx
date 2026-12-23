import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { NavLink, useInRouterContext } from 'react-router-dom';

import { RozMessageDot } from '@/modules/roz/RozMessageDot';
import { RozAvatar, RozRobotIcon } from '@/modules/roz/RozAvatar';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { taskDisplayStatus } from '@shared/roz';
import type { RozOverview } from '@/modules/roz/hooks/useRozOverview';
import { formatTime24 } from '@/shared/utils';
import { ROZ_CONVERSATION_PATH } from '@/modules/roz/utils/rozNavigation';

function formatTriggerClock(timestamp: number, language: string): string {
  try {
    return formatTime24(new Date(timestamp), language);
  } catch {
    return new Date(timestamp).toTimeString().slice(0, 5);
  }
}

function resolveSubtitle(
  overview: RozOverview,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  if (overview.visualState === 'paused') {
    return t('pausedSubtitle');
  }
  if (overview.visualState === 'attention') {
    const status = taskDisplayStatus(overview.groups.attention[0]);
    return overview.latestAttentionTitle
      ? t(`${status}Subtitle`, { title: overview.latestAttentionTitle })
      : t(ROZ_TASK_STATUS_KEYS[status]);
  }
  if (overview.visualState === 'replying' || overview.visualState === 'unread') return t(overview.visualState);
  if (overview.visualState === 'active') {
    return t('activeSubtitle', { count: overview.activeCount });
  }
  if (overview.nextTrigger) {
    return t('nextReminderSubtitle', {
      time: formatTriggerClock(overview.nextTrigger.at, language),
      title: overview.nextTrigger.title,
    });
  }
  return t('standbySubtitle');
}

function presenceDescription(title: string, subtitle: string, overview: RozOverview, t: (key: string) => string) {
  const labels = [title, subtitle];
  if (overview.mainSessionRunning) labels.push(t('replying'));
  if (overview.unread) labels.push(t('unread'));
  return [...new Set(labels)].join(' · ');
}

type RozSidebarCardProps = {
  variant?: 'expanded' | 'collapsed';
  className?: string;
};

/**
 * Elevated top-of-sidebar entry for Roz showing live presence and task status.
 * Used by the `sidebar` module (`SidebarHeader` and `SidebarCollapsed`).
 */
export function RozSidebarCard({ variant = 'expanded', className = '' }: RozSidebarCardProps) {
  const inRouter = useInRouterContext();
  const { t, i18n } = useTranslation('roz');
  const overview = useRozOverview();

  if (!inRouter) return null;

  const title = overview.displayName;
  const subtitle = resolveSubtitle(overview, t, i18n.language);

  const tooltip = presenceDescription(title, subtitle, overview, t);
  const isWorking = !overview.paused && overview.visualState !== 'attention' && (overview.mainSessionRunning || overview.activeCount > 0);
  if (variant === 'collapsed') {
    return (
      <NavLink
        to={ROZ_CONVERSATION_PATH}
        title={tooltip}
        aria-label={title}
        aria-description={tooltip}
        className={({ isActive }) =>
          `relative flex h-9 w-9 items-center justify-center rounded-xl transition-all ${
            isActive
              ? 'bg-card ring-1 ring-teal-600/45 shadow-sm dark:ring-teal-400/45'
              : 'hover:bg-card/80'
          } ${className}`
        }
      >
        <RozAvatar state={overview.visualState} size="sm" />
        {overview.unread && !overview.paused && (
          <RozMessageDot className={overview.attentionCount ? 'absolute right-0 top-3' : 'absolute -right-0.5 -top-0.5'} />
        )}
        {!overview.unread && !overview.attentionCount && isWorking && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-teal-600/80 ring-2 ring-background motion-safe:animate-pulse dark:bg-teal-400/85"
          />
        )}
        {overview.attentionCount > 0 && (
          <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white shadow-sm">
            {overview.attentionCount > 9 ? '9+' : overview.attentionCount}
          </span>
        )}
      </NavLink>
    );
  }

  const subtitleTone =
    overview.visualState === 'attention'
      ? 'text-amber-700 dark:text-amber-300'
      : 'text-muted-foreground';

  return (
    <NavLink
      to={ROZ_CONVERSATION_PATH}
      aria-label={title}
      aria-description={tooltip}
      title={tooltip}
      className={({ isActive }) => {
        const surface =
          overview.visualState === 'attention'
            ? isActive
              ? 'border-amber-500/45 bg-gradient-to-br from-amber-500/[0.08] via-card to-card shadow-sm ring-1 ring-amber-500/15'
              : 'border-amber-500/35 bg-gradient-to-br from-amber-500/[0.08] via-card/90 to-card hover:border-amber-500/50 hover:shadow-sm'
            : isActive
              ? 'border-teal-600/45 bg-gradient-to-br from-teal-500/[0.06] via-card to-card shadow-sm ring-1 ring-teal-600/15 dark:border-teal-400/45 dark:from-teal-400/10 dark:ring-teal-400/15'
              : 'border-border/80 bg-card/65 hover:border-teal-600/30 hover:bg-card hover:shadow-sm dark:hover:border-teal-400/30';
        return `group flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 transition-all duration-150 ${surface} ${className}`;
      }}
    >
      <RozAvatar state={overview.visualState} size="md" />
      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center justify-between gap-1.5">
          <span className="truncate text-sm font-semibold tracking-tight text-foreground">
            {title}
          </span>
          {overview.attentionCount > 0 ? (
            <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/15 px-1.5 text-[11px] font-semibold text-amber-700 dark:bg-amber-400/20 dark:text-amber-300">
              {overview.attentionCount}
            </span>
          ) : overview.unread && !overview.paused ? (
            <RozMessageDot />
          ) : !isWorking ? (
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          ) : null}
        </div>
        <p className={`mt-0.5 flex items-center gap-1.5 text-xs leading-tight ${subtitleTone}`}>
          {isWorking && (
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85" />
          )}
          <span className={overview.visualState === 'paused' ? '[overflow-wrap:anywhere]' : 'truncate'}>{subtitle}</span>
        </p>
      </div>
    </NavLink>
  );
}

/**
 * Compact mobile header entry to jump directly to Roz from non-Roz project views.
 * Used by the `project-workspace` module (`WorkspaceHeader`).
 */
export function RozHeaderChip({ className = '' }: { className?: string }) {
  const inRouter = useInRouterContext();
  const { t, i18n } = useTranslation('roz');
  const overview = useRozOverview();

  if (!inRouter) return null;

  const title = overview.displayName;
  const tooltip = presenceDescription(title, resolveSubtitle(overview, t, i18n.language), overview, t);
  const chipTitle = overview.visualState === 'idle' ? title : tooltip;
  const surface =
    overview.visualState === 'attention'
      ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
      : 'border-teal-600/25 bg-card/85 text-foreground hover:border-teal-600/40 hover:bg-card dark:border-teal-400/25 dark:hover:border-teal-400/40';
  const iconTone =
    overview.visualState === 'attention'
      ? 'text-amber-700 dark:text-amber-300'
      : overview.visualState === 'paused'
        ? 'text-muted-foreground'
        : 'text-teal-700 dark:text-teal-300';
  const isWorking = !overview.paused && overview.visualState !== 'attention' && (overview.mainSessionRunning || overview.activeCount > 0);

  return (
    <NavLink
      to={ROZ_CONVERSATION_PATH}
      aria-label={title}
      aria-description={tooltip}
      title={chipTitle}
      className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-xs font-medium transition-colors ${surface} ${className}`}
    >
      {overview.unread && !overview.paused && <RozMessageDot className="absolute -right-0.5 -top-0.5" />}
      <RozRobotIcon className={`h-3.5 w-3.5 shrink-0 ${iconTone}`} />
      {isWorking && (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85" />
      )}
      <span className="max-w-[5.5rem] truncate">{title}</span>
      {overview.visualState === 'replying' && <span className="text-muted-foreground">{t('replying')}</span>}
      {overview.attentionCount > 0 && (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500/15 px-1 text-[10px] font-semibold leading-none text-amber-700 dark:bg-amber-400/20 dark:text-amber-300">
          {overview.attentionCount > 9 ? '9+' : overview.attentionCount}
        </span>
      )}
    </NavLink>
  );
}
