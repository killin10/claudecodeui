import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Eye, X } from 'lucide-react';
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
  compact?: boolean; sessionId: string; tasks: RozTask[]; onSelectSession: (id: string) => void; onClose: () => void;
  onQuote?: (context: RozTaskSessionContext, origin: RozTask) => void;
  onResolved?: (context: RozTaskSessionContext | null) => void;
}) {
  const { t } = useTranslation('roz');
  const { context, error, refresh } = useTaskSession(sessionId);
  const { openFileInEditor } = usePaletteOps();
  const cwd = context?.cwd;
  const { origin, readOnly } = useTaskOrigin(context?.taskId, tasks.find(task => task.id === context?.taskId));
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
    <header className="scrollbar-hide flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto whitespace-nowrap border-b px-2 text-xs">
        {context && <TaskProviderIcon {...context} />}
        <label className="relative inline-flex min-w-12 flex-1">
        <select style={{ backgroundImage: 'none' }} aria-label={t('taskSession')} value={sessionId} onChange={e => onSelectSession(e.target.value)}
          className="w-full appearance-none truncate rounded border bg-background py-1 ps-1.5 pe-5 font-semibold">
          {!tasks.some(task => task.latestSessionId === sessionId || task.latestReviewSessionId === sessionId)
            && <option value={sessionId}>{context?.taskTitle ?? t('taskSession')}</option>}
          {tasks.map(task => <optgroup key={task.id} label={task.title}>
            {task.latestSessionId && <option value={task.latestSessionId}>{task.title}{task.latestReviewSessionId && ' · ' + t('executorRole')}</option>}
            {task.latestReviewSessionId && <option value={task.latestReviewSessionId}>{task.title} · {t('reviewerRole')}</option>}
          </optgroup>)}
        </select><ChevronDown size={12} className="pointer-events-none absolute top-1/2 end-1 -translate-y-1/2" /></label>
        {context && <TaskReviewStatus policy={tasks.find(task => task.id === context.taskId)?.reviewPolicy} />}
        {context && <><span className="rounded-full border bg-muted/35 px-2 py-0.5"><TaskStatus status={context.displayStatus} /></span><span className="font-mono">{t('runNumber', { number: context.runNumber })}</span></>}
        <div className="ms-auto flex items-center gap-1.5">
          {context && onQuote && <TaskStopButton key={context.runId} context={context} refresh={refresh} />}
          <Link className="inline-grid size-7 shrink-0 place-items-center rounded border" to={rozSessionLink(sessionId)} aria-label={t('fullPage')} title={t('fullPage')}><ExternalLink size={14} /></Link>
          <button type="button" className="rounded border p-1" aria-label={t('common:buttons.close')} onClick={onClose}><X size={14} /></button>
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
