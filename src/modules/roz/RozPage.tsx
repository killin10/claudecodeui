import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { CircleAlert, PanelsTopLeft, ListChecks, MessageCircle, PauseCircle, Settings2, WifiOff, X } from 'lucide-react';

import '@/modules/roz/sideChat.css';
import { useThreads } from '@/modules/roz/context/ThreadContext';
import { ThreadProvider } from '@/modules/roz/ThreadControls';
import { ArchivedThread, ThreadSource } from '@/modules/roz/ThreadHistory';
import { ChatHostExtensionContext } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import type { ChatExecutionOverride, ChatHostExtension, ChatHostNotification, ChatMessage, RozChoiceDraft } from '@/shared/types';
import { api, readApiJson } from '@/shared/api';
import { WORKSPACE_SPLIT_MEDIA } from '@/shared/constants';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import { applyRozReplyPrefix, createRozMessageReply, isCliDefaultSentinel } from '@/shared/utils';
import { workspacePanels } from '@/modules/roz/utils/workspacePanels';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { activeRozSessionId, createTaskObservation, RozWorkspaceContext } from '@/modules/roz/context/RozWorkspaceContext';
import { SessionInspector } from '@/modules/roz/SessionInspector';
import { NeedsInput } from '@/modules/roz/NeedsInput';
import { TaskGroupChip } from '@/modules/roz/TaskGroupChip';
import { ChatChoices } from '@/modules/roz/ChatChoices';
import { useMessageReply, useReplyDrafts } from '@/modules/roz/hooks/useMessageReply';
import { FollowupsPanel, FollowupsProvider } from '@/modules/roz/FollowupsPanel';
import { useFollowupNavigation } from '@/modules/roz/hooks/useFollowupNavigation';
import { useFollowupDraft } from '@/modules/roz/hooks/useFollowupDraft';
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
import { useDeliveryReply } from '@/modules/roz/hooks/useDeliveryReply';
import { useTaskEvents } from '@/modules/roz/hooks/useTaskEvents';
import {
  ROZ_CONVERSATION_PATH,
  followupSourceId,
  normalizeRozEventHash,
  rozEventAnchorId,
  rozEventHash,
  parseRozReplyEventId,
  reviewHandoffKey,
  readRozOutputPath,
} from '@/modules/roz/utils/rozNavigation';
import { parseChatChoices, rozChoiceSuffix, taskDisplayStatus } from '@shared/roz';
import type { Followup, RozArchivedMainPage, RozDetail, RozTask, RozTaskEvent, RozTaskSessionContext, RozThreadDetail } from '@shared/roz';

const wideSnapshot = () => window.matchMedia(WORKSPACE_SPLIT_MEDIA).matches;
function listenWidth(listener: () => void) {
  const media = window.matchMedia(WORKSPACE_SPLIT_MEDIA);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

// Markdown selects a task even before there is a native session to pin or restore.
type InspectorSelection =
  | { id: string; taskId?: string; pinned: boolean }
  | { id: null; taskId: string; pinned: false; detail?: RozTask; failure?: 'deleted' | 'error' };

type RozSessionShellState = {
  thread?: RozThreadDetail;
  threadId?: string;
  sessionId: string;
  hasSession: boolean;
  ready: boolean;
  error: string;
  execution?: ChatExecutionOverride;
  retry: () => void;
};

function taskNotification(event: RozTaskEvent, latestId?: number): ChatHostNotification | undefined {
  if (event.deleted || event.kind === 'system') return undefined;
  if (event.kind === 'issue') return 'error';
  // Superseded questions still belong in the batch, but no longer need a reply.
  if (event.kind === 'question' && (event.answered || event.id !== latestId ||
      (event.interaction && event.interaction.status !== 'pending'))) return 'progress';
  return event.kind;
}

/** RozPage keeps one in-memory draft per logical conversation, never shared between owners or bindings. */
function useChatChoices(scope: string) {
  const drafts = useRef(new Map<string, { key: string; draft: RozChoiceDraft }>());
  return useCallback((session: string, tail: RozArchivedMainPage['tail'], accepted: number, ready: boolean):
    NonNullable<ChatHostExtension['renderAssistantBody']> => (content, reply) => {
    const parsed = parseChatChoices(content);
    if (!parsed) return;
    const { body, choices } = parsed;
    const suffix = rozChoiceSuffix(content);
    if (!reply || !ready || accepted > (tail?.id ?? 0) || (tail && tail.suffix !== suffix)) return { body };
    const key = JSON.stringify([session, reply.message.id, suffix]);
    const saved = drafts.current.get(scope);
    return { body, after: <ChatChoices key={key} choices={choices} reply={reply}
      target={createRozMessageReply(session, reply.message, body)}
      saved={saved?.key === key ? saved.draft : undefined} save={draft => drafts.current.set(scope, { key, draft })} /> };
  }, [scope]);
}

function readFeedback(key: string) {
  try {
    const row = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (row && typeof row.id === 'string' && typeof row.title === 'string' && typeof row.feedback === 'string'
      && Number.isFinite(row.time) && Date.now() - row.time <= 600_000) {
      return { id: 'task:' + row.id, apply: (value: string) => replaceRozTaskReplyPrefix(value, row.id, row.title, row.feedback) };
    }
  } catch { /* No draft if storage is unavailable. */ }
  return null;
}

function RozChatHostBridge({
  choices,
  replies,
  chatVisible,
  displayName,
  sessionId,
  execution,
  quote,
  clearQuote,
  children,
}: {
  choices: ReturnType<typeof useChatChoices>;
  replies: ReturnType<typeof useReplyDrafts>;
  chatVisible: boolean;
  displayName: string;
  sessionId: string;
  execution?: ChatExecutionOverride;
  quote: ChatHostExtension['pendingComposerTransform'];
  clearQuote: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('roz');
  const { key, search, hash: locationHash, state } = useLocation();
  const hash = normalizeRozEventHash(locationHash || window.location.hash);
  const navigate = useNavigate();
  const { owner, acknowledge, cursors } = useMainPresence();
  const { thread, threadId, obscured, busy: threadBusy } = useThreads()!;
  const cursor = cursors?.get(threadId ?? '');
  const history = useArchivedMainTurns(sessionId, threadId);
  const { events, loaded, through, refreshQuestions, syncing } = useTaskEvents(Boolean(execution), threadId, cursor?.latest, history.accepted);
  const { sendStep, sending, error: stepError, dismiss } = useDeliveryReply(sessionId, refreshQuestions, history.refreshHistory);
  const unreadThrough = cursor && cursor.read < cursor.latest && through === cursor.latest ? through : 0;
  const onBottom = useCallback(() => {
    if (unreadThrough && chatVisible && !obscured) acknowledge?.(threadId ?? '', unreadThrough);
  }, [acknowledge, threadId, unreadThrough, chatVisible, obscured]);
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
        notification: taskNotification(event, latestByTask.get(event.task)),
        authorLabel: displayName,
        data: event,
      },
    }));
    for (const turn of archive.turns) {
      rows.push({
        type: turn.role,
        timestamp: turn.time,
        content: turn.body,
        ...(turn.reply && { hostReference: { rozMessageReply: turn.reply } }),
        hostEvent: { id: String(turn.id), anchorId: `roz-message-${turn.id}`, data: null, revealed: String(turn.id) === revealedArchive },
      });
    }
    // Both feeds use the same durable entry ids (also ordered for migrated rows
    // whose original wall-clock timestamps were not retained).
    return rows.sort((a, b) => Number(a.hostEvent!.id) - Number(b.hostEvent!.id));
  }, [archive, events, hash, displayName, latestByTask, revealedArchive]);
  const handoff = reviewHandoffKey(owner, threadId, state?.reviewToken);
  const pendingComposerTransform = useMemo(() => {
    // Keep the one-shot draft until the visible, writable composer actually applies it.
    if (handoff) return readFeedback(handoff);
    const replyEventId = parseRozReplyEventId(hash || window.location.hash);
    if (replyEventId === null) {
      // A freshly started run may not have posted its first event yet.
      const task = state?.replyTask;
      if (typeof task?.id !== 'string' || typeof task.title !== 'string') return null;
      return { id: 'task:' + task.id, apply: (value: string) => replaceRozTaskReplyPrefix(value, task.id, task.title, task.feedback) };
    }
    const event = events.find((item) => item.id === replyEventId);
    if (!event || event.deleted || event.kind === 'system') return null;
    return {
      id: String(event.id),
      apply: (value: string) => replaceRozTaskReplyPrefix(value, event.id, event.title),
    };
  }, [events, hash, state, handoff]);
  const onComposerTransformApplied = useCallback(
    (id: string) => {
      if (handoff) {
        try { localStorage.removeItem(handoff); } catch { /* Still discard the history token. */ }
      }
      navigate({ search, hash: id.startsWith('task:') ? '' : rozEventHash(id) }, { replace: true, state: null });
    },
    [navigate, search, handoff],
  );
  const renderTimelineEvent = useCallback<NonNullable<ChatHostExtension['renderTimelineEvent']>>(
    (message, { onFileOpen, quoteIntoComposer, sendText, busy, reloadHistory }) => {
      const event = message.hostEvent?.data as RozTaskEvent | undefined;
      if (!event) return null;
      if (event.kind === 'system') return (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm text-foreground">
          <strong data-quote-ignore="true">{t('consolidationTitle')}</strong>
          <div data-quote-body dir="auto"><MemoryDiff text={event.body} /></div>
          {!event.body.includes('\ndiff --git ') &&
            <p data-quote-ignore="true" className="text-xs text-muted-foreground">{t('legacyDiffPreview')}</p>}
          <NavLink data-quote-ignore="true" className="inline-block text-primary underline" to={'/roz/settings?consolidation=' + event.id}>{t('consolidationReview')}</NavLink>
        </div>
      );
      const actionable = event.nextSteps?.length && latestByTask.get(event.task) === event.id &&
        event.id > history.accepted && !thread?.archivedAt && !!execution;
      const stepBusy = busy || threadBusy || !sendText || !chatVisible || obscured || syncing || !loaded || loading || failed ||
        !!sending || !!quote || !!pendingComposerTransform || (cursor && through !== cursor.latest);
      return (
        <RozTaskEventCard
          onNextStep={actionable ? text => {
            if (!stepBusy && sendText && event.nextSteps?.includes(text)) void sendStep(event, text, sendText, reloadHistory);
          } : undefined}
          stepBusy={stepBusy}
          sendingStep={sending === event.id}
          chatVisible={chatVisible}
          event={event}
          onRefresh={refreshQuestions}
          syncing={syncing}
          collapsedByDefault={event.kind === 'progress' && event.id < (latestByTask.get(event.task) ?? 0)}
          onFileOpen={onFileOpen ? (filePath) => onFileOpen(filePath) : undefined}
          onReply={(eventId, title, feedback) =>
            quoteIntoComposer((value) => replaceRozTaskReplyPrefix(value, eventId, title, feedback))
          }
        />
      );
    },
    [chatVisible, latestByTask, refreshQuestions, syncing, t, history.accepted, thread?.archivedAt, execution,
      obscured, threadBusy, loaded, loading, failed, sending, quote, pendingComposerTransform, cursor, through, sendStep],
  );
  const effectiveExecution = useMemo<ChatExecutionOverride | undefined>(
    () => (execution ? { ...execution, displayTitle: displayName } : undefined),
    [execution, displayName],
  );
  const activeTimelineAnchorId = pendingComposerTransform?.id
    ? rozEventAnchorId(pendingComposerTransform.id)
    : (hash.replace(/^#/, '').trim() || null);
  const followup = useFollowupDraft();
  const { messageAction, messageHeader, draftReference, restoreReference } = useMessageReply(
    sessionId, displayName, replies, archive.native, threadId ? undefined : followup,
  );
  const extension = useMemo<ChatHostExtension>(
    () => ({
      execution: effectiveExecution,
      renderAssistantBody: effectiveExecution && choices(sessionId, archive.tail, history.accepted, chatVisible && !loading && !failed),
      messageAction,
      messageHeader,
      restoreReference,
      // Drafts and ↑ recall follow the conversation, not the current provider binding.
      draftScope: owner ? `roz:${owner}:${threadId ?? 'main'}` : undefined,
      draftReference,
      readingHistory: {
        key: threadId ? 'roz:' + owner + ':' + threadId : 'roz-main:' + owner,
        onBottom: unreadThrough && !failed && !messageJump ? onBottom : undefined,
        loading: loading || !loaded,
        loadOlder: !failed && archive.before !== null ? loadOlder : undefined,
      },
      assistantAuthorLabel: displayName,
      transcriptHeader: thread?.source && chatVisible && <ThreadSource thread={thread} />,
      historyControl: (failed || archive.before !== null) && (
        <div className="py-2 text-center text-sm">
          {failed && <span role="alert" className="mr-2">{t('common:messages.networkError')}</span>}
          <button type="button" className="text-primary underline" disabled={loading} onClick={() => loadOlder()}>
            {t(failed ? 'common:buttons.retry' : 'chat:session.messages.loadEarlier')}
          </button>
        </div>
      ),
      timelineEvents,
      timelineEventCursor: loaded ? events.at(-1)?.id ?? 0 : undefined,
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
      archive.tail,
      history.accepted,
      sessionId,
      choices,
      owner,
      thread,
      threadId,
      onBottom,
      unreadThrough,
      events,
      loaded,
      quote,
      clearQuote,
      failed,
      loading,
      loadOlder,
      t,
      displayName,
      messageAction,
      messageHeader,
      restoreReference,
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
      {chatVisible && stepError && (
        <div role="alert" className="absolute inset-x-3 top-3 z-30 mx-auto flex w-fit max-w-[95%] items-center gap-2 rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow">
          {t(stepError)}
          <button type="button" aria-label={t('common:buttons.close')} onClick={dismiss}><X size={16} /></button>
        </div>
      )}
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
  const threadId = sessionState?.threadId;
  const thread = sessionState?.thread;
  const archived = !!thread?.archivedAt;
  const { owner, needsInput } = useMainPresence();
  // Main's unsent Follow-up remains frozen while other conversations own the composer.
  const savedReference = useState<Followup>();
  const [referenceOwner, setReferenceOwner] = useState(owner);
  if (owner !== referenceOwner) {
    setReferenceOwner(owner);
    savedReference[1](undefined);
  }
  const ready = sessionState
    ? Boolean(sessionState.hasSession && sessionState.ready && sessionState.execution)
    : true;
  const wide = useSyncExternalStore(listenWidth, wideSnapshot, () => false);
  const connection = useOptionalWebSocket()?.connectionStatus;
  // WorkspaceMain portals its existing tabs into the sole Roz header.
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  // Keep a native fallback for historical links and tasks outside the overview's first page.
  const [selection, setSelection] = useState<InspectorSelection | null>(null);
  // Keep the review next to the conversation, not inside a clipped timeline row.
  const [reviewSlot, setReviewSlot] = useState<HTMLElement | null>(null);
  // Only one event can own the review pane, mutually exclusive with session inspection.
  const [reviewId, setReviewId] = useState<string>();
  const tasksById = useMemo(() => new Map(overview.inspectorTasks.map(task => [task.id, task])),
    [overview.inspectorTasks]);
  // Hand off a one-shot draft edit to the existing left composer without touching the URL.
  const [quote, setQuote] = useState<ChatHostExtension['pendingComposerTransform']>(null);
  const clearQuote = useCallback(() => setQuote(null), []);
  const panelKey = 'roz:' + owner + (threadId ? ':' + threadId : '');
  // Selection and pending quotes may not follow a different owner or conversation.
  const sessionId = sessionState?.sessionId;
  const replies = useReplyDrafts(panelKey);
  const choices = useChatChoices(panelKey);
  const [panel, setPanel] = useState({ key: panelKey, sessionId, generation: 0 });
  if (panel.key !== panelKey) {
    setPanel({ key: panelKey, sessionId, generation: 0 });
    setSelection(null);
    setReviewId(undefined);
    setQuote(null);
  } else if (sessionId && panel.sessionId !== sessionId) {
    // The first binding belongs to the already visible panel. Remount only for
    // a real rotation, ignoring any transient gap between two native sessions.
    setPanel({ key: panelKey, sessionId, generation: panel.sessionId ? panel.generation + 1 : 0 });
  }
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
    if (location.state?.replyTask || location.state?.reviewToken || new URLSearchParams(location.search).has('message') || followupSourceId(location.search) || /^#roz-event-\d+$/.test(normalizeRozEventHash(location.hash))
      || parseRozReplyEventId(location.hash) !== null) {
      onSelectChat?.();
    }
  }, [activeTab, location.hash, location.key, location.search, location.state, main, onSelectChat]);

  const enabled = main && (ready || archived) && wide && !isMobile;
  const visible = enabled && activeTab === 'chat';
  const followedTask = !selection?.pinned ? selection?.taskId : undefined;
  const linked = selection?.id === null ? selection : null;
  const currentTask = followedTask ? tasksById.get(followedTask) : undefined;
  const task = currentTask ?? linked?.detail;
  // Drop the one-off snapshot once the live list takes over. If the row later
  // disappears, recheck it rather than reviving stale details or a past failure.
  if (linked && currentTask && (linked.detail || linked.failure)) {
    setSelection({ id: null, taskId: linked.taskId, pinned: false });
  }
  const liveId = task && activeRozSessionId(task);
  const selected = visible ? liveId || selection?.id || null : null;
  // Keep an open editor concealed for the whole selection, including a sessionless task.
  const panelId = visible ? selected ?? linked?.taskId ?? null : null;
  function inspectMarkdownTask(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element && event.target.closest('a[data-markdown-route]');
    // React portals (e.g. an artifact reader) are not part of the conversation body.
    if (!link || !event.currentTarget.contains(link)) return;
    const taskId = /^\/(?:roz|assistant)\/tasks\/([\w-]+)$/.exec(link.getAttribute('data-markdown-route') ?? '')?.[1];
    if (!taskId) return;
    event.preventDefault();
    setReviewId(undefined);
    setSelection({ id: null, taskId, pinned: false });
    // Don't restore placeholders (including deleted tasks) on the next visit.
    workspacePanels.delete(panelKey);
  }
  const close = useCallback(() => {
    if (workspacePanels.get(panelKey)?.kind === 'task') workspacePanels.delete(panelKey);
    setSelection(null);
  }, [panelKey]);
  const observe = useCallback((id: string, source?: RozTask) => {
    onSelectChat?.();
    setReviewId(undefined);
    const task = source ?? overview.inspectorTasks.find(item => item.latestSessionId === id || item.latestReviewSessionId === id);
    // The inspector can pick a non-live role. Routes and historical links still follow the live session.
    const pinned = Boolean(source && activeRozSessionId(source) !== id);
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
  }, [onSelectChat, overview.inspectorTasks, panelKey]);
  const resolved = useCallback((task: RozTaskSessionContext | null) => {
    if (!task) {
      // The task link still has a details entry when its transcript is unavailable.
      if (!linked) close();
      return;
    }
    // A context refresh must never overwrite a manual lock or a newer editor selection.
    if (linked ? workspacePanels.get(panelKey) : selection?.taskId) return;
    workspacePanels.set(panelKey, { kind: 'task', taskId: task.taskId, role: task.role ?? 'executor' });
    if (!linked) setSelection(current => current && { ...current, taskId: task.taskId });
  }, [close, linked, panelKey, selection?.taskId]);

  if (selection && !visible) setSelection(null);
  if (reviewId && !visible) setReviewId(undefined);
  const { findInspectorTask } = overview;
  // Resolve a historical link once when its task is outside the live page. Depend on the
  // missing id, not the overview snapshot: findInspectorTask itself publishes a snapshot.
  const missingTask = !linked && followedTask && !currentTask ? followedTask : null;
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

  // A fresh link can beat the overview, or refer to a task beyond its first page.
  // Cancel the lookup if the overview catches up or a different panel wins.
  useEffect(() => {
    if (!linked || currentTask || linked.detail || linked.failure) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(taskId: string) {
      const response = await api.roz.taskDetail(taskId, { signal });
      const detail = response.status === 404 ? null : await readApiJson<RozDetail>(response);
      const task = detail?.task;
      return task?.id === taskId && !task.deletion ? { detail: task } : { failure: 'deleted' as const };
    }
    void load(linked.taskId).catch(() => ({ failure: 'error' as const })).then(result => {
      if (!signal.aborted) setSelection(current => current === linked ? { ...linked, ...result } : current);
    });
    return () => controller.abort();
  }, [linked, currentTask]);

  // A missed status frame can also mean a new native session, not just missing tail rows.
  useRealtimePolling({
    enabled: visible && Boolean(followedTask),
    onRefresh: overview.refresh,
    onEvent(event) {
      if (linked && !currentTask && event.kind === 'roz_task_deleted' && event.taskId === linked.taskId) {
        workspacePanels.delete(panelKey);
        setSelection({ id: null, taskId: linked.taskId, pinned: false, failure: 'deleted' });
      }
    },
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
    toolbar, unread: overview.unread, selected: panelId,
    fillReview: chatVisible && !archived ? (id: string, title: string, feedback: string) =>
      setQuote({ id: 'review:' + id, apply: value => replaceRozTaskReplyPrefix(value, id, title, feedback) }) : undefined,
    review: visible ? { slot: reviewSlot, id: reviewId, select: (id?: string) => {
      if (id) close();
      setReviewId(id);
    } } : undefined,
    observation: createTaskObservation(tasksById, selected, enabled ? observe : undefined),
    close, panelKey, explicitOpen: Boolean(outputPath || (enabled && requestedSession)),
  }), [toolbar, reviewSlot, reviewId, visible, chatVisible, archived, overview.unread, panelId, selected, tasksById, enabled, observe, close, panelKey, outputPath, requestedSession]);
  function quoteTask(task: RozTaskSessionContext, origin: RozTask) {
    const event = task.questionEvent ?? task.conversationEvent;
    if ((origin.originThreadId ?? undefined) !== threadId) {
      const target = origin.originUrl ?? '/roz';
      navigate(event ? target + '#roz-reply-' + event : target, {
        state: event ? undefined : { replyTask: { id: task.taskId, title: task.taskTitle } },
      });
      return;
    }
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
    navigate({ pathname: ROZ_CONVERSATION_PATH, search: location.search, hash: location.hash }, { replace: true, state: null });
  }, [enabled, main, location.search, location.hash, navigate, observe, openFileInEditor, outputPath, outputLine, panelKey, ready, requestedSession, selection]);

  // Presence already includes the waiting tasks on this page. Only add other issues.
  const issues = overview.groups.attention.filter(task => taskDisplayStatus(task) !== 'waiting').length;
  const attentionCount = issues + overview.pendingCount;
  const statusChips: Array<{ key: keyof typeof overview.groups | 'paused'; label: string; tone: string }> = [];
  if (overview.paused) {
    statusChips.push({
      key: 'paused',
      label: t('paused'),
      tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    });
  } else {
    if (attentionCount > 0) {
      statusChips.push({
        key: 'attention',
        label: t(issues ? 'statusAttention' : 'statusWaiting', { count: attentionCount }),
        tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      });
    }
    if (overview.runningCount > 0) {
      statusChips.push({
        key: 'active',
        label: t('statusActive', { count: overview.runningCount }),
        tone: 'border-border/80 bg-muted/60 text-foreground',
      });
    }
  }
  const showReadyHint =
    statusChips.length === 0 && !overview.mainSessionRunning && overview.activeCount === 0 && !overview.paused;

  const conversationUrl = main && threadId ? '/roz?thread=' + encodeURIComponent(threadId) : ROZ_CONVERSATION_PATH;
  statusChips.reverse();
  const extraWaiting = (issues || overview.paused) && overview.pendingCount
    ? t('statusWaiting', { count: overview.pendingCount }) : '';
  const statusLabel = [...statusChips.map(chip => chip.label), extraWaiting].filter(Boolean).join(' · ');
  return (
    <RozWorkspaceContext.Provider value={host}>
    <FollowupsProvider key={panelKey + ':' + panel.generation} session={sessionId || ''}
      saved={threadId === undefined ? savedReference : undefined}>
    <ThreadProvider thread={thread} threadId={threadId} retry={sessionState?.retry} onSelectChat={onSelectChat}
      tasks={[...overview.groups.attention, ...overview.groups.active]}>
    {(switcher, select) => <main className="roz-page flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="roz-header pwa-header-safe flex shrink-0 flex-nowrap items-center gap-1 whitespace-nowrap border-b border-border/60 bg-background/95 px-2 py-2 sm:px-4">
          {mobileMenu}
          <div className="roz-brand flex shrink-0 items-center gap-2">
          <span className="roz-brand-avatar"><RozAvatar state={overview.visualState} size="sm" /></span>
          <h1 title={overview.displayName} className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground max-sm:max-w-max max-sm:flex-1">
            <Link to="/roz" title={t('threadMain')} className="block truncate rounded hover:underline focus-visible:outline-offset-[-2px]"
              onClick={event => {
                if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                select(undefined);
              }}>{overview.displayName}</Link>
          </h1>
          <span aria-hidden="true" className="text-muted-foreground/60">/</span>
          </div>
          {switcher}
          <div className="roz-running scrollbar-hide flex items-center gap-1 overflow-x-auto sm:gap-2">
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
                ) : overview.groups[chip.key].length !== (chip.key === 'attention' ? attentionCount : overview.runningCount) ? (
                  <NavLink key={chip.key} to={'/roz/tasks?view=' + chip.key}
                    className={'rounded-full border px-2 py-1 text-[11px] ' + chip.tone}>{chip.label}</NavLink>
                ) : (
                  <TaskGroupChip key={chip.key} tasks={overview.groups[chip.key]} label={chip.label} tone={chip.tone}
                    onReply={onSelectChat} />
                ))}
                {extraWaiting && <span className="text-[11px] text-amber-700 dark:text-amber-300">{extraWaiting}</span>}
              </div>
            ) : showReadyHint && (
              <span className="hidden text-xs text-muted-foreground sm:inline">{t('ready')}</span>
            )}
          </div>
        <div className="ms-auto" />
        {main && !archived && <details className="relative shrink-0 [&:has(>div:empty)]:hidden">
          <summary className="grid size-7 cursor-pointer list-none place-items-center rounded-lg text-muted-foreground hover:bg-muted"
            aria-label={t('common:tabs.views')} title={t('common:tabs.views')}><PanelsTopLeft size={15} /></summary>
          <div ref={setToolbar} className="absolute end-0 top-full z-40 max-w-[45cqw] overflow-x-auto rounded-xl border bg-card p-1 shadow-lg"
            onClick={event => { if ((event.target as Element).closest('button')) event.currentTarget.closest('details')?.removeAttribute('open'); }} />
        </details>}
        <FollowupsPanel onContinue={() => {
          replies.select();
          if (!main) navigate(ROZ_CONVERSATION_PATH);
          onSelectChat?.();
        }} />
        <nav
          aria-label={overview.displayName}
          className="flex shrink-0 items-center gap-0.5 rounded-xl border border-border/60 bg-muted/45 p-0.5"
        >
          {([
            ['/roz', t('conversation'), MessageCircle],
            ['/roz/tasks', t('common:tabs.tasks'), ListChecks],
            ['/roz/settings', t('common:navigation.settings'), Settings2],
          ] as const).map(([url, label, Icon]) => {
            return (
              <NavLink
                end={url === '/roz'}
                key={url}
                to={url === '/roz' ? conversationUrl : url}
                title={url === '/roz/tasks' && statusLabel ? label + ' · ' + statusLabel : label}
                aria-description={url === '/roz/tasks' ? statusLabel : undefined}
                onClick={url === '/roz' ? onSelectChat : undefined}
                className={({ isActive }) =>
                  'relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs transition-all focus-visible:outline-offset-[-2px] [@container(min-width:48rem)]:px-3 [@container(min-width:48rem)]:text-sm ' +
                  (isActive
                    ? 'bg-background font-semibold text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground')
                }
              >
                <Icon aria-hidden="true" size={14} />
                <span className="sr-only [@container(min-width:48rem)]:not-sr-only">{label}</span>
                {url === '/roz' && !main && overview.mainSessionRunning && (
                  <span
                    role="img"
                    aria-label={t('replying')}
                    title={t('replying')}
                    className="size-1.5 shrink-0 rounded-full bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85"
                  />
                )}
                {url === '/roz' && overview.unread && <RozMessageDot />}
                {url === '/roz/tasks' && overview.runningCount > 0 &&
                  <span className="roz-running-dot size-1.5 shrink-0 rounded-full bg-teal-600 dark:bg-teal-400" />}
                {url === '/roz/tasks' && overview.pendingCount > 0 && (
                  <span aria-hidden="true" className="roz-task-badge items-center justify-center rounded-full font-semibold leading-none">
                    {overview.pendingCount > 9 ? '9+' : overview.pendingCount}
                  </span>
                )}
              </NavLink>
            );
          })}
        </nav>
      </header>
      {main && !archived && <NeedsInput items={needsInput} />}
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
      <div className={main ? 'flex min-h-0 min-w-0 flex-1' : 'hidden'}>
      <div className="relative min-h-0 min-w-0 flex-1" onClickCapture={visible ? inspectMarkdownTask : undefined}>
        {thread && archived ? <ArchivedThread key={thread.id} thread={thread} author={overview.displayName} /> : sessionState ? (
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
                key={panelKey + ':' + sessionState.sessionId}
                replies={replies}
                choices={choices}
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
      {reviewId && <aside ref={setReviewSlot} data-quote-ignore="true" className="flex w-[54%] min-w-0 flex-col border-s bg-card empty:hidden" />}
      {panelId && <SessionInspector sessionId={selected} tasks={overview.inspectorTasks}
        linkedTask={linked ? { id: linked.taskId, task, failure: linked.failure } : undefined}
        onSelectSession={observe} onClose={close} onQuote={archived ? undefined : quoteTask} onResolved={resolved} />}
      </div>
      {!main &&
        (settings ? (
          <RozSettings />
        ) : (
          <RozTasksView />
        ))}
    </main>}
    </ThreadProvider>
    </FollowupsProvider>
    </RozWorkspaceContext.Provider>
  );
}
