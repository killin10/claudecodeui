import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Eye, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { usePaletteOps } from '@/modules/command-palette';
import { ObservedTranscript } from '@/modules/chat';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import { TaskProviderIcon, TaskStopButton } from '@/modules/roz/TaskSessionControls';
import { useTaskOrigin } from '@/modules/roz/hooks/useTaskOrigin';
import { useTaskSession } from '@/modules/roz/hooks/useTaskSession';
import { rozSessionLink } from '@/modules/roz/utils/rozNavigation';
import type { RozTask, RozTaskSessionContext } from '@shared/roz';

const WIDTH_KEY = 'roz.inspector.width';
const MIN_WIDTH = 320;
const MIN_RATIO = 0.2;
const MAX_RATIO = 0.75;
const DEFAULT_RATIO = 0.46;

function readRatio() {
  try {
    // Legacy pixel widths are outside the valid ratio range.
    const ratio = Number(localStorage.getItem(WIDTH_KEY));
    return ratio >= MIN_RATIO && ratio <= MAX_RATIO ? ratio : DEFAULT_RATIO;
  } catch { return DEFAULT_RATIO; }
}

/** RozPage's task transcript, in a desktop split or a mobile overlay. */
export function SessionInspector({ compact, sessionId, tasks, onSelectSession, onClose, onQuote, onResolved }: {
  compact?: boolean; sessionId: string; tasks: RozTask[]; onSelectSession: (id: string, task: RozTask) => void; onClose: () => void;
  onQuote?: (context: RozTaskSessionContext, origin: RozTask) => void;
  onResolved?: (context: RozTaskSessionContext | null) => void;
}) {
  const { t } = useTranslation('roz');
  const { context, error, refresh } = useTaskSession(sessionId);
  const { openFileInEditor } = usePaletteOps();
  const cwd = context?.cwd;
  // Keep the title and role buttons mounted while the new session context loads.
  const known = tasks.find(task => context ? task.id === context.taskId
    : task.latestSessionId === sessionId || task.latestReviewSessionId === sessionId);
  const { origin, readOnly } = useTaskOrigin(context?.taskId ?? known?.id, known);
  const title = context?.taskTitle ?? origin?.title ?? t('taskSession');
  const sessions = origin?.latestSessionId && origin.latestReviewSessionId ? [
    { id: origin.latestSessionId, label: t('executorRole') },
    { id: origin.latestReviewSessionId, label: t('reviewerRole') },
  ] : null;
  useEffect(() => {
    if (context !== undefined) onResolved?.(context);
  }, [context, onResolved]);
  // Absolute paths bypass the main project's basename resolver. WorkspaceMain
  // closes the inspector only after the editor's unsaved-changes guard accepts.
  const openFile = useCallback((path: string, line?: number | null) => {
    if (!cwd) return;
    const absolute = /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path);
    openFileInEditor(absolute ? path : `${cwd}/${path}`, line);
  }, [cwd, openFileInEditor]);
  const pane = useRef<HTMLElement>(null);
  // CSS clamps the visible width without changing the preferred split on resize.
  const [ratio, setRatio] = useState(readRatio);
  // Pointer release can precede React rendering the final move.
  const pendingRatio = useRef<number | null>(null);
  function resize(value: number) {
    const available = pane.current?.parentElement?.clientWidth;
    if (!available || available < 2 * MIN_WIDTH) return;
    const clampedPx = Math.max(MIN_WIDTH, Math.min(available - MIN_WIDTH, value));
    const next = Math.max(MIN_RATIO, Math.min(MAX_RATIO, clampedPx / available));
    pendingRatio.current = next;
    setRatio(next);
  }
  function saveRatio() {
    if (pendingRatio.current === null) return;
    try { localStorage.setItem(WIDTH_KEY, String(pendingRatio.current)); } catch { /* unavailable storage */ }
    pendingRatio.current = null;
  }
  function resetRatio() {
    pendingRatio.current = null;
    setRatio(DEFAULT_RATIO);
    try { localStorage.removeItem(WIDTH_KEY); } catch { /* unavailable storage */ }
  }
  return <aside ref={pane} data-independent-transcript tabIndex={-1} aria-label={t('taskSession')} className="relative flex min-h-0 shrink-0 flex-col border-s bg-background"
    style={compact ? { height: '100%', width: '100%' } : { width: `${ratio * 100}%`, minWidth: MIN_WIDTH, maxWidth: `calc(100% - ${MIN_WIDTH}px)` }}>
    {!compact && <div role="separator" aria-orientation="vertical" aria-label={t('resizeInspector')} tabIndex={0}
      aria-valuemin={MIN_RATIO * 100} aria-valuemax={MAX_RATIO * 100} aria-valuenow={Math.round(ratio * 100)}
      onDoubleClick={resetRatio}
      className="absolute inset-y-0 -start-1 z-10 flex w-2 touch-none cursor-col-resize items-center justify-center hover:bg-primary/20 focus-visible:bg-primary/20"
      onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const parent = pane.current!.parentElement!.getBoundingClientRect();
        resize(getComputedStyle(e.currentTarget).direction === 'rtl' ? e.clientX - parent.left : parent.right - e.clientX);
      }} onPointerUp={e => { e.currentTarget.releasePointerCapture(e.pointerId); saveRatio(); }}
      onPointerCancel={() => { pendingRatio.current = null; }}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const rtl = getComputedStyle(e.currentTarget).direction === 'rtl';
        resize(pane.current!.offsetWidth + ((e.key === 'ArrowLeft') !== rtl ? 24 : -24));
      }} onKeyUp={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') saveRatio(); }}>
      <span className="h-7 w-1 rounded-full bg-border" />
    </div>}
    <header className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-2 py-1.5 text-xs">
      <div className="flex min-w-0 grow items-center gap-1.5">
        {context && <TaskProviderIcon {...context} />}
        <h2 className="w-24 grow truncate font-semibold" title={title}>{title}</h2>
        {origin && sessions && <div role="group" aria-label={t('taskSession')} className="inline-flex shrink-0 rounded-md bg-muted p-0.5">
          {sessions.map(({ id, label }) => <button key={id} type="button" aria-pressed={sessionId === id}
            onClick={() => onSelectSession(id, origin)}
            className="rounded px-2 py-1 font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm">
            {label}
          </button>)}
        </div>}
      </div>
      <div className="ms-auto flex max-w-full flex-wrap items-center gap-1.5">
        <TaskReviewStatus policy={origin?.reviewPolicy} />
        {context && <><span className="rounded-full border bg-muted/35 px-2 py-0.5"><TaskStatus status={context.displayStatus} /></span><span className="font-mono">{t('runNumber', { number: context.runNumber })}</span></>}
        <div className="ms-auto flex max-w-full flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
          {context && onQuote && <TaskStopButton key={context.runId} context={context} refresh={refresh} />}
          <Link className="inline-grid size-7 shrink-0 place-items-center rounded border" to={rozSessionLink(sessionId)} aria-label={t('fullPage')} title={t('fullPage')}><ExternalLink size={14} /></Link>
          <button type="button" className="rounded border p-1" aria-label={t('common:buttons.close')} onClick={onClose}><X size={14} /></button>
        </div>
      </div>
    </header>
    {context ? <ObservedTranscript key={sessionId + ':' + context.runId} provider={context.provider} sessionId={sessionId}
      title={context.taskTitle} openFile={openFile} expectLive={context.runState === 'active' && context.displayStatus === 'running'} />
      : <div role="status" className="flex-1 p-3 text-sm">{error ?? (context === null ? t('emptyProcess') : t('common:status.loading'))}
        {(error || context === null) && <button onClick={refresh} className="ms-2 underline">{t('common:buttons.retry')}</button>}</div>}
    <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-muted/25 px-3 py-2 text-xs">
      <span className="inline-flex items-center gap-1.5 text-muted-foreground"><Eye size={14} />{t('observer')}</span>
      {onQuote && !readOnly && <button type="button" disabled={!context} onClick={() => context && origin && onQuote(context, origin)}
        className="rounded-lg bg-foreground px-2.5 py-1.5 font-medium text-background disabled:opacity-50">{t('quoteLeft')}</button>}
    </footer>
  </aside>;
}
