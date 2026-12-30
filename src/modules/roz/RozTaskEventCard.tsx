import { Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, CircleHelp, CircleMinus, MessageSquareText, Reply } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';

import { TextReplyButton } from '@/modules/roz/ChoiceForm';
import { rozDeliveryReplyPrefix } from '@shared/roz';
import { ArtifactReader } from '@/modules/roz/ArtifactReader';
import { WaitBadge, WaitTimeoutActions } from '@/modules/roz/WaitOnce';
import { TaskQuestion } from '@/modules/roz/TaskQuestion';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import {
  normalizeRozEventHash,
  rozEventHash,
  rozSessionLink,
  rozTaskLink,
} from '@/modules/roz/utils/rozNavigation';
import { useThreads } from '@/modules/roz/context/ThreadContext';
import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { applyRozReplyPrefix, copyTextToClipboard, formatDateTime24, highlightTranscriptTarget, stripRozReplyPrefix } from '@/shared/utils';
import type { RozOutputFile, RozTaskEvent, RozTaskEventKind } from '@shared/roz';

type EventVisualStyle = {
  icon: typeof CheckCircle2;
  labelKey: string;
  card: string;
  badge: string;
  replyButton: string;
};

const SECONDARY_REPLY = 'rounded-lg border border-border bg-background/80 px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-accent';

const EVENT_STYLES: Record<RozTaskEventKind, EventVisualStyle> = {
  question: {
    icon: CircleHelp,
    labelKey: 'roz:eventQuestion',
    card: 'border-s-amber-500/70 dark:border-s-amber-400/60',
    badge: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200',
    replyButton: 'rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-amber-700 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400',
  },
  delivery: {
    icon: CheckCircle2,
    labelKey: 'roz:eventDelivery',
    card: 'border-s-emerald-500/70 dark:border-s-emerald-400/60',
    badge: 'bg-emerald-500/15 text-emerald-800 dark:bg-emerald-400/20 dark:text-emerald-200',
    replyButton: 'rounded-lg bg-foreground px-3 py-1.5 text-xs font-medium text-background hover:opacity-90',
  },
  issue: {
    icon: AlertTriangle,
    labelKey: 'roz:eventIssue',
    card: 'border-s-destructive/70',
    badge: 'bg-destructive/15 text-destructive',
    replyButton: 'rounded-lg border border-destructive/30 bg-background/80 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10',
  },
  progress: {
    icon: Activity,
    labelKey: 'roz:eventProgress',
    card: 'border-s-muted-foreground/40',
    badge: 'bg-muted text-foreground/80',
    replyButton: 'text-xs text-primary hover:underline',
  },
};

const QUESTION_LABELS = {
  answered: 'roz:choiceReplied',
  approved: 'roz:choiceApproved',
  rejected: 'roz:choiceRejected',
  expired: 'roz:choiceExpired',
  verified: 'roz:choiceVerified',
  cancelled: 'roz:cancelled',
} as const;

/** Builds the markdown reference prefix inserted when replying to a Roz task event. Used by `RozPage`. */
export function formatRozTaskReplyPrefix(id: number | string, title: string): string {
  if (typeof id === 'number') return rozDeliveryReplyPrefix(id, title);
  const label = title.replace(/[\r\n]/g, ' ').replace(/\]/g, '］');
  return `[${label}](${rozTaskLink(id)}) `;
}

/** Replaces any existing task event reply prefix at the start of composer text. Used by `RozPage`. */
export function replaceRozTaskReplyPrefix(value: string, id: number | string, title: string, feedback?: string): string {
  const prefix = formatRozTaskReplyPrefix(id, title);
  if (typeof feedback !== 'string' || !feedback) return applyRozReplyPrefix(value, prefix);
  const body = stripRozReplyPrefix(value);
  return [prefix.trimEnd(), body, body.includes(feedback) ? '' : feedback].filter(Boolean).join('\n\n');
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
              {file.unavailable ? <span className="min-w-0 flex-1 text-muted-foreground">
                <span title={file.path} className="block truncate">{labels[i]}</span>
                {t('roz:worktreeRemoved')}
              </span> : <button type="button" title={file.path} onClick={() => onFileOpen?.(file.path)}
                className="min-w-0 flex-1 truncate text-start text-primary underline">
                {labels[i]}
              </button>}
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

// Ordinary progress still previews its first line. The review status is a separate Markdown block.
function progressPreview(body: string) {
  const [first, ...rest] = body.trimStart().split(/\r?\n/);
  const status = /^\*\*(.+ \d+\/\d+)\*\*$/.exec(first);
  if (!status) return first;
  const conclusion = rest.find(line => line.trim())?.trim()
    .replace(/^(?:#{1,6}|[-*+])\s+/, '').replace(/\*\*|\x60/g, '');
  return conclusion ? status[1] + ' · ' + conclusion : status[1];
}

const PREVIEW_HEIGHT = 360;

function EventBody({ event, targeted }: { event: RozTaskEvent; targeted: boolean }) {
  const { t } = useTranslation('roz');
  const location = useLocation();
  const content = useRef<HTMLDivElement>(null);
  // The rendered height depends on wrapping, code and tables, not character count.
  const [overflows, setOverflows] = useState(false);
  // Only fold a separable draft. A standalone or embedded question must never disappear under the fade.
  const prompt = event.kind === 'question' && event.question && event.body.endsWith('\n\n' + event.question)
    ? event.question : '';
  const sideChat = useThreads()?.threadId;
  const foldable = (!sideChat && event.kind === 'delivery') || Boolean(prompt);
  const long = foldable && overflows;
  // An explicit collapse lasts until a new quoted jump needs the whole passage.
  const [choice, setChoice] = useState<{ open: boolean; key: string }>();
  const quoted = targeted && typeof location.state?.rozQuote === 'string';
  const expanded = quoted && choice?.key !== location.key ? true : Boolean(choice?.open);
  const clipped = long && !expanded;

  useLayoutEffect(() => {
    const node = content.current;
    if (!node || !foldable) return;
    const measure = () => setOverflows(node.scrollHeight > PREVIEW_HEIGHT);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [foldable, event.body]);

  const Chevron = expanded ? ChevronUp : ChevronDown;
  const mask = clipped ? {
    maxHeight: PREVIEW_HEIGHT, overflow: 'clip',
    maskImage: 'linear-gradient(black calc(100% - 48px), transparent)',
  } : undefined;
  return (
    <div className="min-w-0">
      <div data-quote-body
        data-quote-prefix={!event.deleted && event.kind !== 'system' ? formatRozTaskReplyPrefix(event.id, event.title) : undefined}
        onFocusCapture={() => { if (clipped) setChoice({ open: true, key: location.key }); }}
        style={prompt ? undefined : mask}>
        <div ref={content} style={prompt ? mask : undefined}>
          <TaskMarkdown>{prompt ? event.body.slice(0, -prompt.length - 2) : event.body}</TaskMarkdown>
        </div>
        {prompt && <div className="mt-2 border-t border-border/50 pt-2 font-medium"><TaskMarkdown>{prompt}</TaskMarkdown></div>}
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
  chatVisible?: boolean;
  collapsedByDefault?: boolean;
  onRefresh?: () => void;
  syncing?: boolean;
  onNextStep?: (text: string) => void;
  stepBusy?: boolean;
  sendingStep?: boolean;
  event: RozTaskEvent;
  onFileOpen?: (filePath: string) => void;
  onReply?: (id: number, title: string, feedback?: string) => void;
};

/**
 * Renders one roz task update card (progress, question, delivery,
 * issue) inside the embedded chat timeline. Used by `RozPage` via
 * `ChatHostExtensionContext`.
 */
export function RozTaskEventCard({
  chatVisible = true,
  event,
  collapsedByDefault = false,
  onRefresh,
  syncing,
  onNextStep,
  stepBusy,
  sendingStep,
  onFileOpen,
  onReply,
}: RozTaskEventCardProps) {
  const { t } = useTranslation('chat');
  const location = useLocation();
  const observation = useRozWorkspace()?.observation;
  const conversation = useThreads();
  // A notification keeps its original full-page link, but inspection follows the task.
  const target = observation?.target(event.task, event.sessionId);
  const observed = target?.selected;
  const inspect = target?.open;
  const cardRef = useRef<HTMLDivElement>(null);
  const anchorHash = rozEventHash(event.id);
  // Bridge the command receipt and feed refresh for this event only. A stored result always wins.
  const [receipt, setReceipt] = useState<{ id: number; result: NonNullable<RozTaskEvent['interaction']> }>();
  const stored = event.interaction?.status === 'pending' ? undefined : event.interaction;
  const submitted = receipt?.id === event.id ? receipt.result : undefined;
  const result = stored ?? submitted ?? (event.answered ? { status: 'answered' as const } : undefined);
  const labelKey = event.kind === 'question' && result && result.status !== 'pending' && QUESTION_LABELS[result.status];
  const archived = !!conversation?.thread?.archivedAt;
  const pendingForm = event.kind === 'question' && !labelKey && !archived ? event.form : undefined;
  const freeText = pendingForm?.purpose === 'clarify' && !pendingForm.choices?.items.length;
  const discuss = !!pendingForm && !freeText;
  const style = labelKey ? {
    ...EVENT_STYLES.progress,
    icon: ['approved', 'answered', 'verified'].includes(result.status) ? CheckCircle2 : CircleMinus,
    labelKey,
    replyButton: SECONDARY_REPLY,
  } : EVENT_STYLES[event.kind === 'system' ? 'progress' : event.kind];
  const KindIcon = style.icon;

  const targeted = normalizeRozEventHash(location.hash) === anchorHash;
  const collapsible = collapsedByDefault && event.kind === 'progress';
  // A manual close overrides only this visit; another jump to the same hash must reopen the card.
  const [disclosure, setDisclosure] = useState<{ open: boolean; key: string }>();
  const anchored = targeted && disclosure?.key !== location.key;
  const collapsed = collapsible && !anchored && !disclosure?.open;

  // A tab switch can interrupt the quote highlight, but must not replay a completed jump.
  const visit = useRef<{ key: string; highlighted: boolean }>();
  useEffect(() => {
    if (!targeted) {
      visit.current = undefined;
      return;
    }
    const card = cardRef.current;
    if (!chatVisible || collapsed || !card) return;
    if (visit.current?.key !== location.key) {
      visit.current = { key: location.key, highlighted: false };
      // Cross the lazy rows before centering a quoted passage in the new viewport.
      if (typeof location.state?.rozQuote === 'string') card.scrollIntoView?.({ block: 'center' });
      else if (typeof card.scrollIntoView === 'function') highlightTranscriptTarget(card, undefined, 'instant');
    }
    const current = visit.current;
    const quote = location.state?.rozQuote;
    if (current.highlighted || typeof quote !== 'string') return;
    const timer = setTimeout(() => {
      current.highlighted = true;
      highlightTranscriptTarget(card, quote);
    }, 150);
    return () => clearTimeout(timer);
  }, [chatVisible, targeted, collapsed, location.key, location.state]);

  const cardClass = `min-w-0 max-w-full rounded-[14px] border border-s-[3px] border-border/70 bg-card text-sm transition-colors ${style.card} ${observed ? 'ring-1 ring-primary' : ''}`;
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
          className="flex w-full flex-wrap items-center gap-1.5 rounded-xl px-2 py-2 text-start hover:bg-accent sm:gap-2 sm:px-3.5">
          {badge}
          <span className="min-w-0 flex-1 truncate font-medium text-foreground sm:max-w-[30%]">{event.title}</span>
          <span className="order-last line-clamp-2 min-w-0 basis-full break-words text-xs text-foreground/80 sm:order-none sm:flex-[1.5]">
            {progressPreview(event.body)}
          </span>
          <EventTime time={event.time} />
          <span className="sr-only">{t('roz:expandProgress')}</span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <div ref={cardRef} data-centered-card={targeted ? '' : undefined} className={`space-y-3 px-[13px] py-3 sm:px-5 sm:py-4 ${cardClass}`}>
      <div data-quote-ignore="true" className="relative flex flex-wrap items-center gap-2 border-b border-border/50 pb-2.5">
        {badge}
        {event.waitOutcome && <WaitBadge outcome={event.waitOutcome} />}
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
        {(event.kind !== 'delivery' || !conversation || archived) && <EventTime time={event.time} />}
        {collapsible && (
          <button type="button" aria-expanded={true} aria-label={t('roz:collapseProgress')}
            onClick={() => setDisclosure({ open: false, key: location.key })}
            className="rounded p-1 after:absolute after:inset-0 hover:bg-accent">
            <ChevronDown aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>
      <EventBody key={event.id} event={event} targeted={targeted} />
      {(event.kind === 'delivery' || event.kind === 'question') && <ArtifactReader
        key={'reader:' + event.id} artifacts={event.artifacts} taskId={event.task}
        showDiff={!!event.diffCandidate}
        deleted={event.deleted} onFileOpen={onFileOpen}
        onFill={onReply && !archived && !event.deleted
          ? markdown => onReply(event.id, event.title, markdown) : undefined} />}
      {Boolean(event.filesReported) && !event.files?.length && !event.artifacts.length && (
        <span data-quote-ignore="true" className="text-xs text-muted-foreground">{t('roz:noDeliveredFiles')}</span>
      )}
      {event.files && event.files.length > 0 && (
        <DeliveredFiles key={'files:'+event.id} files={event.files} onFileOpen={onFileOpen} />
      )}
      {!event.deleted && event.kind === 'delivery' && !archived && onNextStep && !!event.nextSteps?.length && (
        <div data-quote-ignore="true" className="not-prose min-w-0 space-y-2" aria-busy={sendingStep}>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <span className="font-medium">{t('roz:nextSteps')}</span>
            <span role="status" className="text-muted-foreground">{t(sendingStep ? 'roz:stepSending' : 'roz:stepHint')}</span>
          </div>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap">
            {event.nextSteps.map(text => <TextReplyButton key={text} label={t('roz:stepSend', { text })}
              disabled={stepBusy || syncing || !chatVisible} onClick={() => onNextStep(text)}
              className="min-h-11 min-w-0 max-w-full whitespace-normal rounded-lg border border-border bg-background px-3 py-2 text-start text-sm text-foreground [overflow-wrap:anywhere] hover:bg-accent sm:min-h-9">
              {text}
            </TextReplyButton>)}
          </div>
        </div>
      )}
      {!event.deleted && event.kind === 'question' && !labelKey && !archived && event.waitTimeoutActions &&
        <WaitTimeoutActions key={'timeout:' + event.id} id={event.task} {...event.waitTimeoutActions} disabled={!chatVisible || syncing}
          onRefresh={onRefresh} onResolved={status => setReceipt({ id: event.id, result: { status } })} />}
      {!event.deleted && event.kind === 'question' && !freeText && (labelKey || !archived) &&
        <TaskQuestion key={'question:' + event.id} event={event} disabled={!chatVisible || syncing} onRefresh={onRefresh}
          resultLabel={labelKey ? t(labelKey) : undefined} replyBody={result?.body}
          onResolved={value => setReceipt({ id: event.id, result: value })} />}
      {!event.deleted && ((!archived && onReply) || inspect || event.sessionId) && (
        <div data-quote-ignore="true" className={`roz-card-controls flex items-center gap-2 border-t border-border/50 pt-2.5 ${pendingForm ? 'flex-wrap' : 'flex-nowrap'}`}>
          {!archived && onReply && <button
            type="button"
            className={`transition-colors ${discuss ? SECONDARY_REPLY : style.replyButton}`}
            onClick={() => onReply(event.id, event.title)}
          >
            {discuss && <MessageSquareText aria-hidden="true" className="me-1 h-3.5 w-3.5 shrink-0" />}
            {freeText && <Reply aria-hidden="true" className="me-1 h-3.5 w-3.5 shrink-0" />}
            {t(discuss ? 'roz:quoteDiscuss' : 'roz:reply')}
          </button>}
          {inspect && <button type="button" aria-pressed={observed}
            className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium text-primary hover:bg-accent"
            onClick={inspect}>{t(observed ? 'roz:observing' : 'roz:inspectOnRight')}</button>}
          {event.sessionId && <Link className="rounded-lg border bg-background/80 px-2.5 py-1 text-xs font-medium hover:bg-accent" to={rozSessionLink(event.sessionId)}>
            {t(inspect ? 'roz:fullPage' : 'roz:openSession')}
          </Link>}
          {pendingForm && onReply && <span className="roz-question-hint text-xs text-muted-foreground">
            {t(discuss ? 'roz:quoteDiscussHint' : 'roz:replyComposerHint')}
          </span>}
        </div>
      )}
    </div>
  );
}
