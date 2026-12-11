import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Eye } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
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
    <button type="button" disabled={busy} onClick={stop} className="rounded border px-2 py-1 text-destructive hover:bg-destructive/10 disabled:opacity-50">{t('chat:input.stop')}</button>
    {error && <span role="alert" className="text-destructive">{error}</span>}
  </>;
}

/** WorkspaceMain adds task navigation and revision-checked Stop above the execution transcript. */
export function TaskSessionBanner({ context, refresh }: { context: AgentTaskSessionContext; refresh: () => Promise<void> }) {
  const { t } = useTranslation('assistant');
  return <section aria-label={t('taskSession')} className="shrink-0 space-y-1 border-b bg-muted/35 px-4 py-2 text-xs">
    <nav className="flex items-center gap-4 text-primary">
      <Link className="inline-flex items-center gap-1 hover:underline" to={assistantTaskLink(context.taskId)}><ArrowLeft size={13} />{t('taskDetails')}</Link>
      <Link className="inline-flex items-center gap-1 hover:underline" to="/assistant"><ArrowLeft size={13} />{t('title')}</Link>
    </nav>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <strong className="max-w-full truncate">{context.taskTitle}</strong>
      <TaskStatus status={context.displayStatus} />
      <span className="font-mono">{t('runNumber', { number: context.runNumber })}</span>
      <code title={context.cwd} className="min-w-0 truncate text-muted-foreground">{context.cwd}</code>
      <TaskStopButton context={context} refresh={refresh} />
    </div>
  </section>;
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
