import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Eye, Square, X } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui/LLMProviderLogo';
import { rozProviders } from '@shared/roz';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { useTaskOrigin } from '@/modules/roz/hooks/useTaskOrigin';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import { rozReplyLink, rozSessionLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import type { RozSessionRole, RozTask, RozTaskSessionContext } from '@shared/roz';

/** Shared by task session and inspector headers so both stop the same revision-checked run. */
function TaskStopButton({ context, refresh }: { context: RozTaskSessionContext; refresh: () => Promise<void> }) {
  const { t } = useTranslation('roz');
  // Prevent duplicate commands while Stop is in flight; surface conflicts without leaving the transcript.
  const [busy, setBusy] = useState(false);
  // A rejected command stays visible next to the task it concerns.
  const [error, setError] = useState('');
  async function stop() {
    setBusy(true);
    setError('');
    try {
      await readApiJson(await api.roz.taskCommand(context.taskId, {
        requestId: createClientToken(), action: 'stop', revision: context.revision,
      }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  if (context.runState !== 'active' || !['queued', 'running', 'waiting', 'paused'].includes(context.status)) return null;
  return <>
    <button type="button" disabled={busy} onClick={stop} aria-label={t('chat:input.stop')} title={t('chat:input.stop')}
      className="inline-grid size-7 shrink-0 place-items-center rounded border text-destructive hover:bg-destructive/10 disabled:opacity-50"><Square size={12} /></button>
    {error && <div role="alert" className="absolute inset-x-0 top-full z-20 flex items-start justify-between gap-2 whitespace-normal border bg-background p-2 text-xs text-destructive shadow [overflow-wrap:anywhere]">
      {error}
      <button type="button" className="shrink-0" aria-label={t('common:buttons.close')} onClick={() => setError('')}><X size={14} /></button>
    </div>}
  </>;
}

/** The same provider identity and hover metadata appear in both execution headers. */
export function TaskProviderIcon({ provider, model, cwd }: Pick<RozTaskSessionContext, 'provider' | 'model' | 'cwd'>) {
  const name = rozProviders[provider];
  const metadata = [name, !isCliDefaultSentinel(model) && model, cwd].filter(Boolean).join(' · ');
  return <span role="img" aria-label={name} title={metadata} className="inline-flex shrink-0">
    <span aria-hidden="true"><LLMProviderLogo provider={provider} className="size-4" /></span>
  </span>;
}

type SessionSwitch = {
  role: RozSessionRole;
} & ({ onSelect: (role: RozSessionRole) => void } | { otherSessionId: string });

function TaskSessionSwitch({ sessions }: { sessions: SessionSwitch }) {
  const { t } = useTranslation('roz');
  return <div role="group" aria-label={t('taskSession')} className="inline-flex max-w-[30%] shrink-0 rounded-md bg-muted p-0.5 text-xs font-medium">
    {(['executor', 'reviewer'] as const).map(role => {
      const selected = role === sessions.role;
      const label = t(role === 'executor' ? 'executorRole' : 'reviewerRole');
      const title = selected ? label : t(role === 'executor' ? 'viewExecutionSession' : 'viewReviewSession');
      const className = 'truncate rounded px-1.5 py-1 ' + (selected
        ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground');
      if ('onSelect' in sessions) {
        return <button key={role} type="button" aria-pressed={selected} title={title} className={className}
          onClick={() => sessions.onSelect(role)}>{label}</button>;
      }
      return selected
        ? <span key={role} aria-current="page" title={title} className={className}>{label}</span>
        : <Link key={role} to={rozSessionLink(sessions.otherSessionId)} title={title} className={className}>{label}</Link>;
    })}
  </div>;
}

/** Roz's inspector and full-page identity share one row sized to their available container. */
export function TaskSessionInfo({ context, origin, sessions, refresh }: {
  context?: RozTaskSessionContext | null;
  origin?: RozTask;
  sessions?: SessionSwitch;
  refresh?: () => Promise<void>;
}) {
  const { t } = useTranslation('roz');
  const taskId = context?.taskId ?? origin?.id;
  const title = context?.taskTitle ?? origin?.title ?? t('taskSession');
  return <>
    {context && <TaskProviderIcon {...context} />}
    {/* A nonzero basis shares compression with long translated status labels instead of losing the link. */}
    <h2 aria-label={title} className="min-w-0 flex-1 basis-16 truncate text-sm font-semibold">
      {taskId ? <Link to={rozTaskLink(taskId)} aria-label={t('taskDetails')} title={title} className="block truncate hover:underline focus-visible:underline">{title}</Link> : title}
    </h2>
    {sessions && <TaskSessionSwitch sessions={sessions} />}
    {origin?.reviewPolicy?.enabled && <span className="hidden shrink-0 [@container(min-width:40rem)]:inline">
      <TaskReviewStatus policy={origin.reviewPolicy} />
    </span>}
    {context && <>
      <TaskStatus status={context.displayStatus} compact />
      <span className="hidden shrink-0 font-mono text-xs text-muted-foreground [@container(min-width:32rem)]:inline">{t('runNumber', { number: context.runNumber })}</span>
      {refresh && <TaskStopButton key={context.runId} context={context} refresh={refresh} />}
    </>}
  </>;
}

/** One row of task controls in the full-page workspace header, not a second banner. */
export function TaskSessionIdentity({ context, refresh }: { context: RozTaskSessionContext; refresh: () => Promise<void> }) {
  const { displayName } = useRozOverview();
  const event = context.questionEvent ?? context.conversationEvent;
  return <>
    <Link className="inline-flex shrink-0 rounded p-1 hover:bg-accent" to={event ? '/roz#roz-event-' + event : rozTaskLink(context.taskId)} title={displayName} aria-label={displayName}><ArrowLeft size={15} /></Link>
    <TaskSessionInfo context={context} refresh={refresh} sessions={context.otherSessionId
      ? { role: context.role ?? 'executor', otherSessionId: context.otherSessionId } : undefined} />
  </>;
}

/** Replaces the native chat composer in a background execution session. */
export function TaskSessionObserver({ context }: { context: RozTaskSessionContext }) {
  const { t } = useTranslation('roz');
  const event = context.questionEvent ?? context.conversationEvent;
  const { origin, readOnly } = useTaskOrigin(context.taskId);
  return <aside className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/40 px-4 py-3 text-sm">
    <span className="inline-flex items-center gap-2 text-muted-foreground"><Eye size={16} />{t('observer')}</span>
    {origin?.id === context.taskId && !readOnly && <Link className="rounded-lg border bg-card px-3 py-1.5 font-medium hover:bg-accent"
      to={event ? rozReplyLink(event, origin.originUrl) : origin.originUrl ?? '/roz'}
      state={event ? undefined : { replyTask: { id: context.taskId, title: context.taskTitle } }}>{t('replyToTask')}</Link>}
  </aside>;
}
