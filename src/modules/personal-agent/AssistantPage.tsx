import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import { NavLink, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { Bot, CircleAlert, ListChecks, MessageCircle, Settings2 } from 'lucide-react';

import { ChatHostExtensionContext } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import type { ChatExecutionOverride, ChatHostExtension, ChatMessage } from '@/shared/types';
import { AssistantSettings } from '@/modules/personal-agent/AssistantSettings';
import {
  AssistantTaskEventCard,
  replaceAssistantTaskReplyPrefix,
} from '@/modules/personal-agent/AssistantTaskEventCard';
import { AssistantTasksView } from '@/modules/personal-agent/AssistantTasksView';
import { useTaskEvents } from '@/modules/personal-agent/hooks/useTaskEvents';
import {
  ASSISTANT_CONVERSATION_PATH,
  assistantEventAnchorId,
  assistantEventHash,
  parseAssistantReplyEventId,
  readAssistantOutputPath,
} from '@/modules/personal-agent/utils/assistantNavigation';
import type { AgentTaskEvent } from '@shared/personal-agent';

type AssistantSessionShellState = {
  hasSession: boolean;
  ready: boolean;
  error: string;
  execution?: ChatExecutionOverride;
  retry: () => void;
};

function AssistantChatHostBridge({
  execution,
  children,
}: {
  execution?: ChatExecutionOverride;
  children: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const { hash } = useLocation();
  const navigate = useNavigate();
  const events = useTaskEvents(Boolean(execution));
  const timelineEvents = useMemo<ChatMessage[]>(
    () =>
      events.map((event) => ({
        type: 'assistant',
        timestamp: event.time,
        content: event.body,
        model: event.model ?? undefined,
        hostEvent: {
          id: String(event.id),
          anchorId: assistantEventAnchorId(event.id),
          authorLabel: t('assistant:title'),
          data: event,
        },
      })),
    [events, t],
  );
  const pendingComposerTransform = useMemo(() => {
    const replyEventId = parseAssistantReplyEventId(hash || window.location.hash);
    if (replyEventId === null) return null;
    const event = events.find((item) => item.id === replyEventId);
    if (!event || event.deleted) return null;
    return {
      id: String(event.id),
      apply: (value: string) => replaceAssistantTaskReplyPrefix(value, event.id, event.title),
    };
  }, [events, hash]);
  const onComposerTransformApplied = useCallback(
    (id: string) => {
      navigate({ hash: assistantEventHash(id) }, { replace: true });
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
    () => (execution ? { ...execution, displayTitle: execution.displayTitle ?? t('assistant:title') } : undefined),
    [execution, t],
  );
  const extension = useMemo<ChatHostExtension>(
    () => ({
      execution: effectiveExecution,
      timelineEvents,
      renderTimelineEvent,
      pendingComposerTransform,
      onComposerTransformApplied,
    }),
    [effectiveExecution, onComposerTransformApplied, pendingComposerTransform, renderTimelineEvent, timelineEvents],
  );
  return <ChatHostExtensionContext.Provider value={extension}>{children}</ChatHostExtensionContext.Provider>;
}

/** Rendered by project-workspace/ProjectMainRegion to host the assistant conversation, task list, and settings tabs. */
export function AssistantPage({
  mobileMenu,
  sessionState,
  children,
}: {
  mobileMenu?: ReactNode;
  sessionState?: AssistantSessionShellState;
  children: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const location = useLocation();
  const navigate = useNavigate();
  const { openFileInEditor } = usePaletteOps();
  const main = Boolean(useMatch(ASSISTANT_CONVERSATION_PATH));
  const settings = Boolean(useMatch('/assistant/settings'));
  const ready = sessionState
    ? Boolean(sessionState.hasSession && sessionState.ready && sessionState.execution)
    : true;
  const outputPath = readAssistantOutputPath(location.state);

  useEffect(() => {
    if (!main || !ready || !outputPath) return;
    openFileInEditor(outputPath);
    navigate(ASSISTANT_CONVERSATION_PATH, { replace: true, state: null });
  }, [main, navigate, openFileInEditor, outputPath, ready]);
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="pwa-header-safe flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm sm:px-4 sm:py-2">
        <div className="flex min-w-0 items-center gap-2">
          {mobileMenu}
          <Bot aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h1 title={t('title')} className="truncate text-sm font-medium">{t('title')}</h1>
        </div>
        <nav aria-label={t('title')} className="flex max-w-[65%] shrink-0 items-center gap-0.5 overflow-x-auto sm:gap-1">
          {([
            ['/assistant', t('conversation'), MessageCircle],
            ['/assistant/tasks', t('common:tabs.tasks'), ListChecks],
            ['/assistant/settings', t('common:navigation.settings'), Settings2],
          ] as const).map(([url, label, Icon]) => (
            <NavLink
              end={url === '/assistant'}
              key={url}
              to={url}
              className={({ isActive }) =>
                'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-sm focus-visible:outline-offset-[-2px] sm:px-3 ' +
                (isActive ? 'bg-muted font-semibold' : 'text-muted-foreground hover:bg-accent hover:text-foreground')
              }
            >
              <Icon aria-hidden="true" size={15} className="hidden sm:block" />
              {label}
            </NavLink>
          ))}
        </nav>
      </header>
      <div className={main ? 'min-h-0 flex-1' : 'hidden'}>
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
              <AssistantChatHostBridge execution={sessionState.execution}>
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
                    <span aria-hidden="true" className="relative grid h-14 w-14 place-items-center rounded-full bg-primary/5 text-primary">
                      <span className="absolute inset-0 rounded-full border-2 border-primary/10 border-t-primary/70 motion-safe:animate-[spin_1.6s_linear_infinite]" />
                      <Bot className="h-6 w-6" strokeWidth={1.6} />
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
  );
}
