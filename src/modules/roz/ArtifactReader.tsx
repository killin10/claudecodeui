import { Check, Copy, FilePenLine, FileText, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import '@/modules/roz/artifactReader.css';
import { api, readApiJson } from '@/shared/api';
import { Dialog, DialogContent, DialogTrigger, useDialog } from '@/shared/ui/Dialog';
import { copyTextToClipboard } from '@/shared/utils';
import type { RozDetail, RozTaskEvent } from '@shared/roz';

type ArtifactProps = {
  artifact: RozTaskEvent['artifacts'][number];
  taskId: string;
  deleted?: number;
  onFileOpen?: (path: string) => void;
};

const action = 'inline-flex shrink-0 items-center gap-1.5 rounded-lg p-2.5 text-sm hover:bg-accent disabled:opacity-50';
const readerAction = `${action} min-h-11 min-w-11 justify-center text-foreground/80`;

// DialogContent mounts this component only while open. Closing drops both the body and the pending read.
function ReaderContent({ artifact, taskId, deleted, onFileOpen, titleId }: ArtifactProps & { titleId: string }) {
  const { t } = useTranslation('roz');
  const { onOpenChange } = useDialog();
  // undefined means pending, null means the requested version is unavailable.
  const [body, setBody] = useState<string | null>();
  // Give feedback for both the Clipboard API and its plain-HTTP fallback.
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    // Deleted tasks retain their files, but no longer have a task detail endpoint.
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
  return (
    <>
      <header className="flex shrink-0 items-center gap-1 border-b border-border/80 bg-muted/25 pb-2 pl-4 pr-2 pt-[max(0.5rem,env(safe-area-inset-top))] md:gap-2 md:pl-6 md:pr-4">
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold md:text-base" title={artifact.title}>{artifact.title}</h2>
        <button type="button" className={readerAction} disabled={!body || Boolean(deleted)}
          title={t('copyArtifact')} aria-label={t('copyArtifact')}
          onClick={async () => { if (body) setCopied(await copyTextToClipboard(body)); }}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          <span className="hidden md:inline">{t('copyArtifact')}</span>
        </button>
        {path && onFileOpen && (
          <button type="button" className={readerAction} title={t('openInEditor')} aria-label={t('openInEditor')}
            onClick={() => { onOpenChange(false); onFileOpen(path); }}>
            <FilePenLine size={17} /><span className="hidden md:inline">{t('openInEditor')}</span>
          </button>
        )}
        <button type="button" className={readerAction} aria-label={t('common:buttons.close')} onClick={() => onOpenChange(false)}>
          <X size={19} />
        </button>
      </header>
      {copied !== undefined && <p role="status" className={copied ? 'sr-only' : 'px-3 py-1 text-sm text-destructive'}>
        {t(copied ? 'artifactCopied' : 'artifactCopyFailed')}
      </p>}
      <article className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-6 md:px-8 md:pt-10">
        <div className="roz-artifact-document mx-auto w-full max-w-[52rem]">
          {deleted || body === null ? <p role="alert">{t(deleted ? 'deletedTask' : 'artifactError')}</p>
            : body === undefined ? <p role="status">{t('common:status.loading')}</p>
            : <TaskMarkdown onNavigate={() => onOpenChange(false)}>{body}</TaskMarkdown>}
        </div>
      </article>
    </>
  );
}

/** RozTaskEventCard uses this row to open an immutable version without navigating away from the transcript. */
export function ArtifactReader(props: ArtifactProps) {
  const { t } = useTranslation('roz');
  const titleId = useId();
  const { title, version, path } = props.artifact;
  return (
    <Dialog>
      <div className="flex min-w-0 items-center rounded-lg border border-border/60 bg-background/70">
        <DialogTrigger aria-haspopup="dialog" title={path ?? title}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-start hover:bg-accent">
          <FileText aria-hidden="true" size={16} className="shrink-0 text-primary" />
          <span className="truncate font-medium">{title}</span>
          {version != null && <span className="shrink-0 rounded bg-muted px-1.5 text-xs text-muted-foreground">v{version}</span>}
        </DialogTrigger>
        {path && <button type="button" title={t('common:fileOperations.copyPath')} aria-label={t('common:fileOperations.copyPath')}
          className={action} onClick={() => void copyTextToClipboard(path)}>
          <Copy size={15} className="text-muted-foreground" />
        </button>}
      </div>
      <DialogContent aria-labelledby={titleId} data-quote-ignore="true" wrapperClassName="z-[100]"
        className="flex h-dvh max-w-none flex-col overflow-hidden rounded-none border-0 md:h-[88dvh] md:w-[94vw] md:max-w-5xl md:rounded-xl md:border">
        <ReaderContent {...props} titleId={titleId} />
      </DialogContent>
    </Dialog>
  );
}
