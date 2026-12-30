import { Check, Copy, ExternalLink, FilePenLine, FileText, GitCompareArrows, Maximize2, Minimize2, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { useReviewScroll } from '@/modules/roz/hooks/useReviewScroll';
import { ReviewNotes } from '@/modules/roz/ReviewNotes';
import { TaskDiffDrawer } from '@/modules/roz/TaskDiffDrawer';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import '@/modules/roz/artifactReader.css';
import { api, readApiJson } from '@/shared/api';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { copyTextToClipboard } from '@/shared/utils';
import type { RozDetail, RozTaskEvent } from '@shared/roz';

type ReaderProps = {
  artifacts: RozTaskEvent['artifacts'];
  taskId: string;
  deleted?: number;
  showDiff?: boolean;
  diffOnly?: boolean;
  onFileOpen?: (path: string, line?: number | null) => void;
  onFill?: (markdown: string) => void | boolean;
};

const EXPANDED_PANEL = 'roz-review-expanded inset-0 m-auto h-dvh w-full md:h-[94dvh] md:w-[96vw]';
const action = 'inline-flex shrink-0 items-center gap-1.5 rounded-lg p-2.5 text-sm hover:bg-accent disabled:opacity-50';
const tab = 'flex shrink-0 items-center gap-1 border-b-2 border-transparent px-2 py-4 text-sm text-muted-foreground aria-pressed:border-primary aria-pressed:text-primary';

function Document({ artifact, taskId, deleted, onFileOpen, close, content }: ReaderProps & {
  artifact: ReaderProps['artifacts'][number]; close?: () => void; content?: string;
}) {
  const { t } = useTranslation('roz');
  // Undefined is pending, null means this immutable version is unavailable.
  const [body, setBody] = useState<string | null | undefined>(content);
  const pane = useReviewScroll<HTMLElement>(content === undefined ? undefined : [taskId, artifact.id]);
  // Give feedback for both the Clipboard API and its plain-HTTP fallback.
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (deleted || content !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const detail = await readApiJson<RozDetail>(await api.roz.taskDetail(taskId, { signal }));
        const selected = detail.artifacts.find(item => item.id === artifact.id);
        if (!signal.aborted) setBody(selected?.body ?? null);
      } catch {
        if (!signal.aborted) setBody(null);
      }
    }
    void load();
    return () => controller.abort();
  }, [taskId, artifact.id, deleted, content]);

  const { path } = artifact;
  return <article ref={pane} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain pb-10 pl-9 pr-4 pt-3 md:pl-14 md:pr-8">
    <div className="roz-artifact-document mx-auto w-full max-w-[52rem]">
      <div className="mb-4 flex items-center gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">Artifact {artifact.version != null && `· v${artifact.version}`}</span>
        <button type="button" className={action} disabled={!body || Boolean(deleted)}
          title={t('copyArtifact')} aria-label={t('copyArtifact')}
          onClick={async () => { if (body) setCopied(await copyTextToClipboard(body)); }}>
          {copied ? <Check size={16} /> : <Copy size={16} />}<span className="hidden md:inline">{t('copyArtifact')}</span>
        </button>
        {path && onFileOpen && <button type="button" className={action} title={t('openInEditor')} aria-label={t('openInEditor')}
          onClick={() => { close?.(); onFileOpen(path); }}>
          <FilePenLine size={16} /><span className="hidden md:inline">{t('openInEditor')}</span>
        </button>}
      </div>
      {copied !== undefined && <p role="status" className={copied ? 'sr-only' : 'text-sm text-destructive'}>
        {t(copied ? 'artifactCopied' : 'artifactCopyFailed')}
      </p>}
      {deleted || body === null ? <p role="alert">{t(deleted ? 'deletedTask' : 'artifactError')}</p>
        : body === undefined ? <p role="status">{t('common:status.loading')}</p>
        : <TaskMarkdown openFile={close ? undefined : onFileOpen} onNavigate={close} review={{ id: artifact.id, title: artifact.title + (artifact.version == null ? '' : ` v${artifact.version}`) }}>{body}</TaskMarkdown>}
    </div>
  </article>;
}

// Widening a table can clamp scrollLeft, even to zero. Restore only if the reader hasn't scrolled since.
const clippedColumns = new WeakMap<Element, { before: number; after: number }>();

function captureReadingPosition(root: Element) {
  const patch = root.querySelector('.roz-diff-patch');
  const scroller = () => patch && getComputedStyle(patch).overflowY === 'auto' ? patch : root;
  const pane = scroller();
  const columns = Array.from(pane.querySelectorAll('.overflow-x-auto'), el => ({ el, left: el.scrollLeft }));
  // Anchor to content rather than pixels because earlier paragraphs or patch lines may rewrap.
  const top = pane.getBoundingClientRect().top;
  const blocks = pane.querySelectorAll('.task-markdown > :not(ul,ol), .task-markdown li, .roz-diff-line, .roz-note');
  const anchor = pane.scrollTop ? Array.from(blocks).find(block => block.getBoundingClientRect().bottom > top) : null;
  const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
  return () => {
    const target = scroller();
    if (anchor) target.scrollTop += anchor.getBoundingClientRect().top - target.getBoundingClientRect().top - offset;
    for (const { el, left } of columns) {
      const clipped = clippedColumns.get(el);
      if (clipped?.after === left) el.scrollLeft = clipped.before;
      if (Math.abs(el.scrollLeft) < Math.abs(left)) clippedColumns.set(el, { before: left, after: el.scrollLeft });
      else clippedColumns.delete(el);
    }
  };
}

function initialView(id: string) {
  return new URLSearchParams(id ? { tab: 'artifact', artifactId: id } : { tab: 'diff' });
}

/** The Roz drawer and standalone route use the same tabs, immutable document, patch and note tray. */
export function ReviewSurface(props: ReaderProps & {
  params: URLSearchParams; change: (next: URLSearchParams) => void; detail?: RozDetail;
  header?: Ref<HTMLElement>; actions?: ReactNode; close?: () => void;
}) {
  const { t } = useTranslation('roz');
  const { taskId, params, change, artifacts, showDiff, deleted, detail, header, actions, close, onFill } = props;
  const diff = showDiff && !deleted;
  const viewingDiff = diff && (params.get('tab') === 'diff' || (!artifacts.length && !params.has('artifactId')));
  const selected = params.get('artifactId') ?? artifacts[0]?.id;
  const artifact = !viewingDiff && artifacts.find(item => item.id === selected);
  const lastCommit = params.get('scope') === 'last_commit';
  function select(id: string) {
    const next = new URLSearchParams(params);
    next.set('tab', id ? 'artifact' : 'diff');
    if (id) next.set('artifactId', id);
    change(next);
  }
  return <ReviewNotes key={taskId} taskId={taskId} standalone={!!detail} onFill={onFill}>{(editing, counts) => <>
    <header ref={header} className="flex shrink-0 items-center gap-2 border-b bg-muted/25 px-2 pt-[env(safe-area-inset-top)] md:px-4">
      <nav className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {artifacts.map(item => <button type="button" key={item.id} className={tab} disabled={editing} aria-pressed={!!artifact && artifact.id === item.id} onClick={() => select(item.id)}>
          <FileText size={16} /><span className="max-w-48 truncate" title={item.title}>
            {detail && t('reviewPlan') + ' · '}{item.title}{detail && item.version != null && ' v' + item.version}
          </span>
        </button>)}
        {diff && <button type="button" disabled={editing} className={tab} aria-pressed={!!viewingDiff} onClick={() => select('')}>
          <GitCompareArrows size={16} />{t('codeChanges')}
        </button>}
      </nav>
      {!detail && !deleted && <Link className={action} target="_blank" rel="noopener noreferrer"
        title={t('openReviewTab')} aria-label={t('openReviewTab')} to={'/roz/tasks/' + encodeURIComponent(taskId) + '/review?' + params}>
        <ExternalLink size={18} />
      </Link>}
      {actions}
    </header>
    {artifact ? <Document {...props} key={artifact.id} artifact={artifact} close={close}
      content={detail?.artifacts.find(row => row.id === artifact.id)?.body} />
      : viewingDiff ? <TaskDiffDrawer key={String(lastCommit)} taskId={taskId} editing={editing} standalone={!!detail}
        counts={counts} lastCommit={lastCommit} path={params.get('file')} onSelect={(scope, path) => {
          const next = new URLSearchParams(params);
          next.set('tab', 'diff');
          if (scope) next.set('scope', 'last_commit'); else next.delete('scope');
          if (path) next.set('file', path); else next.delete('file');
          change(next);
        }} /> : <p role="alert" className="flex-1 p-4">{t('artifactError')}</p>}
  </>}</ReviewNotes>;
}

/** Event cards and task details share the same review surface. On wide chats the existing workspace hosts a live split. */
export function ArtifactReader(props: ReaderProps) {
  const { artifacts, deleted, showDiff, diffOnly, onFill } = props;
  const { t } = useTranslation('roz');
  const id = useId();
  const review = useRozWorkspace()?.review;
  // Each card remembers which artifact or diff tab its entry opened.
  const [params, change] = useState(() => initialView(''));
  const selected = params.get('tab') === 'artifact' ? params.get('artifactId') : '';
  // A previous split selection must not reopen as a modal on resize or navigation.
  const [modal, setModal] = useState(false);
  // Resize the existing reader instead of moving its portal and remounting the editor and patch.
  const [expanded, setExpanded] = useState(false);
  const split = useRef<HTMLDialogElement>(null);
  // A text drag ending on the backdrop also dispatches a click on the dialog.
  const pressedBackdrop = useRef(false);
  const header = useRef<HTMLElement>(null);
  const restorePosition = useRef<() => void>();
  const open = review ? review.id === id : modal;
  const toggleLabel = t(expanded ? 'restoreReview' : 'expandReview');
  const artifact = artifacts.find(item => item.id === selected);
  const diff = showDiff && !deleted;
  function resize(next: boolean) {
    // The document or patch immediately follows the shared header.
    const pane = header.current?.nextElementSibling;
    if (pane) restorePosition.current = captureReadingPosition(pane);
    setExpanded(next);
  }
  function close() { setExpanded(false); setModal(false); review?.select(); }
  function dismiss() { if (expanded) resize(false); else close(); }
  function show(key: string) {
    // A second card trigger can also switch this split while the tab buttons are disabled.
    const editor = (review?.slot ?? document).querySelector<HTMLTextAreaElement>('[data-roz-editor]');
    if (editor) { editor.focus(); return; }
    if (!open) setExpanded(false);
    change(initialView(key));
    if (review) review.select(id);
    else setModal(true);
  }
  useLayoutEffect(() => {
    const panel = split.current;
    if (!expanded || !panel?.showModal) return;
    // Promote the inline dialog to the browser's top layer without changing its DOM subtree.
    panel.close();
    panel.showModal();
    return () => { panel.close(); panel.open = true; };
  }, [expanded]);
  useLayoutEffect(() => {
    restorePosition.current?.();
    restorePosition.current = undefined;
  }, [expanded]);
  useEffect(() => {
    if (!open || !review) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (expanded) resize(false);
      else review.select();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, review, expanded]);
  if (!diff && !artifacts.length) return null;
  const content = open && <ReviewSurface {...props} params={params} change={change} header={header} close={close}
    onFill={onFill && (markdown => {
      if (onFill(markdown) === false) return false;
      close();
    })} actions={<>
      <button type="button" className={action} title={toggleLabel} aria-label={toggleLabel} aria-expanded={expanded}
        onClick={() => resize(!expanded)}>
        {expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
      </button>
      <button type="button" className={action} aria-label={t('common:buttons.close')} onClick={close}><X size={19} /></button>
    </>} />;
  return <div data-quote-ignore="true" className="min-w-0 space-y-1.5 text-sm">
    {!diffOnly && artifacts.map(({ id: key, title, version, path }) => <div key={key} className="flex min-w-0 items-center rounded-lg border border-border/60 bg-background/70">
      <button type="button" title={path ?? title} aria-pressed={open && selected === key} onClick={() => show(key)}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-start hover:bg-accent aria-pressed:bg-primary/10">
        <FileText aria-hidden size={16} className="shrink-0 text-primary" />
        <span className="truncate font-medium">{title}</span>
        {version != null && <span className="shrink-0 rounded bg-muted px-1.5 text-xs text-muted-foreground">v{version}</span>}
      </button>
      {path && <button type="button" title={t('common:fileOperations.copyPath')} aria-label={t('common:fileOperations.copyPath')}
        className={action} onClick={() => void copyTextToClipboard(path)}><Copy size={15} className="text-muted-foreground" /></button>}
    </div>)}
    {diff && <button type="button" aria-pressed={open && !artifact} onClick={() => show('')}
      className="flex w-full items-center gap-2 rounded-lg border border-border/60 bg-background/70 px-2.5 py-2 font-medium hover:bg-accent aria-pressed:bg-primary/10">
      <GitCompareArrows size={16} className="text-primary" />{t('viewCode')}
    </button>}
    {review ? review.slot && content && createPortal(
      <dialog ref={split} open aria-label={artifact?.title ?? t('codeChanges')} aria-modal={expanded}
        className={`flex max-h-none max-w-none flex-col overflow-hidden bg-card p-0 text-foreground ${expanded
          ? `${EXPANDED_PANEL} fixed rounded-xl border shadow-xl backdrop:bg-black/35 backdrop:backdrop-blur-sm`
          : 'static m-0 min-h-0 w-full flex-1 border-0'}`}
        onCancel={e => { if (e.target === e.currentTarget) e.preventDefault(); }}
        onPointerDownCapture={e => { pressedBackdrop.current = e.target === e.currentTarget; }}
        onClick={e => {
          if (expanded && pressedBackdrop.current && e.target === e.currentTarget) resize(false);
        }}>
        {content}
      </dialog>, review.slot) : <Dialog open={open} onOpenChange={dismiss}>
      <DialogContent aria-label={artifact?.title ?? t('codeChanges')} data-quote-ignore="true" wrapperClassName="z-[100]"
        animationClassName=""
        className={`flex max-w-none translate-x-0 translate-y-0 transform-none flex-col overflow-hidden bg-card ${expanded
          ? `${EXPANDED_PANEL} max-md:rounded-none max-md:border-0`
          : 'left-auto right-0 top-0 h-dvh w-[min(94vw,60rem)] rounded-none border-0'}`}>
        {content}
      </DialogContent>
    </Dialog>}
  </div>;
}
