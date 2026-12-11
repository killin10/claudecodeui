import { Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleHelp, FileText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import { Link, useLocation } from 'react-router-dom';
import remarkGfm from 'remark-gfm';

import {
  assistantEventHash,
  assistantEventLink,
  assistantSessionLink,
  assistantTaskLink,
} from '@/modules/personal-agent/utils/assistantNavigation';
import { useAssistantWorkspace } from '@/modules/personal-agent/context/AssistantWorkspaceContext';
import { TaskExecutionLabel } from '@/modules/personal-agent/TaskExecutionLabel';
import { copyTextToClipboard } from '@/shared/utils';
import type { AgentOutputFile, AgentTaskEvent, AgentTaskEventKind } from '@shared/personal-agent';

const ASSISTANT_REPLY_PREFIX_PATTERN = /^\[[^\n]*?\]\(\/assistant(?:#assistant-event-\d+|\/tasks\/[^)\s]+)\)\s*/;

type EventVisualStyle = {
  icon: typeof CheckCircle2;
  labelKey: string;
  card: string;
  badge: string;
  replyButton: string;
};

const EVENT_STYLES: Record<AgentTaskEventKind, EventVisualStyle> = {
  question: {
    icon: CircleHelp,
    labelKey: 'assistant:eventQuestion',
    card: 'border-amber-500/35 bg-amber-500/[0.06] dark:border-amber-400/30 dark:bg-amber-400/[0.06]',
    badge: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200',
    replyButton: 'rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-amber-700 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400',
  },
  delivery: {
    icon: CheckCircle2,
    labelKey: 'assistant:eventDelivery',
    card: 'border-emerald-500/30 bg-emerald-500/[0.05] dark:border-emerald-400/25 dark:bg-emerald-400/[0.05]',
    badge: 'bg-emerald-500/15 text-emerald-800 dark:bg-emerald-400/20 dark:text-emerald-200',
    replyButton: 'rounded-lg border border-border/80 bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent',
  },
  issue: {
    icon: AlertTriangle,
    labelKey: 'assistant:eventIssue',
    card: 'border-destructive/35 bg-destructive/[0.05]',
    badge: 'bg-destructive/15 text-destructive',
    replyButton: 'rounded-lg border border-destructive/30 bg-background/80 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10',
  },
  progress: {
    icon: Activity,
    labelKey: 'assistant:eventProgress',
    card: 'border-border/70 bg-muted/35',
    badge: 'bg-muted text-muted-foreground',
    replyButton: 'text-xs text-primary hover:underline',
  },
};

/** Builds the markdown reference prefix inserted when replying to an assistant task event. Used by `AssistantPage`. */
export function formatAssistantTaskReplyPrefix(id: number | string, title: string): string {
  const label = title.replace(/[\r\n]/g, ' ').replace(/\]/g, '］');
  return `[${label}](${typeof id === 'number' ? assistantEventLink(id) : assistantTaskLink(id)}) `;
}

/** Replaces any existing assistant-event reply prefix at the start of composer text. Used by `AssistantPage`. */
export function replaceAssistantTaskReplyPrefix(value: string, id: number | string, title: string): string {
  return formatAssistantTaskReplyPrefix(id, title) + value.replace(ASSISTANT_REPLY_PREFIX_PATTERN, '');
}

// Compare whole directories, never a partial name such as /repo/src and /repo/src-old.
function displayFilePaths(files: AgentOutputFile[]): string[] {
  const paths = files.map(file => file.path);
  const first = paths[0];
  const separator = first.startsWith('/') ? '/' : '\\';
  if (paths.length === 1) {
    const parts = first.split(separator);
    return [parts.length > 4 ? parts.slice(-3).join(separator) : first];
  }
  const directories = first.split(separator).slice(0, -1);
  while (directories.length) {
    const prefix = directories.join(separator) + separator;
    // Keep the root visible when the files have no directory in common.
    if (prefix === separator) break;
    if (paths.every(path => path.startsWith(prefix))) return paths.map(path => path.slice(prefix.length));
    directories.pop();
  }
  return paths;
}

function DeliveredFiles({ files, onFileOpen }: {
  files: AgentOutputFile[];
  onFileOpen?: (path: string) => void;
}) {
  const { t } = useTranslation();
  // Disclosure belongs to this event, independent of its directly visible artifacts.
  const [expanded, setExpanded] = useState(false);
  const created = files.filter(file => file.change === 'created').length;
  const modified = files.length - created;
  const counts = [
    created > 0 && t('assistant:createdFilesCount', { count: created }),
    modified > 0 && t('assistant:modifiedFilesCount', { count: modified }),
  ].filter(Boolean).join(' / ');
  const summary = `${t('assistant:changedFilesCount', { count: files.length })} · ${counts}`;
  const labels = expanded ? displayFilePaths(files) : [];
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div className="min-w-0 space-y-1 text-xs">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
        className="flex max-w-full items-center gap-1 rounded-md px-1.5 py-1 font-medium hover:bg-accent">
        <Chevron aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate" title={summary}>{summary}</span>
      </button>
      {expanded && (
        <ul className="max-h-64 space-y-1 overflow-y-auto">
          {files.map((file, i) => (
            <li key={file.path} className="flex items-center gap-2 rounded-md border border-border/50 bg-background/60 px-2 py-1">
              <span className="shrink-0 rounded bg-muted px-1.5 text-[11px] font-medium text-muted-foreground">
                {t('assistant:' + file.change)}
              </span>
              <button type="button" title={file.path} onClick={() => onFileOpen?.(file.path)}
                className="min-w-0 flex-1 truncate text-start text-primary underline">
                {labels[i]}
              </button>
              <button type="button" onClick={() => void copyTextToClipboard(file.path)}
                className="shrink-0 text-muted-foreground hover:text-foreground">
                {t('common:fileOperations.copyPath')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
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
  const inspector = useAssistantWorkspace();
  const observed = Boolean(event.sessionId && inspector?.selected === event.sessionId);
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorHash = assistantEventHash(event.id);
  const style = EVENT_STYLES[event.kind] ?? EVENT_STYLES.progress;
  const KindIcon = style.icon;

  useEffect(() => {
    if (location.hash !== anchorHash) return;
    cardRef.current?.scrollIntoView?.({ block: 'center' });
  }, [location.hash, location.key, anchorHash]);

  return (
    <div ref={cardRef} className={`space-y-2.5 rounded-xl border px-3.5 py-3 text-sm transition-colors ${style.card} ${observed ? 'ring-1 ring-primary' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${style.badge}`}>
          <KindIcon aria-hidden="true" className="h-3 w-3" />
          {t(style.labelKey)}
        </span>
        {event.deleted ? (
          <span className="font-medium text-muted-foreground">
            {event.title} · {t('assistant:deletedTask')}
          </span>
        ) : (
          <Link to={assistantTaskLink(event.task)} className="font-medium text-foreground hover:underline">
            {event.title}
          </Link>
        )}
        <div className="ms-auto min-w-0 max-w-full"><TaskExecutionLabel provider={event.provider} model={event.model} /></div>
      </div>
      <div className="prose prose-sm max-w-none overflow-x-auto break-words leading-relaxed text-foreground/95 dark:prose-invert [&_p]:whitespace-pre-line">
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['img']}>
          {event.body}
        </ReactMarkdown>
      </div>
      {event.artifacts.length > 0 && (
        <div className="space-y-1.5">
          {event.artifacts.map((artifact) => (
            <div key={artifact.id} className="rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5">
              {artifact.path && onFileOpen ? (
                <button
                  type="button"
                  className="flex w-full items-start gap-2 text-start text-primary hover:underline"
                  onClick={() => onFileOpen(artifact.path!)}
                >
                  <FileText aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{artifact.title}</span>
                    <code className="block break-all text-xs text-muted-foreground">{artifact.path}</code>
                  </span>
                </button>
              ) : (
                !event.deleted && (
                  <Link
                    to={assistantTaskLink(event.task, artifact.id)}
                    className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline"
                  >
                    <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                    {artifact.title}
                  </Link>
                )
              )}
            </div>
          ))}
        </div>
      )}
      {Boolean(event.filesReported) && !event.files?.length && !event.artifacts.length && (
        <span className="text-xs text-muted-foreground">{t('assistant:noDeliveredFiles')}</span>
      )}
      {event.files && event.files.length > 0 && (
        <DeliveredFiles key={event.id} files={event.files} onFileOpen={onFileOpen} />
      )}
      {!event.deleted && (
        <div className="flex flex-wrap items-center gap-3 pt-0.5">
          <button
            type="button"
            className={`transition-colors ${style.replyButton}`}
            onClick={() => onReply(event.id, event.title)}
          >
            {t('assistant:reply')}
          </button>
          {event.sessionId && inspector?.observe && <button type="button" aria-pressed={observed}
            className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium text-primary hover:bg-accent"
            onClick={() => inspector.observe?.(event.sessionId!)}>{t(observed ? 'assistant:observing' : 'assistant:observe')}</button>}
          {event.sessionId && <Link className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium hover:bg-accent" to={assistantSessionLink(event.sessionId)}>
            {t(inspector?.observe ? 'assistant:fullPage' : 'assistant:openSession')}
          </Link>}
        </div>
      )}
    </div>
  );
}
