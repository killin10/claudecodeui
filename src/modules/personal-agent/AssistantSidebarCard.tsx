import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { NavLink, useInRouterContext } from 'react-router-dom';

import { AssistantMessageDot } from '@/modules/personal-agent/AssistantMessageDot';
import { AssistantAvatar } from '@/modules/personal-agent/AssistantAvatar';
import { useAssistantOverview } from '@/modules/personal-agent/hooks/useAssistantOverview';
import type { AssistantOverview } from '@/shared/types';
import { ASSISTANT_CONVERSATION_PATH } from '@/modules/personal-agent/utils/assistantNavigation';

function formatTriggerClock(timestamp: number, language: string): string {
  try {
    return new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hour12: false }).format(timestamp);
  } catch {
    return new Date(timestamp).toTimeString().slice(0, 5);
  }
}

function resolveSubtitle(
  overview: AssistantOverview,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  if (overview.visualState === 'paused') {
    return t('pausedSubtitle');
  }
  if (overview.visualState === 'attention') {
    return overview.latestAttentionTitle
      ? t('waitingSubtitle', { title: overview.latestAttentionTitle })
      : t('waiting');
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

function presenceDescription(title: string, subtitle: string, overview: AssistantOverview, t: (key: string) => string) {
  const labels = [title, subtitle];
  if (overview.mainSessionRunning) labels.push(t('replying'));
  if (overview.unread) labels.push(t('unread'));
  return [...new Set(labels)].join(' · ');
}

type AssistantSidebarCardProps = {
  variant?: 'expanded' | 'collapsed';
  className?: string;
};

/**
 * Elevated top-of-sidebar entry for Personal Agent showing live presence and task status.
 * Used by the `sidebar` module (`SidebarHeader` and `SidebarCollapsed`).
 */
export function AssistantSidebarCard({ variant = 'expanded', className = '' }: AssistantSidebarCardProps) {
  const inRouter = useInRouterContext();
  const { t, i18n } = useTranslation('assistant');
  const overview = useAssistantOverview();

  if (!inRouter) return null;

  const title = overview.displayName;
  const subtitle = resolveSubtitle(overview, t, i18n.language);

  const tooltip = presenceDescription(title, subtitle, overview, t);
  if (variant === 'collapsed') {
    return (
      <NavLink
        to={ASSISTANT_CONVERSATION_PATH}
        title={tooltip}
        aria-label={title}
        aria-description={tooltip}
        className={({ isActive }) =>
          `relative flex h-9 w-9 items-center justify-center rounded-xl transition-all ${
            isActive
              ? 'ring-2 ring-primary/40 shadow-sm'
              : 'hover:scale-[1.03] hover:brightness-105'
          } ${className}`
        }
      >
        <AssistantAvatar state={overview.visualState} replying={overview.mainSessionRunning} size="sm" />
        {overview.unread && <AssistantMessageDot className={overview.attentionCount ? 'absolute right-0 top-3' : 'absolute right-0 top-0'} />}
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
      : overview.visualState === 'active' || overview.visualState === 'replying'
        ? 'text-primary'
        : 'text-muted-foreground';

  return (
    <NavLink
      to={ASSISTANT_CONVERSATION_PATH}
      aria-label={title}
      aria-description={tooltip}
      title={tooltip}
      className={({ isActive }) => {
        const surface = isActive
          ? 'border-primary/45 bg-gradient-to-br from-primary/[0.14] via-primary/[0.06] to-transparent shadow-sm ring-1 ring-primary/15'
          : overview.visualState === 'attention'
            ? 'border-amber-500/35 bg-gradient-to-br from-amber-500/[0.09] via-amber-500/[0.03] to-transparent hover:border-amber-500/50 hover:shadow-sm'
            : 'border-primary/20 bg-gradient-to-br from-primary/[0.07] via-primary/[0.03] to-transparent hover:border-primary/35 hover:from-primary/[0.11] hover:shadow-sm';
        return `group flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 transition-all duration-150 ${surface} ${className}`;
      }}
    >
      <span className="relative inline-flex">
        <AssistantAvatar state={overview.visualState} replying={overview.mainSessionRunning} size="md" />
        {overview.unread && !overview.paused && <AssistantMessageDot className="absolute -right-0.5 -top-0.5" />}
      </span>
      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center justify-between gap-1.5">
          <span className="truncate text-sm font-semibold tracking-tight text-foreground">
            {title}
          </span>
          {overview.attentionCount > 0 ? (
            <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/15 px-1.5 text-[11px] font-semibold text-amber-700 dark:bg-amber-400/20 dark:text-amber-300">
              {overview.attentionCount}
            </span>
          ) : overview.activeCount > 0 ? (
            <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary/10 px-1.5 text-[11px] font-medium text-primary">
              {overview.activeCount}
            </span>
          ) : (
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          )}
        </div>
        <p className={`mt-0.5 truncate text-xs leading-tight ${subtitleTone}`}>
          {subtitle}
        </p>
      </div>
    </NavLink>
  );
}

/**
 * Compact mobile header entry to jump directly to Personal Agent from non-assistant project views.
 * Used by the `project-workspace` module (`WorkspaceHeader`).
 */
export function AssistantHeaderChip({ className = '' }: { className?: string }) {
  const inRouter = useInRouterContext();
  const { t, i18n } = useTranslation('assistant');
  const overview = useAssistantOverview();

  if (!inRouter) return null;

  const title = overview.displayName;
  const tooltip = presenceDescription(title, resolveSubtitle(overview, t, i18n.language), overview, t);
  const chipTitle = overview.visualState === 'idle' ? title : tooltip;
  const surface =
    overview.visualState === 'attention'
      ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
      : 'border-primary/25 bg-primary/[0.08] text-foreground hover:bg-primary/[0.12]';

  return (
    <NavLink
      to={ASSISTANT_CONVERSATION_PATH}
      aria-label={title}
      aria-description={tooltip}
      title={chipTitle}
      className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-xs font-medium transition-colors ${surface} ${className}`}
    >
      {overview.unread && <AssistantMessageDot className="absolute -right-0.5 -top-0.5" />}
      <span
        aria-hidden="true"
        className={`h-2 w-2 rounded-full ${overview.mainSessionRunning || overview.activeCount ? 'motion-safe:animate-pulse' : ''} ${
          overview.visualState === 'attention'
            ? 'bg-amber-500'
            : overview.visualState === 'paused'
              ? 'bg-muted-foreground/60'
              : overview.mainSessionRunning ? 'bg-primary' : 'bg-emerald-500'
        }`}
      />
      <span className="max-w-[5.5rem] truncate">{title}</span>
      {overview.visualState === 'replying' && <span className="text-primary">{t('replying')}</span>}
      {overview.attentionCount > 0 && (
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white">
          {overview.attentionCount > 9 ? '9+' : overview.attentionCount}
        </span>
      )}
    </NavLink>
  );
}
