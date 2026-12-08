import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';

import { copyTextToClipboard } from '@/shared/utils';
import type { AgentTaskEvent } from '@shared/personal-agent';

const ASSISTANT_REPLY_PREFIX_PATTERN = /^\[[^\n]*?\]\(\/assistant#assistant-event-\d+\)\s*/;

/** Builds the markdown reference prefix inserted when replying to an assistant task event. Used by `AssistantPage`. */
export function formatAssistantTaskReplyPrefix(id: number, title: string): string {
  const label = title.replace(/[\r\n]/g, ' ').replace(/\]/g, '］');
  return `[${label}](/assistant#assistant-event-${id}) `;
}

/** Replaces any existing assistant-event reply prefix at the start of composer text. Used by `AssistantPage`. */
export function replaceAssistantTaskReplyPrefix(value: string, id: number, title: string): string {
  return formatAssistantTaskReplyPrefix(id, title) + value.replace(ASSISTANT_REPLY_PREFIX_PATTERN, '');
}

type AssistantTaskEventCardProps = {
  event: AgentTaskEvent;
  onFileOpen?: (filePath: string) => void;
  onReply: (id: number, title: string) => void;
};

/**
 * Renders one personal-agent task update card (progress, question, delivery,
 * issue) inside the embedded chat timeline. Used by `AssistantPage` via
 * `ChatHostExtensionContext`.
 */
export function AssistantTaskEventCard({
  event,
  onFileOpen,
  onReply,
}: AssistantTaskEventCardProps) {
  const { t } = useTranslation('chat');
  const location = useLocation();
  const cardRef = useRef<HTMLDivElement>(null);
  const anchor = `assistant-event-${event.id}`;

  useEffect(() => {
    if (location.hash !== `#${anchor}`) return;
    cardRef.current?.scrollIntoView?.({ block: 'center' });
  }, [location.hash, location.key, anchor]);

  return (
    <div ref={cardRef} className="space-y-2 border-s-2 border-primary/40 ps-3 text-sm">
      {event.deleted ? (
        <span className="font-medium text-muted-foreground">
          {event.title} · {t('assistant:deletedTask')}
        </span>
      ) : (
        <Link to={'/assistant/tasks/' + event.task} className="font-medium text-muted-foreground hover:underline">
          {event.title}
        </Link>
      )}
      <p className="whitespace-pre-wrap break-words">{event.body}</p>
      {event.artifacts.map((artifact) => (
        <div key={artifact.id}>
          {artifact.path && onFileOpen ? (
            <button
              type="button"
              className="text-start text-primary underline"
              onClick={() => onFileOpen(artifact.path!)}
            >
              {artifact.title}
              <code className="block break-all text-xs">{artifact.path}</code>
            </button>
          ) : (
            !event.deleted && (
              <Link to={'/assistant/tasks/' + event.task + '#artifact-' + artifact.id}>{artifact.title}</Link>
            )
          )}
        </div>
      ))}
      {Boolean(event.filesReported) && !event.files?.length && !event.artifacts.length && (
        <span className="text-xs text-muted-foreground">{t('assistant:noDeliveredFiles')}</span>
      )}
      {event.files?.map((file) => (
        <div key={file.path} className="flex flex-wrap items-center gap-2">
          <span>{t('assistant:' + file.change)}</span>
          <button
            type="button"
            className="break-all text-start text-primary underline"
            onClick={() => onFileOpen?.(file.path)}
          >
            {file.path}
          </button>
          <button type="button" onClick={() => void copyTextToClipboard(file.path)}>
            {t('common:fileOperations.copyPath')}
          </button>
        </div>
      ))}
      {!event.deleted && (
        <button
          type="button"
          className="text-xs text-primary hover:underline"
          onClick={() => onReply(event.id, event.title)}
        >
          {t('assistant:reply')}
        </button>
      )}
    </div>
  );
}
