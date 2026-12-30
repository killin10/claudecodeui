import { Check, Copy, FilePenLine, FileText, GitCompareArrows, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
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
  onFileOpen?: (path: string) => void;
  onFill?: (markdown: string) => void;
};

const action = 'inline-flex shrink-0 items-center gap-1.5 rounded-lg p-2.5 text-sm hover:bg-accent disabled:opacity-50';
const tab = 'flex shrink-0 items-center gap-1 border-b-2 border-transparent px-2 py-4 text-sm text-muted-foreground aria-pressed:border-primary aria-pressed:text-primary';

function Document({ artifact, taskId, deleted, onFileOpen, close }: ReaderProps & {
  artifact: ReaderProps['artifacts'][number]; close: () => void;
}) {
  const { t } = useTranslation('roz');
  // Undefined is pending, null means this immutable version is unavailable.
  const [body, setBody] = useState<string | null>();
  // Give feedback for both the Clipboard API and its plain-HTTP fallback.
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (deleted) return;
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
  }, [taskId, artifact.id, deleted]);

  const { path } = artifact;
  return <article className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain pb-10 pl-9 pr-4 pt-3 md:pl-14 md:pr-8">
    <div className="roz-artifact-document mx-auto w-full max-w-[52rem]">
      <div className="mb-4 flex items-center gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">Artifact {artifact.version != null && `· v${artifact.version}`}</span>
        <button type="button" className={action} disabled={!body || Boolean(deleted)}
          title={t('copyArtifact')} aria-label={t('copyArtifact')}
          onClick={async () => { if (body) setCopied(await copyTextToClipboard(body)); }}>
          {copied ? <Check size={16} /> : <Copy size={16} />}<span className="hidden md:inline">{t('copyArtifact')}</span>
        </button>
        {path && onFileOpen && <button type="button" className={action} title={t('openInEditor')} aria-label={t('openInEditor')}
          onClick={() => { close(); onFileOpen(path); }}>
          <FilePenLine size={16} /><span className="hidden md:inline">{t('openInEditor')}</span>
        </button>}
      </div>
      {copied !== undefined && <p role="status" className={copied ? 'sr-only' : 'text-sm text-destructive'}>
        {t(copied ? 'artifactCopied' : 'artifactCopyFailed')}
      </p>}
      {deleted || body === null ? <p role="alert">{t(deleted ? 'deletedTask' : 'artifactError')}</p>
        : body === undefined ? <p role="status">{t('common:status.loading')}</p>
        : <TaskMarkdown onNavigate={close} review={{ id: artifact.id, title: artifact.title + (artifact.version == null ? '' : ` v${artifact.version}`) }}>{body}</TaskMarkdown>}
    </div>
  </article>;
}

/** Event cards and task details share the same review surface. On wide chats the existing workspace hosts a live split. */
export function ArtifactReader(props: ReaderProps) {
  const { taskId, artifacts, deleted, showDiff, diffOnly, onFill } = props;
  const { t } = useTranslation('roz');
  const id = useId();
  const review = useRozWorkspace()?.review;
  // Each card remembers which artifact or diff tab its entry opened.
  const [selected, select] = useState('');
  // A previous split selection must not reopen as a modal on resize or navigation.
  const [modal, setModal] = useState(false);
  const open = review ? review.id === id : modal;
  const artifact = artifacts.find(item => item.id === selected);
  const diff = showDiff && !deleted;
  function close() { setModal(false); review?.select(); }
  function show(key: string) {
    // A second card trigger can also switch this split while the tab buttons are disabled.
    const editor = (review?.slot ?? document).querySelector<HTMLTextAreaElement>('[data-roz-editor]');
    if (editor) { editor.focus(); return; }
    select(key);
    if (review) review.select(id);
    else setModal(true);
  }
  useEffect(() => {
    if (!open || !review) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') review.select(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, review]);
  if (!diff && !artifacts.length) return null;
  const content = open && <ReviewNotes key={taskId} taskId={taskId} onFill={onFill && (markdown => {
    close();
    onFill(markdown);
  })}>{editing => <>
    <header className="flex shrink-0 items-center gap-2 border-b bg-muted/25 px-2 pt-[env(safe-area-inset-top)] md:px-4">
      <nav className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {artifacts.map(item => <button type="button" key={item.id} className={tab} disabled={editing} aria-pressed={selected === item.id} onClick={() => select(item.id)}>
          <FileText size={16} /><span className="max-w-48 truncate" title={item.title}>{item.title}</span>
        </button>)}
        {diff && <button type="button" disabled={editing} className={tab} aria-pressed={!artifact} onClick={() => select('')}>
          <GitCompareArrows size={16} />{t('codeChanges')}
        </button>}
      </nav>
      <button type="button" className={action} aria-label={t('common:buttons.close')} onClick={close}><X size={19} /></button>
    </header>
    {artifact ? <Document {...props} key={artifact.id} artifact={artifact} close={close} />
      : diff && <TaskDiffDrawer key={taskId} taskId={taskId} editing={editing} />}
  </>}</ReviewNotes>;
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
    {review ? review.slot && content && createPortal(content, review.slot) : <Dialog open={open} onOpenChange={close}>
      <DialogContent aria-label={artifact?.title ?? t('codeChanges')} data-quote-ignore="true" wrapperClassName="z-[100]"
        className="left-auto right-0 top-0 flex h-dvh max-w-none translate-x-0 translate-y-0 transform-none flex-col overflow-hidden rounded-none border-0 bg-card md:w-[min(94vw,60rem)]">
        {content}
      </DialogContent>
    </Dialog>}
  </div>;
}
