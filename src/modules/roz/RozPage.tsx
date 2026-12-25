import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NavLink, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { CircleAlert, ListChecks, MessageCircle, PauseCircle, Settings2, WifiOff, X } from 'lucide-react';

import { ChatHostExtensionContext } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import type { ChatExecutionOverride, ChatHostExtension, ChatMessage } from '@/shared/types';
import { WORKSPACE_SPLIT_MEDIA } from '@/shared/constants';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import { applyRozReplyPrefix, isCliDefaultSentinel } from '@/shared/utils';
import { workspacePanels } from '@/modules/roz/utils/workspacePanels';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { activeRozSessionId, createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { SessionInspector } from '@/modules/roz/SessionInspector';
import { TaskGroupChip } from '@/modules/roz/TaskGroupChip';
import { FollowupsPanel, FollowupsProvider, MessageFollowup } from '@/modules/roz/FollowupsPanel';
import { useFollowupNavigation } from '@/modules/roz/hooks/useFollowupNavigation';
import { useFollowupDraft } from '@/modules/roz/hooks/useFollowupDraft';
import { ActiveTaskStrip } from '@/modules/roz/ActiveTaskStrip';
import { MemoryDiff } from '@/modules/roz/MemoryDiff';
import { RozMessageDot } from '@/modules/roz/RozMessageDot';
import { RozAvatar, RozRobotIcon } from '@/modules/roz/RozAvatar';
import { RozSettings } from '@/modules/roz/RozSettings';
import {
  RozTaskEventCard,
  replaceRozTaskReplyPrefix,
} from '@/modules/roz/RozTaskEventCard';
import { RozTasksView } from '@/modules/roz/RozTasksView';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { useArchivedMainTurns } from '@/modules/roz/hooks/useArchivedMainTurns';
import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { useTaskEvents } from '@/modules/roz/hooks/useTaskEvents';
import {
  ROZ_CONVERSATION_PATH,
  followupSourceId,
  normalizeRozEventHash,
  rozEventAnchorId,
  rozEventHash,
  parseRozReplyEventId,
  readRozOutputPath,
} from '@/modules/roz/utils/rozNavigation';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTask, RozTaskEvent, RozTaskSessionContext } from '@shared/roz';

const wideSnapshot = () => window.matchMedia(WORKSPACE_SPLIT_MEDIA).matches;
function listenWidth(listener: () => void) {
  const media = window.matchMedia(WORKSPACE_SPLIT_MEDIA);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

type RozSessionShellState = {
  sessionId: string;
  hasSession: boolean;
  ready: boolean;
  error: string;
  execution?: ChatExecutionOverride;
  retry: () => void;
};

function RozChatHostBridge({
  chatVisible,
  displayName,
  sessionId,
  execution,
  quote,
  clearQuote,
  children,
}: {
  chatVisible: boolean;
  displayName: string;
  sessionId: string;
  execution?: ChatExecutionOverride;
  quote: ChatHostExtension['pendingComposerTransform'];
  clearQuote: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('roz');
  const { key, hash: locationHash, state } = useLocation();
  const hash = normalizeRozEventHash(locationHash || window.location.hash);
  const navigate = useNavigate();
  const { owner } = useMainPresence();
  const { events, loaded } = useTaskEvents(Boolean(execution));
  const history = useArchivedMainTurns(sessionId);
  const { archive, failed, loading, loadOlder } = history;
  const { messageJump, progress, cancel, revealedArchive } = useFollowupNavigation(chatVisible, history, loaded, events);
  // Use durable ids across the full feed, even when the archive hides some rows.
  const latestByTask = useMemo(() => {
    const latest = new Map<string, number>();
    for (const event of events) {
      if (event.kind !== 'system' && event.id > (latest.get(event.task) ?? 0)) {
        latest.set(event.task, event.id);
      }
    }
    return latest;
  }, [events]);
  const timelineEvents = useMemo<ChatMessage[]>(() => {
    const { before } = archive;
    const replyTo = parseRozReplyEventId(hash);
    // Keep older cards with their surrounding turns, except for a directly linked card.
    const visibleEvents = before === null ? events : events.filter(event =>
      event.id >= before || hash === rozEventHash(event.id) || replyTo === event.id,
    );
    const rows: ChatMessage[] = visibleEvents.map((event) => ({
      type: 'assistant',
      timestamp: event.time,
      content: event.body,
      provider: event.provider ?? undefined,
      model: event.model && !isCliDefaultSentinel(event.model) ? event.model : undefined,
      hostEvent: {
        id: String(event.id),
        anchorId: rozEventAnchorId(event.id),
        authorLabel: displayName,
        data: event,
      },
    }));
    for (const turn of archive.turns) {
      rows.push({
        type: turn.role,
        timestamp: turn.time,
        content: turn.body,
        hostEvent: { id: String(turn.id), anchorId: `roz-message-${turn.id}`, data: null, revealed: String(turn.id) === revealedArchive },
      });
    }
    // Both feeds use the same durable entry ids (also ordered for migrated rows
    // whose original wall-clock timestamps were not retained).
    return rows.sort((a, b) => Number(a.hostEvent!.id) - Number(b.hostEvent!.id));
  }, [archive, events, hash, displayName, revealedArchive]);
  const pendingComposerTransform = useMemo(() => {
    const replyEventId = parseRozReplyEventId(hash || window.location.hash);
    if (replyEventId === null) {
      // A freshly started run may not have posted its first event yet.
      const task = state?.replyTask;
      if (typeof task?.id !== 'string' || typeof task.title !== 'string') return null;
      return { id: 'task:' + task.id, apply: (value: string) => replaceRozTaskReplyPrefix(value, task.id, task.title) };
    }
    const event = events.find((item) => item.id === replyEventId);
    if (!event || event.deleted || event.kind === 'system') return null;
    return {
      id: String(event.id),
      apply: (value: string) => replaceRozTaskReplyPrefix(value, event.id, event.title),
    };
  }, [events, hash, state]);
  const onComposerTransformApplied = useCallback(
    (id: string) => {
      navigate({ hash: id.startsWith('task:') ? '' : rozEventHash(id) }, { replace: true, state: null });
    },
    [navigate],
  );
  const renderTimelineEvent = useCallback<NonNullable<ChatHostExtension['renderTimelineEvent']>>(
    (message, { onFileOpen, quoteIntoComposer }) => {
      const event = message.hostEvent?.data as RozTaskEvent | undefined;
      if (!event) return null;
      if (event.kind === 'system') return (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm text-foreground">
          <strong data-quote-ignore="true">{t('consolidationTitle')}</strong>
          <div data-quote-body dir="auto"><MemoryDiff text={event.body} /></div>
          <NavLink data-quote-ignore="true" className="inline-block text-primary underline" to="/roz/settings">{t('consolidationReview')}</NavLink>
        </div>
      );
      return (
        <RozTaskEventCard
          chatVisible={chatVisible}
          event={event}
          collapsedByDefault={event.kind === 'progress' && event.id < (latestByTask.get(event.task) ?? 0)}
          onFileOpen={onFileOpen ? (filePath) => onFileOpen(filePath) : undefined}
          onReply={(eventId, title) =>
            quoteIntoComposer((value) => replaceRozTaskReplyPrefix(value, eventId, title))
          }
        />
      );
    },
    [chatVisible, latestByTask, t],
  );
  const effectiveExecution = useMemo<ChatExecutionOverride | undefined>(
    () => (execution ? { ...execution, displayTitle: displayName } : undefined),
    [execution, displayName],
  );
  const activeTimelineAnchorId = pendingComposerTransform?.id
    ? rozEventAnchorId(pendingComposerTransform.id)
    : (hash.replace(/^#/, '').trim() || null);
  const draftReference = useFollowupDraft();
  const extension = useMemo<ChatHostExtension>(
    () => ({
      execution: effectiveExecution,
      messageAction: message => <MessageFollowup message={message} />,
      draftReference,
      readingHistory: {
        key: `roz-main:${owner}`,
        loading: loading || !loaded,
        loadOlder: !failed && archive.before !== null ? loadOlder : undefined,
      },
      assistantAuthorLabel: displayName,
      historyControl: (failed || archive.before !== null) && (
        <div className="py-2 text-center text-sm">
          {failed && <span role="alert" className="mr-2">{t('common:messages.networkError')}</span>}
          <button type="button" className="text-primary underline" disabled={loading} onClick={() => loadOlder()}>
            {t(failed ? 'common:buttons.retry' : 'chat:session.messages.loadEarlier')}
          </button>
        </div>
      ),
      timelineEvents,
      // A hidden chat cannot load older history, but the host would still mark the anchor handled.
      timelineNavigationKey: key,
      activeTimelineAnchorId: chatVisible ? messageJump?.anchorId ?? activeTimelineAnchorId : null,
      messageJump,
      renderTimelineEvent,
      applyQuotePrefix: applyRozReplyPrefix,
      pendingComposerTransform: chatVisible ? quote ?? pendingComposerTransform : null,
      onComposerTransformApplied: quote ? clearQuote : onComposerTransformApplied,
    }),
    [
      activeTimelineAnchorId,
      key,
      messageJump,
      chatVisible,
      archive.before,
      owner,
      loaded,
      quote,
      clearQuote,
      failed,
      loading,
      loadOlder,
      t,
      displayName,
      draftReference,
      effectiveExecution,
      onComposerTransformApplied,
      pendingComposerTransform,
      renderTimelineEvent,
      timelineEvents,
    ],
  );
  return (
    <ChatHostExtensionContext.Provider value={extension}>
      {children}
      {progress !== null && createPortal(
        <div className="fixed end-3 top-[calc(4rem+env(safe-area-inset-top))] z-[101] flex max-w-[calc(100vw-1.5rem)] items-center gap-2 rounded-xl border border-border bg-card px-3 py-1 text-sm text-foreground shadow-lg">
          <span role="status" className="min-w-0 tabular-nums">
            {progress ? t('followupLocating', { page: progress }) : t('common:status.loading')}
          </span>
          <button type="button" className="min-h-10 shrink-0 px-2 font-medium text-teal-700 dark:text-teal-300" onClick={cancel}>
            {t('common:buttons.cancel')}
          </button>
          <button type="button" className="grid size-10 shrink-0 place-items-center rounded-lg hover:bg-muted"
            aria-label={t('common:buttons.close')} onClick={cancel}>
            <X size={16} />
          </button>
        </div>,
        document.body,
      )}
    </ChatHostExtensionContext.Provider>
  );
}

/** Rendered by project-workspace/ProjectMainRegion to host the Roz conversation, task list, and settings tabs. */
export function RozPage({
  mobileMenu,
  isMobile = false,
  activeTab = 'chat',
  onSelectChat,
  sessionState,
  children,
}: {
  mobileMenu?: ReactNode;
  isMobile?: boolean;
  activeTab?: string;
  onSelectChat?: () => void;
  sessionState?: RozSessionShellState;
  children: ReactNode;
}) {
  const { t } = useTranslation('roz');
  const location = useLocation();
  const navigate = useNavigate();
  const { openFileInEditor } = usePaletteOps();
  const overview = useRozOverview();
  const main = Boolean(useMatch(ROZ_CONVERSATION_PATH));
  const settings = Boolean(useMatch('/roz/settings'));
  // A cold Tasks or Settings visit has no binding yet. Keep its draft on the first open, but
  // still remount all session-scoped state when a real binding rotates.
  const [firstSession, setFirstSession] = useState(sessionState?.sessionId);
  if (!firstSession && sessionState?.sessionId) setFirstSession(sessionState.sessionId);
  const followupKey = sessionState?.sessionId === firstSession ? '' : sessionState?.sessionId;
  const ready = sessionState
    ? Boolean(sessionState.hasSession && sessionState.ready && sessionState.execution)
    : true;
  const wide = useSyncExternalStore(listenWidth, wideSnapshot, () => false);
  const connection = useOptionalWebSocket()?.connectionStatus;
  // WorkspaceMain portals its existing tabs into the sole Roz header.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  // Keep a native fallback for historical links and tasks outside the overview's first page.
  const [selection, setSelection] = useState<{ id: string; taskId?: string; pinned: boolean } | null>(null);
  const tasksById = useMemo(() => new Map(overview.sessionTasks.map(task => [task.id, task])),
    [overview.sessionTasks]);
  // Hand off a one-shot draft edit to the existing left composer without touching the URL.
  const [quote, setQuote] = useState<ChatHostExtension['pendingComposerTransform']>(null);
  const clearQuote = useCallback(() => setQuote(null), []);
  const { owner } = useMainPresence();
  const panelKey = 'roz:' + owner;
  const outputPath = readRozOutputPath(location.state);
  const outputLine = location.state?.rozOutputLine;
  const requestedSession = typeof location.state?.rozObserveSessionId === 'string' ? location.state.rozObserveSessionId : '';
  const chatVisible = main && ready && activeTab === 'chat';
  // Select Chat on arrival, not on every tab change while the hash stays in the URL.
  const lastNavigation = useRef<string>();
  useEffect(() => {
    if (lastNavigation.current === location.key) return;
    lastNavigation.current = location.key;
    if (!main || activeTab === 'chat') return;
    if (followupSourceId(location.search) || /^#roz-event-\d+$/.test(normalizeRozEventHash(location.hash))
      || parseRozReplyEventId(location.hash) !== null) {
      onSelectChat?.();
    }
  }, [activeTab, location.hash, location.key, location.search, main, onSelectChat]);

  const enabled = main && ready && wide && !isMobile;
  const visible = enabled && activeTab === 'chat';
  const followedTask = !selection?.pinned ? selection?.taskId : undefined;
  const currentTask = followedTask && tasksById.get(followedTask);
  const liveId = currentTask && activeRozSessionId(currentTask);
  const selected = visible ? liveId || selection?.id || null : null;
  const close = useCallback(() => {
    if (workspacePanels.get(panelKey)?.kind === 'task') workspacePanels.delete(panelKey);
    setSelection(null);
  }, [panelKey]);
  const observe = useCallback((id: string, source?: RozTask | 'dropdown') => {
    onSelectChat?.();
    // Only routes, historical links and the native dropdown need a reverse lookup.
    const task = source && source !== 'dropdown' ? source
      : overview.sessionTasks.find(item => item.latestSessionId === id || item.latestReviewSessionId === id);
    const pinned = source === 'dropdown' && (!task || activeRozSessionId(task) !== id);
    if (task) {
      workspacePanels.set(panelKey, {
        kind: 'task', taskId: task.id, role: task.latestReviewSessionId === id ? 'reviewer' : 'executor',
        pinnedSessionId: pinned ? id : undefined,
      });
    } else {
      // Historical event links may precede the overview. Resolve their role from the session.
      workspacePanels.delete(panelKey);
    }
    setSelection({ id, taskId: task?.id, pinned });
  }, [onSelectChat, overview.sessionTasks, panelKey]);
  const resolved = useCallback((task: RozTaskSessionContext | null) => {
    if (!task) return close();
    // A context refresh must never overwrite a manual lock or a newer editor selection.
    if (selection?.taskId) return;
    workspacePanels.set(panelKey, { kind: 'task', taskId: task.taskId, role: task.role ?? 'executor' });
    setSelection(current => current && { ...current, taskId: task.taskId });
  }, [close, panelKey, selection?.taskId]);

  if (selection && !visible) setSelection(null);
  const { findInspectorTask } = overview;
  // Resolve a historical link once when its task is outside the live page. Depend on the
  // missing id, not the overview snapshot: findInspectorTask itself publishes a snapshot.
  const missingTask = followedTask && !currentTask ? followedTask : null;
  useEffect(() => {
    if (!missingTask) return;
    const request = new AbortController();
    void findInspectorTask(missingTask, request.signal).then(task => {
      if (request.signal.aborted || !task) return;
      const id = activeRozSessionId(task);
      if (id) setSelection(current => current?.taskId === missingTask && !current.pinned && current.id !== id
        ? { ...current, id } : current);
    }).catch(() => { /* Keep the historical session available offline. */ });
    return () => request.abort();
  }, [findInspectorTask, missingTask]);

  // A missed status frame can also mean a new native session, not just missing tail rows.
  useRealtimePolling({
    enabled: visible && Boolean(followedTask),
    onRefresh: overview.refresh,
    connectedPollMs: 30_000,
    disconnectedPollMs: 5_000,
  });
  useEffect(() => {
    if (!visible || outputPath || requestedSession || selection) return;
    const saved = workspacePanels.get(panelKey);
    if (saved?.kind !== 'task') return;
    // Legacy records have no pin. Prefer today's live role, with the saved role as a fallback.
    const request = new AbortController();
    void findInspectorTask(saved.taskId, request.signal).then(task => {
      if (request.signal.aborted || task === undefined || workspacePanels.get(panelKey) !== saved) return;
      const id = task && (saved.pinnedSessionId || activeRozSessionId(task)
        || (saved.role === 'reviewer' ? task.latestReviewSessionId : task.latestSessionId));
      if (id) setSelection({ id, taskId: saved.taskId, pinned: Boolean(saved.pinnedSessionId) });
      else workspacePanels.delete(panelKey);
    }).catch(() => { /* Keep the selection for another visit when offline. */ });
    return () => request.abort();
  }, [visible, outputPath, requestedSession, selection, findInspectorTask, panelKey]);

  const host = useMemo(() => ({
    toolbar, unread: overview.unread, selected,
    observation: createTaskObservation(tasksById, selected, enabled ? observe : undefined),
    close, panelKey, explicitOpen: Boolean(outputPath || (enabled && requestedSession)),
  }), [toolbar, overview.unread, selected, tasksById, enabled, observe, close, panelKey, outputPath, requestedSession]);
  function quoteTask(task: RozTaskSessionContext) {
    const event = task.questionEvent ?? task.conversationEvent;
    setQuote({ id: 'inspector:' + task.taskId, apply: value => replaceRozTaskReplyPrefix(value, event ?? task.taskId, task.taskTitle) });
  }
  useEffect(() => {
    if (!main || !ready || (!outputPath && !requestedSession)) return;
    if (outputPath) {
      if (!selection && workspacePanels.get(panelKey)?.kind === 'task') workspacePanels.delete(panelKey);
      if (Number.isSafeInteger(outputLine) && outputLine > 0) openFileInEditor(outputPath, outputLine);
      else openFileInEditor(outputPath);
    } else if (enabled) {
      observe(requestedSession);
    }
    navigate(ROZ_CONVERSATION_PATH, { replace: true, state: null });
  }, [enabled, main, navigate, observe, openFileInEditor, outputPath, outputLine, panelKey, ready, requestedSession, selection]);

  const statusChips: Array<{ key: keyof typeof overview.groups | 'paused'; label: string; tone: string }> = [];
  if (overview.paused) {
    statusChips.push({
      key: 'paused',
      label: t('paused'),
      tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    });
  } else {
    if (overview.attentionCount > 0) {
      const waitingOnly = overview.groups.attention.every(task => taskDisplayStatus(task) === 'waiting');
      statusChips.push({
        key: 'attention',
        label: t(waitingOnly ? 'statusWaiting' : 'statusAttention', { count: overview.attentionCount }),
        tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      });
    }
    if (overview.activeCount > 0) {
      statusChips.push({
        key: 'active',
        label: t('statusActive', { count: overview.activeCount }),
        tone: 'border-border/80 bg-muted/60 text-foreground',
      });
    }
  }
  // On narrow phones even one status chip can push the rightmost action off the first row.
  const stackChips = statusChips.length > 1 || (statusChips.length > 0 && (overview.mainSessionRunning || connection === 'disconnected'));
  const showReadyHint =
    statusChips.length === 0 && !overview.mainSessionRunning && overview.activeCount === 0 && !overview.paused;

  const statusLayout = showReadyHint && connection !== 'disconnected'
    ? 'max-sm:hidden'
    : stackChips ? 'max-sm:order-last max-sm:basis-full' : 'max-[479px]:order-last max-[479px]:basis-full';

  return (
    <RozWorkspaceContext.Provider value={host}>
    <FollowupsProvider key={owner + ':' + followupKey} session={sessionState?.sessionId || ''}>
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      {/* The resizable sidebar can leave a desktop viewport with only a phone-sized header. */}
      <header className="pwa-header-safe flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b border-border/60 bg-background/95 px-2 py-2 backdrop-blur-sm [container-type:inline-size] max-sm:flex-wrap sm:px-4">
        <div className="contents sm:flex sm:min-w-24 sm:items-center sm:gap-2.5 md:min-w-12">
          {mobileMenu}
          <RozAvatar state={overview.visualState} size="sm" />
          <h1 title={overview.displayName} className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground max-sm:max-w-max max-sm:flex-1">
            {overview.displayName}
          </h1>
          <div className={`scrollbar-hide flex min-w-0 items-center gap-1 overflow-x-auto sm:gap-2 ${statusLayout}`}>
            {connection === 'disconnected' && (
              <span
                role="status"
                aria-label={t('common:status.chatConnectionLost')}
                title={t('common:status.chatConnectionLost')}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
              >
                <WifiOff aria-hidden="true" className="h-3 w-3 shrink-0" />
                <span className="hidden sm:inline">{t('common:status.reconnecting')}</span>
              </span>
            )}
            {overview.mainSessionRunning && (
              <span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85" />
                {t('replying')}
              </span>
            )}
            {statusChips.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1">
                {statusChips.map(chip => chip.key === 'paused' ? (
                  <NavLink key={chip.key} to="/roz/settings?section=execution" className={`rounded-full border px-2 py-0.5 text-[11px] ${chip.tone}`}>{chip.label}</NavLink>
                ) : (
                  <TaskGroupChip key={chip.key} tasks={overview.groups[chip.key]} label={chip.label} tone={chip.tone}
                    onReply={onSelectChat} />
                ))}
              </div>
            ) : showReadyHint && (
              <span className="hidden text-xs text-muted-foreground sm:inline">{t('ready')}</span>
            )}
          </div>
        </div>
        {main && <div ref={setToolbar} className="scrollbar-hide ms-auto min-w-8 overflow-x-auto max-sm:flex-1" />}
        <nav
          aria-label={overview.displayName}
          className={`flex max-w-[65%] shrink-0 items-center gap-0.5 overflow-x-auto rounded-xl border border-border/60 bg-muted/45 p-0.5 ${main ? '' : 'ms-auto'}`}
        >
          {([
            ['/roz', t('conversation'), MessageCircle],
            ['/roz/tasks', t('common:tabs.tasks'), ListChecks],
            ['/roz/settings', t('common:navigation.settings'), Settings2],
          ] as const).map(([url, label, Icon]) => {
            const taskBadgeCount =
              url === '/roz/tasks'
                ? overview.attentionCount > 0
                  ? overview.attentionCount
                  : overview.activeCount
                : 0;
            const taskBadgeIsAttention = url === '/roz/tasks' && overview.attentionCount > 0;
            return (
              <NavLink
                end={url === '/roz'}
                key={url}
                to={url}
                title={label}
                onClick={url === '/roz' ? onSelectChat : undefined}
                className={({ isActive }) =>
                  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs transition-all focus-visible:outline-offset-[-2px] [@container(min-width:40rem)]:px-3 [@container(min-width:40rem)]:text-sm ' +
                  (isActive
                    ? 'bg-background font-semibold text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                <Icon aria-hidden="true" size={14} />
                <span className="sr-only [@container(min-width:40rem)]:not-sr-only">{label}</span>
                {url === '/roz' && !main && overview.mainSessionRunning && (
                  <span
                    role="img"
                    aria-label={t('replying')}
                    title={t('replying')}
                    className="size-1.5 shrink-0 rounded-full bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85"
                  />
                )}
                {url === '/roz' && overview.unread && !overview.paused && <RozMessageDot />}
                {taskBadgeCount > 0 && (
                  <span
                    className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none ${
                      taskBadgeIsAttention
                        ? 'bg-amber-500/15 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {taskBadgeCount > 9 ? '9+' : taskBadgeCount}
                  </span>
                )}
              </NavLink>
            );
          })}
        </nav>
        <FollowupsPanel onContinue={() => {
          if (!main) navigate(ROZ_CONVERSATION_PATH);
          onSelectChat?.();
        }} />
      </header>
      {overview.paused && !settings && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b border-amber-500/25 bg-amber-500/[0.08] px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200 sm:px-4"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <PauseCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="[overflow-wrap:anywhere]">{t('pausedBanner')}</span>
          </span>
          <NavLink to="/roz/settings?section=execution" className="shrink-0 font-medium underline underline-offset-2">
            {t('manageSettings')}
          </NavLink>
        </div>
      )}
      {main && <ActiveTaskStrip tasks={overview.stripTasks} />}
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
              <RozChatHostBridge
                key={sessionState.sessionId}
                chatVisible={chatVisible}
                displayName={overview.displayName}
                quote={quote}
                clearQuote={clearQuote}
                sessionId={sessionState.sessionId}
                execution={sessionState.execution}
              >
                <div className={ready ? 'h-full' : 'hidden'}>{children}</div>
              </RozChatHostBridge>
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
                    <span aria-hidden="true" className="relative grid h-14 w-14 place-items-center rounded-full bg-teal-600/10 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300">
                      <span className="absolute inset-0 rounded-full border-2 border-teal-600/15 border-t-teal-600/75 motion-safe:animate-[spin_1.6s_linear_infinite] dark:border-teal-400/15 dark:border-t-teal-400/75" />
                      <RozRobotIcon className="h-6 w-6" />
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
      {selected && <SessionInspector sessionId={selected} tasks={overview.sessionTasks}
        onSelectSession={id => observe(id, 'dropdown')} onClose={close} onQuote={quoteTask} onResolved={resolved} />}
      </div>
      {!main &&
        (settings ? (
          <RozSettings />
        ) : (
          <RozTasksView />
        ))}
    </main>
    </FollowupsProvider>
    </RozWorkspaceContext.Provider>
  );
}
