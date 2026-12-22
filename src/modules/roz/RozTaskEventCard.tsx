import { Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, CircleHelp } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';

import { ArtifactReader } from '@/modules/roz/ArtifactReader';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import {
  normalizeRozEventHash,
  rozEventHash,
  rozEventLink,
  rozSessionLink,
  rozTaskLink,
} from '@/modules/roz/utils/rozNavigation';
import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { applyRozReplyPrefix, copyTextToClipboard, formatDateTime24, highlightTranscriptTarget } from '@/shared/utils';
import type { RozOutputFile, RozTaskEvent, RozTaskEventKind } from '@shared/roz';

type EventVisualStyle = {
  icon: typeof CheckCircle2;
  labelKey: string;
  card: string;
  badge: string;
  replyButton: string;
};

const EVENT_STYLES: Record<RozTaskEventKind, EventVisualStyle> = {
  question: {
    icon: CircleHelp,
    labelKey: 'roz:eventQuestion',
    card: 'border-amber-500/35 bg-amber-500/[0.06] dark:border-amber-400/30 dark:bg-amber-400/[0.06]',
    badge: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200',
    replyButton: 'rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-amber-700 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400',
  },
  delivery: {
    icon: CheckCircle2,
    labelKey: 'roz:eventDelivery',
    card: 'border-emerald-500/30 bg-emerald-500/[0.05] dark:border-emerald-400/25 dark:bg-emerald-400/[0.05]',
    badge: 'bg-emerald-500/15 text-emerald-800 dark:bg-emerald-400/20 dark:text-emerald-200',
    replyButton: 'rounded-lg border border-border/80 bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent',
  },
  issue: {
    icon: AlertTriangle,
    labelKey: 'roz:eventIssue',
    card: 'border-destructive/35 bg-destructive/[0.05]',
    badge: 'bg-destructive/15 text-destructive',
    replyButton: 'rounded-lg border border-destructive/30 bg-background/80 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10',
  },
  progress: {
    icon: Activity,
    labelKey: 'roz:eventProgress',
    card: 'border-border/70 bg-muted/35',
    badge: 'bg-muted text-foreground/80',
    replyButton: 'text-xs text-primary hover:underline',
  },
};

/** Builds the markdown reference prefix inserted when replying to a Roz task event. Used by `RozPage`. */
export function formatRozTaskReplyPrefix(id: number | string, title: string): string {
  const label = title.replace(/[\r\n]/g, ' ').replace(/\]/g, '］');
  return `[${label}](${typeof id === 'number' ? rozEventLink(id) : rozTaskLink(id)}) `;
}

/** Replaces any existing task event reply prefix at the start of composer text. Used by `RozPage`. */
export function replaceRozTaskReplyPrefix(value: string, id: number | string, title: string): string {
  return applyRozReplyPrefix(value, formatRozTaskReplyPrefix(id, title));
}

// Compare whole directories, never a partial name such as /repo/src and /repo/src-old.
function displayFilePaths(files: RozOutputFile[]): string[] {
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
  files: RozOutputFile[];
  onFileOpen?: (path: string) => void;
}) {
  const { t } = useTranslation();
  // Disclosure belongs to this event, independent of its directly visible artifacts.
  const [expanded, setExpanded] = useState(false);
  const created = files.filter(file => file.change === 'created').length;
  const modified = files.length - created;
  const counts = [
    created > 0 && t('roz:createdFilesCount', { count: created }),
    modified > 0 && t('roz:modifiedFilesCount', { count: modified }),
  ].filter(Boolean).join(' / ');
  const summary = `${t('roz:changedFilesCount', { count: files.length })} · ${counts}`;
  const labels = expanded ? displayFilePaths(files) : [];
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div data-quote-ignore="true" className="min-w-0 space-y-1 text-xs">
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
                {t('roz:' + file.change)}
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

function EventTime({ time }: { time: number }) {
  const { i18n } = useTranslation();
  const date = new Date(time);
  const today = date.toDateString() === new Date().toDateString();
  const label = formatDateTime24(date, i18n.language, {
    ...(!today && { month: 'numeric', day: 'numeric' }),
    hour: '2-digit', minute: '2-digit',
  });
  return (
    <time dateTime={date.toISOString()} title={formatDateTime24(date, i18n.language)}
      className="relative z-10 shrink-0 whitespace-nowrap text-xs tabular-nums text-foreground/75">
      {label}
    </time>
  );
}

const PREVIEW_HEIGHT = 360;

function EventBody({ event, targeted }: { event: RozTaskEvent; targeted: boolean }) {
  const { t } = useTranslation('roz');
  const location = useLocation();
  const content = useRef<HTMLDivElement>(null);
  // The rendered height depends on wrapping, code and tables, not character count.
  const [overflows, setOverflows] = useState(false);
  const long = event.kind === 'delivery' && overflows;
  // An explicit collapse lasts until a new quoted jump needs the whole passage.
  const [choice, setChoice] = useState<{ open: boolean; key: string }>();
  const quoted = targeted && typeof location.state?.rozQuote === 'string';
  const expanded = quoted && choice?.key !== location.key ? true : Boolean(choice?.open);
  const clipped = long && !expanded;

  useLayoutEffect(() => {
    const node = content.current;
    if (!node || event.kind !== 'delivery') return;
    const measure = () => setOverflows(node.scrollHeight > PREVIEW_HEIGHT);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [event.kind, event.body]);

  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <div className="min-w-0">
      <div data-quote-body
        data-quote-prefix={!event.deleted && event.kind !== 'system' ? formatRozTaskReplyPrefix(event.id, event.title) : undefined}
        onFocusCapture={() => { if (clipped) setChoice({ open: true, key: location.key }); }}
        style={clipped ? {
          maxHeight: PREVIEW_HEIGHT, overflow: 'clip',
          maskImage: 'linear-gradient(black calc(100% - 48px), transparent)',
        } : undefined}>
        <div ref={content}><TaskMarkdown>{event.body}</TaskMarkdown></div>
      </div>
      {long && (
        <button type="button" data-quote-ignore="true" aria-expanded={expanded}
          className="mx-auto flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium text-primary hover:bg-accent"
          onClick={() => setChoice({ open: !expanded, key: location.key })}>
          {t(expanded ? 'collapseDelivery' : 'expandDelivery')}
          <Chevron aria-hidden="true" size={14} />
        </button>
      )}
    </div>
  );
}

type RozTaskEventCardProps = {
  collapsedByDefault?: boolean;
  event: RozTaskEvent;
  onFileOpen?: (filePath: string) => void;
  onReply: (id: number, title: string) => void;
};

/**
 * Renders one roz task update card (progress, question, delivery,
 * issue) inside the embedded chat timeline. Used by `RozPage` via
 * `ChatHostExtensionContext`.
 */
export function RozTaskEventCard({
  event,
  collapsedByDefault = false,
  onFileOpen,
  onReply,
}: RozTaskEventCardProps) {
  const { t } = useTranslation('chat');
  const location = useLocation();
  const inspector = useRozWorkspace();
  // A notification keeps its original full-page link, but inspection follows the task.
  const target = inspector?.activeSessions?.get(event.task) || event.sessionId;
  const observed = Boolean(target && inspector?.selected === target);
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorHash = rozEventHash(event.id);
  const style = event.kind === 'system' ? EVENT_STYLES.progress : EVENT_STYLES[event.kind];
  const KindIcon = style.icon;

  const targeted = normalizeRozEventHash(location.hash) === anchorHash;
  const collapsible = collapsedByDefault && event.kind === 'progress';
  // A manual close overrides only this visit; another jump to the same hash must reopen the card.
  const [disclosure, setDisclosure] = useState<{ open: boolean; key: string }>();
  const anchored = targeted && disclosure?.key !== location.key;
  const collapsed = collapsible && !anchored && !disclosure?.open;

  useEffect(() => {
    if (!targeted || collapsed) return;
    const card = cardRef.current;
    if (!card) return;
    // Cross the lazy rows first: their height corrections interrupt a long
    // smooth scroll. Center the passage once the new viewport has mounted.
    card.scrollIntoView?.({ block: 'center' });
    const quote = location.state?.rozQuote;
    if (typeof quote !== 'string') return;
    const timer = setTimeout(() => highlightTranscriptTarget(card, quote), 150);
    return () => clearTimeout(timer);
  }, [targeted, collapsed, location.key, location.state]);

  const cardClass = `min-w-0 max-w-full rounded-xl border text-sm transition-colors ${style.card} ${observed ? 'ring-1 ring-primary' : ''}`;
  const badge = (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${style.badge}`}>
      <KindIcon aria-hidden="true" className="h-3 w-3" />
      {t(style.labelKey)}
    </span>
  );
  if (collapsed) {
    return (
      <div ref={cardRef} data-quote-ignore="true" className={cardClass}>
        <button type="button" aria-expanded={false} onClick={() => setDisclosure({ open: true, key: location.key })}
          className="flex w-full items-center gap-1.5 rounded-xl px-2 py-2 text-start hover:bg-accent sm:gap-2 sm:px-3.5">
          {badge}
          <span className="min-w-0 max-w-[30%] flex-1 truncate font-medium text-foreground">{event.title}</span>
          <span className="min-w-0 flex-[1.5] truncate text-xs text-foreground/80">{event.body.trimStart().split(/\r?\n/, 1)[0]}</span>
          <EventTime time={event.time} />
          <span className="sr-only">{t('roz:expandProgress')}</span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div ref={cardRef} className={`space-y-2 px-3.5 py-3 ${cardClass}`}>
      <div data-quote-ignore="true" className="relative flex flex-wrap items-center gap-2">
        {badge}
        {event.deleted ? (
          <span className="font-medium text-muted-foreground">
            {event.title} · {t('roz:deletedTask')}
          </span>
        ) : (
          <Link to={rozTaskLink(event.task)} className="relative z-10 min-w-0 break-words font-medium text-foreground hover:underline">
            {event.title}
          </Link>
        )}
        <div className="ms-auto min-w-0 max-w-full"><TaskExecutionLabel provider={event.provider} model={event.model} /></div>
        <EventTime time={event.time} />
        {collapsible && (
          <button type="button" aria-expanded={true} aria-label={t('roz:collapseProgress')}
            onClick={() => setDisclosure({ open: false, key: location.key })}
            className="rounded p-1 after:absolute after:inset-0 hover:bg-accent">
            <ChevronDown aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>
      <EventBody key={event.id} event={event} targeted={targeted} />
      {event.artifacts.length > 0 && (
        <div data-quote-ignore="true" className="min-w-0 space-y-1.5">
          {event.artifacts.map(artifact => (
            <ArtifactReader key={artifact.id} artifact={artifact} taskId={event.task}
              deleted={event.deleted} onFileOpen={onFileOpen} />
          ))}
        </div>
      )}
      {Boolean(event.filesReported) && !event.files?.length && !event.artifacts.length && (
        <span data-quote-ignore="true" className="text-xs text-muted-foreground">{t('roz:noDeliveredFiles')}</span>
      )}
      {event.files && event.files.length > 0 && (
        <DeliveredFiles key={event.id} files={event.files} onFileOpen={onFileOpen} />
      )}
      {!event.deleted && (
        <div data-quote-ignore="true" className="flex flex-wrap items-center gap-3 pt-0.5">
          <button
            type="button"
            className={`transition-colors ${style.replyButton}`}
            onClick={() => onReply(event.id, event.title)}
          >
            {t('roz:reply')}
          </button>
          {target && inspector?.observe && <button type="button" aria-pressed={observed}
            className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium text-primary hover:bg-accent"
            onClick={() => inspector.observe?.(target)}>{t(observed ? 'roz:observing' : 'roz:observe')}</button>}
          {event.sessionId && <Link className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium hover:bg-accent" to={rozSessionLink(event.sessionId)}>
            {t(inspector?.observe ? 'roz:fullPage' : 'roz:openSession')}
          </Link>}
        </div>
      )}
    </div>
  );
}
