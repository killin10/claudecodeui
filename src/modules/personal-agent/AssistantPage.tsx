import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { NavLink, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { CircleAlert, ListChecks, MessageCircle, PauseCircle, Settings2, Sparkles } from 'lucide-react';

import { ChatHostExtensionContext } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import type { ChatExecutionOverride, ChatHostExtension, ChatMessage } from '@/shared/types';
import { isCliDefaultSentinel } from '@/shared/utils';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { AssistantWorkspaceContext } from '@/modules/personal-agent/context/AssistantWorkspaceContext';
import { SessionInspector } from '@/modules/personal-agent/SessionInspector';
import { TaskGroupChip } from '@/modules/personal-agent/TaskGroupChip';
import { ActiveTaskStrip } from '@/modules/personal-agent/ActiveTaskStrip';
import { AssistantMessageDot } from '@/modules/personal-agent/AssistantMessageDot';
import { AssistantAvatar } from '@/modules/personal-agent/AssistantAvatar';
import { AssistantSettings } from '@/modules/personal-agent/AssistantSettings';
import {
  AssistantTaskEventCard,
  replaceAssistantTaskReplyPrefix,
} from '@/modules/personal-agent/AssistantTaskEventCard';
import { AssistantTasksView } from '@/modules/personal-agent/AssistantTasksView';
import { useAssistantOverview } from '@/modules/personal-agent/hooks/useAssistantOverview';
import { useArchivedMainTurns } from '@/modules/personal-agent/hooks/useArchivedMainTurns';
import { useTaskEvents } from '@/modules/personal-agent/hooks/useTaskEvents';
import {
  ASSISTANT_CONVERSATION_PATH,
  assistantEventAnchorId,
  assistantEventHash,
  parseAssistantReplyEventId,
  readAssistantOutputPath,
} from '@/modules/personal-agent/utils/assistantNavigation';
import type { AgentTaskEvent, AgentTaskSessionContext } from '@shared/personal-agent';

const WIDE_SCREEN = '(min-width: 1280px)';
const wideSnapshot = () => window.matchMedia(WIDE_SCREEN).matches;
function listenWidth(listener: () => void) {
  const media = window.matchMedia(WIDE_SCREEN);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

type AssistantSessionShellState = {
  sessionId: string;
  hasSession: boolean;
  ready: boolean;
  error: string;
  execution?: ChatExecutionOverride;
  retry: () => void;
};

function AssistantChatHostBridge({
  displayName,
  sessionId,
  execution,
  quote,
  clearQuote,
  children,
}: {
  displayName: string;
  sessionId: string;
  execution?: ChatExecutionOverride;
  quote: ChatHostExtension['pendingComposerTransform'];
  clearQuote: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const { hash, state } = useLocation();
  const navigate = useNavigate();
  const events = useTaskEvents(Boolean(execution));
  const { archive, failed, loading, loadOlder } = useArchivedMainTurns(sessionId);
  const timelineEvents = useMemo<ChatMessage[]>(() => {
    const { before } = archive;
    const replyTo = parseAssistantReplyEventId(hash);
    // Keep older cards with their surrounding turns, except for a directly linked card.
    const visibleEvents = before === null ? events : events.filter(event =>
      event.id >= before || hash === assistantEventHash(event.id) || replyTo === event.id,
    );
    const rows: ChatMessage[] = visibleEvents.map((event) => ({
      type: 'assistant',
      timestamp: event.time,
      content: event.body,
      provider: event.provider ?? undefined,
      model: event.model && !isCliDefaultSentinel(event.model) ? event.model : undefined,
      hostEvent: {
        id: String(event.id),
        anchorId: assistantEventAnchorId(event.id),
        authorLabel: displayName,
        data: event,
      },
    }));
    for (const turn of archive.turns) {
      rows.push({
        type: turn.role,
        timestamp: turn.time,
        content: turn.body,
        hostEvent: { id: String(turn.id), anchorId: `assistant-message-${turn.id}`, data: null },
      });
    }
    // Both feeds use the same durable entry ids (also ordered for migrated rows
    // whose original wall-clock timestamps were not retained).
    return rows.sort((a, b) => Number(a.hostEvent!.id) - Number(b.hostEvent!.id));
  }, [archive, events, hash, displayName]);
  const pendingComposerTransform = useMemo(() => {
    const replyEventId = parseAssistantReplyEventId(hash || window.location.hash);
    if (replyEventId === null) {
      // A freshly started run may not have posted its first event yet.
      const task = state?.replyTask;
      if (typeof task?.id !== 'string' || typeof task.title !== 'string') return null;
      return { id: 'task:' + task.id, apply: (value: string) => replaceAssistantTaskReplyPrefix(value, task.id, task.title) };
    }
    const event = events.find((item) => item.id === replyEventId);
    if (!event || event.deleted) return null;
    return {
      id: String(event.id),
      apply: (value: string) => replaceAssistantTaskReplyPrefix(value, event.id, event.title),
    };
  }, [events, hash, state]);
  const onComposerTransformApplied = useCallback(
    (id: string) => {
      navigate({ hash: id.startsWith('task:') ? '' : assistantEventHash(id) }, { replace: true, state: null });
    },
    [navigate],
  );
  const renderTimelineEvent = useCallback<NonNullable<ChatHostExtension['renderTimelineEvent']>>(
    (message, { onFileOpen, quoteIntoComposer }) => {
      const event = message.hostEvent?.data as AgentTaskEvent | undefined;
      if (!event) return null;
      return (
        <AssistantTaskEventCard
          event={event}
          onFileOpen={onFileOpen ? (filePath) => onFileOpen(filePath) : undefined}
          onReply={(eventId, title) =>
            quoteIntoComposer((value) => replaceAssistantTaskReplyPrefix(value, eventId, title))
          }
        />
      );
    },
    [],
  );
  const effectiveExecution = useMemo<ChatExecutionOverride | undefined>(
    () => (execution ? { ...execution, displayTitle: displayName } : undefined),
    [execution, displayName],
  );
  const activeTimelineAnchorId = pendingComposerTransform?.id
    ? assistantEventAnchorId(pendingComposerTransform.id)
    : ((hash || window.location.hash || '').replace(/^#/, '').trim() || null);
  const extension = useMemo<ChatHostExtension>(
    () => ({
      execution: effectiveExecution,
      assistantAuthorLabel: displayName,
      historyControl: (failed || archive.before !== null) && (
        <div className="py-2 text-center text-sm">
          {failed && <span role="alert" className="mr-2">{t('common:messages.networkError')}</span>}
          <button type="button" className="text-primary underline" disabled={loading} onClick={loadOlder}>
            {t(failed ? 'common:buttons.retry' : 'chat:session.messages.loadEarlier')}
          </button>
        </div>
      ),
      timelineEvents,
      activeTimelineAnchorId,
      renderTimelineEvent,
      pendingComposerTransform: quote ?? pendingComposerTransform,
      onComposerTransformApplied: quote ? clearQuote : onComposerTransformApplied,
    }),
    [
      activeTimelineAnchorId,
      archive.before,
      quote,
      clearQuote,
      failed,
      loading,
      loadOlder,
      t,
      displayName,
      effectiveExecution,
      onComposerTransformApplied,
      pendingComposerTransform,
      renderTimelineEvent,
      timelineEvents,
    ],
  );
  return <ChatHostExtensionContext.Provider value={extension}>{children}</ChatHostExtensionContext.Provider>;
}

/** Rendered by project-workspace/ProjectMainRegion to host the assistant conversation, task list, and settings tabs. */
export function AssistantPage({
  mobileMenu,
  activeTab = 'chat',
  onSelectChat,
  sessionState,
  children,
}: {
  mobileMenu?: ReactNode;
  activeTab?: string;
  onSelectChat?: () => void;
  sessionState?: AssistantSessionShellState;
  children: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const location = useLocation();
  const navigate = useNavigate();
  const { openFileInEditor } = usePaletteOps();
  const overview = useAssistantOverview();
  const main = Boolean(useMatch(ASSISTANT_CONVERSATION_PATH));
  const settings = Boolean(useMatch('/assistant/settings'));
  const ready = sessionState
    ? Boolean(sessionState.hasSession && sessionState.ready && sessionState.execution)
    : true;
  const wide = useSyncExternalStore(listenWidth, wideSnapshot, () => false);
  const connection = useOptionalWebSocket()?.connectionStatus;
  // WorkspaceMain portals its existing tabs into the sole assistant header.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  // Never navigate or replace the main project's selected session to inspect another run.
  const [selection, setSelection] = useState<string | null>(null);
  // Hand off a one-shot draft edit to the existing left composer without touching the URL.
  const [quote, setQuote] = useState<ChatHostExtension['pendingComposerTransform']>(null);
  const clearQuote = useCallback(() => setQuote(null), []);
  const close = useCallback(() => setSelection(null), []);
  const enabled = main && ready && wide;
  const selected = enabled && activeTab === 'chat' ? selection : null;
  // A hidden split is closed, not restored unexpectedly on returning to chat.
  if (selection && !selected) setSelection(null);
  const observe = useCallback((id: string) => {
    onSelectChat?.();
    setSelection(id);
  }, [onSelectChat]);
  const host = useMemo(() => ({ toolbar, unread: overview.unread, selected, observe: enabled ? observe : undefined, close }), [toolbar, overview.unread, selected, enabled, observe, close]);
  function quoteTask(task: AgentTaskSessionContext) {
    const event = task.questionEvent ?? task.conversationEvent;
    setQuote({ id: 'inspector:' + task.taskId, apply: value => replaceAssistantTaskReplyPrefix(value, event ?? task.taskId, task.taskTitle) });
  }
  const outputPath = readAssistantOutputPath(location.state);

  useEffect(() => {
    if (!main || !ready || !outputPath) return;
    openFileInEditor(outputPath);
    navigate(ASSISTANT_CONVERSATION_PATH, { replace: true, state: null });
  }, [main, navigate, openFileInEditor, outputPath, ready]);

  const statusChips: Array<{ key: keyof typeof overview.groups | 'paused'; label: string; tone: string }> = [];
  if (overview.paused) {
    statusChips.push({
      key: 'paused',
      label: t('paused'),
      tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    });
  } else {
    if (overview.attentionCount > 0) {
      statusChips.push({
        key: 'attention',
        label: t('statusAttention', { count: overview.attentionCount }),
        tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      });
    }
    if (overview.activeCount > 0) {
      statusChips.push({
        key: 'active',
        label: t('statusActive', { count: overview.activeCount }),
        tone: 'border-primary/25 bg-primary/10 text-primary',
      });
    }
    if (overview.scheduledCount > 0) {
      statusChips.push({
        key: 'scheduled',
        label: t('statusScheduled', { count: overview.scheduledCount }),
        tone: 'border-border/70 bg-muted/60 text-muted-foreground',
      });
    }
  }

  return (
    <AssistantWorkspaceContext.Provider value={host}>
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="pwa-header-safe flex shrink-0 flex-nowrap items-center justify-between gap-1.5 whitespace-nowrap border-b border-border/60 bg-gradient-to-r from-primary/[0.05] via-background to-background px-2 py-2 backdrop-blur-sm sm:px-4">
        <div className="flex min-w-0 max-w-[55%] shrink-0 items-center gap-1.5 sm:max-w-none sm:shrink sm:gap-2.5">
          {mobileMenu}
          <AssistantAvatar state={overview.visualState} replying={overview.mainSessionRunning} size="sm" />
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
            <h1 title={overview.displayName} className={`truncate text-sm font-semibold tracking-tight text-foreground ${overview.mainSessionRunning ? 'sr-only sm:not-sr-only' : ''}`}>
              {overview.displayName}
            </h1>
            <span role="img" aria-label={t(connection === 'connected' ? 'common:status.chatConnected' : 'common:status.reconnecting')}
              title={t(connection === 'connected' ? 'common:status.chatConnected' : 'common:status.reconnecting')}
              className={'size-2 shrink-0 rounded-full ' + (connection === 'connected' ? 'bg-emerald-500' : 'bg-amber-500')} />
            {overview.mainSessionRunning && (
              <span role="status" className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse" />
                {t('replying')}
              </span>
            )}
            {statusChips.length > 0 ? (
              <div className="scrollbar-hide flex min-w-0 items-center gap-1 overflow-x-auto">
                {statusChips.map(chip => chip.key === 'paused' ? (
                  <NavLink key={chip.key} to="/assistant/settings" className={`rounded-full border px-2 py-0.5 text-[11px] ${chip.tone}`}>{chip.label}</NavLink>
                ) : (
                  <TaskGroupChip key={chip.key} tasks={overview.groups[chip.key]} label={chip.label} tone={chip.tone}
                    observe={host.observe} onReply={onSelectChat} />
                ))}
              </div>
            ) : !overview.mainSessionRunning && (
              <span className="hidden text-xs text-muted-foreground sm:inline">{t('ready')}</span>
            )}
          </div>
        </div>
        {main && <div ref={setToolbar} className="scrollbar-hide ms-auto min-w-8 overflow-x-auto" />}
        <nav
          aria-label={overview.displayName}
          className="flex max-w-[65%] shrink-0 items-center gap-0.5 overflow-x-auto rounded-xl border border-border/60 bg-muted/45 p-0.5"
        >
          {([
            ['/assistant', t('conversation'), MessageCircle],
            ['/assistant/tasks', t('common:tabs.tasks'), ListChecks],
            ['/assistant/settings', t('common:navigation.settings'), Settings2],
          ] as const).map(([url, label, Icon]) => {
            const taskBadgeCount =
              url === '/assistant/tasks'
                ? overview.attentionCount > 0
                  ? overview.attentionCount
                  : overview.activeCount
                : 0;
            const taskBadgeIsAttention = url === '/assistant/tasks' && overview.attentionCount > 0;
            return (
              <NavLink
                end={url === '/assistant'}
                key={url}
                to={url}
                title={label}
                onClick={url === '/assistant' ? onSelectChat : undefined}
                className={({ isActive }) =>
                  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs transition-all focus-visible:outline-offset-[-2px] sm:px-3 sm:text-sm ' +
                  (isActive
                    ? 'bg-background font-semibold text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                <Icon aria-hidden="true" size={14} />
                <span className="sr-only sm:not-sr-only">{label}</span>
                {url === '/assistant' && overview.mainSessionRunning && <span role="img" aria-label={t('replying')} title={t('replying')}
                  className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" />}
                {url === '/assistant' && overview.unread && <AssistantMessageDot />}
                {taskBadgeCount > 0 && (
                  <span
                    className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none ${
                      taskBadgeIsAttention
                        ? 'bg-amber-500 text-white'
                        : 'bg-primary/15 text-primary'
                    }`}
                  >
                    {taskBadgeCount > 9 ? '9+' : taskBadgeCount}
                  </span>
                )}
              </NavLink>
            );
          })}
        </nav>
      </header>
      {overview.paused && !settings && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b border-amber-500/25 bg-amber-500/[0.08] px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200 sm:px-4"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <PauseCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t('pausedBanner')}</span>
          </span>
          <NavLink to="/assistant/settings" className="shrink-0 font-medium underline underline-offset-2">
            {t('manageSettings')}
          </NavLink>
        </div>
      )}
      {main && <ActiveTaskStrip tasks={overview.stripTasks} selected={selected} onObserve={host.observe} onClose={close} />}
      <div className={main ? 'flex min-h-0 min-w-0 flex-1' : 'hidden'}>
      <div className="min-h-0 min-w-0 flex-1">
        {sessionState ? (
          <>
            {ready && sessionState.error && (
              <div role="alert" className="flex items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive">
                <span>{sessionState.error}</span>
                <button type="button" onClick={sessionState.retry} className="underline">
                  {t('common:buttons.retry')}
                </button>
              </div>
            )}
            {sessionState.hasSession && (
              <AssistantChatHostBridge displayName={overview.displayName} quote={quote} clearQuote={clearQuote} key={sessionState.sessionId} sessionId={sessionState.sessionId} execution={sessionState.execution}>
                <div className={ready ? 'h-full' : 'hidden'}>{children}</div>
              </AssistantChatHostBridge>
            )}
            {!ready && (
              <div className="flex h-full flex-col items-center justify-center gap-4 px-6 pb-[8vh] text-center">
                {sessionState.error ? (
                  <div role="alert" className="flex max-w-sm flex-col items-center gap-3">
                    <CircleAlert aria-hidden="true" className="h-6 w-6 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">{sessionState.error}</p>
                    <button
                      onClick={sessionState.retry}
                      className="rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('common:buttons.retry')}
                    </button>
                  </div>
                ) : (
                  <div role="status" className="flex flex-col items-center gap-4 motion-safe:animate-[settings-fade-in_180ms_ease-out_150ms_both]">
                    <span aria-hidden="true" className="relative grid h-14 w-14 place-items-center rounded-full bg-primary/10 text-primary">
                      <span className="absolute inset-0 rounded-full border-2 border-primary/10 border-t-primary/70 motion-safe:animate-[spin_1.6s_linear_infinite]" />
                      <Sparkles className="h-6 w-6" strokeWidth={1.6} />
                    </span>
                    <span className="text-sm font-medium text-muted-foreground">{t('openConversation')}</span>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          children
        )}
      </div>
      {selected && <SessionInspector sessionId={selected} tasks={overview.sessionTasks} onObserve={observe} onClose={close} onQuote={quoteTask} />}
      </div>
      {!main &&
        (settings ? (
          <div className="flex-1 overflow-y-auto bg-muted/45">
            <div className="mx-auto max-w-3xl px-4 py-5 sm:px-6 sm:py-7">
              <AssistantSettings />
            </div>
          </div>
        ) : (
          <AssistantTasksView />
        ))}
    </main>
    </AssistantWorkspaceContext.Provider>
  );
}
