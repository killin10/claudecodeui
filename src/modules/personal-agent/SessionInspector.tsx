import { useCallback, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Eye, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { usePaletteOps } from '@/modules/command-palette';
import { ObservedTranscript } from '@/modules/chat';
import { TaskStatus } from '@/modules/personal-agent/TaskStatus';
import { TaskProviderIcon, TaskStopButton } from '@/modules/personal-agent/TaskSessionControls';
import { useTaskSession } from '@/modules/personal-agent/hooks/useTaskSession';
import { assistantSessionLink } from '@/modules/personal-agent/utils/assistantNavigation';
import type { AgentTask, AgentTaskSessionContext } from '@shared/personal-agent';

const WIDTH_KEY = 'assistant.inspector.width';
const MIN_WIDTH = 320;

function readWidth() {
  try {
    const w = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(w) && w >= MIN_WIDTH ? w : null;
  } catch { return null; }
}

/** AssistantPage's wide-screen, read-only view of a single execution session. */
export function SessionInspector({ sessionId, tasks, onObserve, onClose, onQuote }: {
  sessionId: string; tasks: AgentTask[]; onObserve: (id: string) => void; onClose: () => void;
  onQuote: (context: AgentTaskSessionContext) => void;
}) {
  const { t } = useTranslation('assistant');
  const { context, error, refresh } = useTaskSession(sessionId);
  const { openFileInEditor } = usePaletteOps();
  const cwd = context?.cwd;
  // Absolute paths bypass the main project's basename resolver. WorkspaceMain
  // closes the inspector only after the editor's unsaved-changes guard accepts.
  const openFile = useCallback((path: string, line?: number | null) => {
    if (!cwd) return;
    const absolute = /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path);
    openFileInEditor(absolute ? path : `${cwd}/${path}`, line);
  }, [cwd, openFileInEditor]);
  const pane = useRef<HTMLElement>(null);
  // Keep the preferred width, rather than the CSS-clamped width after a window resize.
  const [width, setWidth] = useState(readWidth);
  function resize(value: number) {
    const available = pane.current?.parentElement?.clientWidth;
    if (!available) return;
    setWidth(Math.round(Math.max(MIN_WIDTH, Math.min(available - MIN_WIDTH, value))));
  }
  function saveWidth() {
    if (!pane.current) return;
    try { localStorage.setItem(WIDTH_KEY, String(pane.current.offsetWidth)); } catch { /* unavailable storage */ }
  }
  return <aside ref={pane} data-independent-transcript tabIndex={-1} aria-label={t('taskSession')} className="relative flex min-h-0 shrink-0 flex-col border-s bg-background"
    style={{ width: width ?? '46%', minWidth: MIN_WIDTH, maxWidth: 'calc(100% - 320px)' }}>
    <div role="separator" aria-orientation="vertical" aria-label={t('resizeInspector')} tabIndex={0}
      className="absolute inset-y-0 -start-1 z-10 flex w-2 touch-none cursor-col-resize items-center justify-center hover:bg-primary/20 focus-visible:bg-primary/20"
      onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const parent = pane.current!.parentElement!.getBoundingClientRect();
        resize(getComputedStyle(e.currentTarget).direction === 'rtl' ? e.clientX - parent.left : parent.right - e.clientX);
      }} onPointerUp={e => { e.currentTarget.releasePointerCapture(e.pointerId); saveWidth(); }}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const rtl = getComputedStyle(e.currentTarget).direction === 'rtl';
        resize(pane.current!.offsetWidth + ((e.key === 'ArrowLeft') !== rtl ? 24 : -24));
      }} onKeyUp={e => { if (e.key.startsWith('Arrow')) saveWidth(); }}>
      <span className="h-7 w-1 rounded-full bg-border" />
    </div>
    <header className="scrollbar-hide flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto whitespace-nowrap border-b px-2 text-xs">
        {context && <TaskProviderIcon {...context} />}
        <label className="relative inline-flex min-w-12 flex-1">
        <select style={{ backgroundImage: 'none' }} aria-label={t('taskSession')} value={sessionId} onChange={e => onObserve(e.target.value)}
          className="w-full appearance-none truncate rounded border bg-background py-1 ps-1.5 pe-5 font-semibold">
          {!tasks.some(task => task.latestSessionId === sessionId) && <option value={sessionId}>{context?.taskTitle ?? t('taskSession')}</option>}
          {tasks.map(task => <option key={task.id} value={task.latestSessionId!}>{task.title}</option>)}
        </select><ChevronDown size={12} className="pointer-events-none absolute top-1/2 end-1 -translate-y-1/2" /></label>
        {context && <><span className="rounded-full border bg-muted/35 px-2 py-0.5"><TaskStatus status={context.displayStatus} /></span><span className="font-mono">{t('runNumber', { number: context.runNumber })}</span></>}
        <div className="ms-auto flex items-center gap-1.5">
          {context && <TaskStopButton key={context.runId} context={context} refresh={refresh} />}
          <Link className="inline-grid size-7 shrink-0 place-items-center rounded border" to={assistantSessionLink(sessionId)} aria-label={t('fullPage')} title={t('fullPage')}><ExternalLink size={14} /></Link>
          <button type="button" className="rounded border p-1" aria-label={t('common:buttons.close')} onClick={onClose}><X size={14} /></button>
        </div>
    </header>
    {context ? <ObservedTranscript key={sessionId + ':' + context.runId} provider={context.provider} sessionId={sessionId}
      title={context.taskTitle} openFile={openFile} expectLive={context.runState === 'active' && context.displayStatus === 'running'} />
      : <div role="status" className="flex-1 p-3 text-sm">{error ?? (context === null ? t('emptyProcess') : t('common:status.loading'))}
        {(error || context === null) && <button onClick={refresh} className="ms-2 underline">{t('common:buttons.retry')}</button>}</div>}
    <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-muted/25 px-3 py-2 text-xs">
      <span className="inline-flex items-center gap-1.5 text-muted-foreground"><Eye size={14} />{t('observer')}</span>
      <button type="button" disabled={!context} onClick={() => context && onQuote(context)}
        className="rounded-lg bg-foreground px-2.5 py-1.5 font-medium text-background disabled:opacity-50">{t('quoteLeft')}</button>
    </footer>
  </aside>;
}
