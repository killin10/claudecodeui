import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Eye, Square } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui/LLMProviderLogo';
import { assistantProviders } from '@shared/personal-agent';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import { useAssistantOverview } from '@/modules/personal-agent/hooks/useAssistantOverview';
import { TaskStatus } from '@/modules/personal-agent/TaskStatus';
import { assistantReplyLink, assistantTaskLink } from '@/modules/personal-agent/utils/assistantNavigation';
import type { AgentTaskSessionContext } from '@shared/personal-agent';

/** Shared by task session and inspector headers so both stop the same revision-checked run. */
export function TaskStopButton({ context, refresh }: { context: AgentTaskSessionContext; refresh: () => Promise<void> }) {
  const { t } = useTranslation('assistant');
  // Prevent duplicate commands while Stop is in flight; surface conflicts without leaving the transcript.
  const [busy, setBusy] = useState(false);
  // A rejected command stays visible next to the task it concerns.
  const [error, setError] = useState('');
  async function stop() {
    setBusy(true);
    setError('');
    try {
      await readApiJson(await api.personalAgent.taskCommand(context.taskId, {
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
export function TaskProviderIcon({ provider, model, cwd }: Pick<AgentTaskSessionContext, 'provider' | 'model' | 'cwd'>) {
  const name = assistantProviders[provider];
  const metadata = [name, !isCliDefaultSentinel(model) && model, cwd].filter(Boolean).join(' · ');
  return <span role="img" aria-label={name} title={metadata} className="inline-flex shrink-0">
    <span aria-hidden="true"><LLMProviderLogo provider={provider} className="size-4" /></span>
  </span>;
}

/** One row of task controls in the full-page workspace header, not a second banner. */
export function TaskSessionIdentity({ context, refresh }: { context: AgentTaskSessionContext; refresh: () => Promise<void> }) {
  const { t } = useTranslation('assistant');
  const { displayName } = useAssistantOverview();
  return <>
    <Link className="inline-flex shrink-0 rounded p-1 hover:bg-accent" to="/assistant" title={displayName} aria-label={displayName}><ArrowLeft size={15} /></Link>
    <TaskProviderIcon {...context} />
    <h2 aria-label={context.taskTitle} className="min-w-10 max-w-[18vw] truncate text-sm font-semibold sm:max-w-44">
      <Link to={assistantTaskLink(context.taskId)} aria-label={t('taskDetails')} title={context.taskTitle + ' · ' + t('taskDetails')} className="hover:underline">{context.taskTitle}</Link>
    </h2>
    <TaskStatus status={context.displayStatus} />
    <span className="shrink-0 font-mono text-xs text-muted-foreground">{t('runNumber', { number: context.runNumber })}</span>
    <TaskStopButton key={context.runId} context={context} refresh={refresh} />
  </>;
}

/** Replaces the native chat composer in a background execution session. */
export function TaskSessionObserver({ context }: { context: AgentTaskSessionContext }) {
  const { t } = useTranslation('assistant');
  const event = context.questionEvent ?? context.conversationEvent;
  return <aside className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/40 px-4 py-3 text-sm">
    <span className="inline-flex items-center gap-2 text-muted-foreground"><Eye size={16} />{t('observer')}</span>
    <Link className="rounded-lg border bg-card px-3 py-1.5 font-medium hover:bg-accent" to={event ? assistantReplyLink(event) : '/assistant'}
      state={event ? undefined : { replyTask: { id: context.taskId, title: context.taskTitle } }}>{t('replyToTask')}</Link>
  </aside>;
}
