import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowLeftRight, Eye, Square } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui/LLMProviderLogo';
import { rozProviders } from '@shared/roz';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { useTaskOrigin } from '@/modules/roz/hooks/useTaskOrigin';
import { TaskStatus } from '@/modules/roz/TaskStatus';
import { rozReplyLink, rozSessionLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import type { RozTaskSessionContext } from '@shared/roz';

/** Shared by task session and inspector headers so both stop the same revision-checked run. */
export function TaskStopButton({ context, refresh }: { context: RozTaskSessionContext; refresh: () => Promise<void> }) {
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
    {error && <span role="alert" className="text-destructive">{error}</span>}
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

/** One row of task controls in the full-page workspace header, not a second banner. */
export function TaskSessionIdentity({ context, refresh }: { context: RozTaskSessionContext; refresh: () => Promise<void> }) {
  const { t } = useTranslation('roz');
  const { displayName } = useRozOverview();
  const event = context.questionEvent ?? context.conversationEvent;
  return <>
    <Link className="inline-flex shrink-0 rounded p-1 hover:bg-accent" to={event ? '/roz#roz-event-' + event : rozTaskLink(context.taskId)} title={displayName} aria-label={displayName}><ArrowLeft size={15} /></Link>
    <TaskProviderIcon {...context} />
    {context.role && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium">
      {t(context.role === 'reviewer' ? 'reviewerRole' : 'executorRole')}
    </span>}
    {context.otherSessionId && <Link to={rozSessionLink(context.otherSessionId)}
      className="inline-flex shrink-0 items-center gap-1 rounded border p-1 text-xs hover:bg-accent"
      title={t(context.role === 'reviewer' ? 'viewExecutionSession' : 'viewReviewSession')}>
      <ArrowLeftRight size={14} aria-hidden />
      <span className="max-sm:sr-only">{t(context.role === 'reviewer' ? 'viewExecutionSession' : 'viewReviewSession')}</span>
    </Link>}
    <h2 aria-label={context.taskTitle} className="min-w-10 max-w-[18vw] truncate text-sm font-semibold sm:max-w-44">
      <Link to={rozTaskLink(context.taskId)} aria-label={t('taskDetails')} title={context.taskTitle + ' · ' + t('taskDetails')} className="hover:underline">{context.taskTitle}</Link>
    </h2>
    <TaskStatus status={context.displayStatus} />
    <span className="shrink-0 font-mono text-xs text-muted-foreground">{t('runNumber', { number: context.runNumber })}</span>
    <TaskStopButton key={context.runId} context={context} refresh={refresh} />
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
