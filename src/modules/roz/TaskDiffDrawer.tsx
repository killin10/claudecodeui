import { FileCode2, FolderGit2, GitBranch, MessageSquareText } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useReviewScroll } from '@/modules/roz/hooks/useReviewScroll';
import { ReviewLine } from '@/modules/roz/ReviewNotes';
import { api, readApiJson } from '@/shared/api';
import type { RozTaskDiff } from '@shared/roz';

function Stats({ added, removed }: { added: number; removed: number }) {
  return <span className="inline-flex gap-2 font-mono"><span className="text-green-800 dark:text-green-300">+{added}</span>
    <span className="text-red-700 dark:text-red-300">−{removed}</span></span>;
}

// Count only lines inside hunks. File headers and Git's missing-newline marker have no line number.
function Patch({ file }: { file: RozTaskDiff['files'][number] }) {
  const { t } = useTranslation('roz');
  const rows = file.patch.split('\n');
  let old = 0, next = 0, inHunk = false;
  return <section className="overflow-hidden rounded-lg border">
    <h3 className="break-all bg-muted/50 px-3 py-2 font-mono font-semibold">{file.path}</h3>
    {file.binary ? <p className="p-3">{t('binaryFile')}</p> : rows.slice(0, 3000).map((raw, index) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        old = Number(hunk[1]); next = Number(hunk[2]); inHunk = true;
        return <div key={index} className="break-all bg-primary/10 px-3 py-1.5 font-mono text-primary">{raw}</div>;
      }
      if (!inHunk || !/^[ +\-]/.test(raw)) return raw && <div key={index} className="break-all px-3 font-mono text-muted-foreground">{raw}</div>;
      const sign = raw[0];
      const before = sign === '+' ? null : old++;
      const after = sign === '-' ? null : next++;
      return <ReviewLine key={index} path={file.path} line={after ?? before!} code={raw.slice(0, 320)}
        className={`roz-diff-line ${sign === '+' ? 'add' : sign === '-' ? 'del' : ''}`}>
        <span>{before}</span><span>{after}</span><span>{sign}</span><code>{raw.slice(1)}</code>
      </ReviewLine>;
    })}
    {(file.truncated || rows.length > 3000) && <p className="p-3 text-amber-800 dark:text-amber-300">{t('partialDiff')}</p>}
  </section>;
}

/** ArtifactReader loads only the selected task's checkout and releases pending requests on close. */
export function TaskDiffDrawer({ taskId, editing, standalone, lastCommit, path, counts, onSelect }: {
  taskId: string; editing: boolean; standalone: boolean; lastCommit: boolean; path: string | null;
  counts: ReadonlyMap<string, number>;
  onSelect: (lastCommit: boolean, path?: string) => void;
}) {
  const { t } = useTranslation('roz');
  // Undefined is loading. A failed read never reuses another task's patch.
  const [diff, setDiff] = useState<RozTaskDiff | null>();
  const file = diff?.files.find(row => row.path === path) ?? diff?.files[0];
  const root = useReviewScroll<HTMLDivElement>(standalone && file
    ? [taskId, lastCommit ? 'last_commit' : 'workspace', file.path] : undefined);
  // Keep the default file stable across refreshes even when the checkout gains earlier paths.
  useEffect(() => {
    if (standalone && file && !path) onSelect(lastCommit, file.path);
  }, [standalone, file, path, lastCommit, onSelect]);
  const selected = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = selected.current;
    const list = button?.parentElement;
    if (!button || !list) return;
    const top = button.offsetTop - list.scrollTop;
    if (top < 0 || top + button.offsetHeight > list.clientHeight) list.scrollTop = button.offsetTop;
    if (!standalone && root.current) {
      const patch = root.current.querySelector('.roz-diff-patch');
      if (patch) patch.scrollTop = 0;
    }
  }, [file, root, standalone]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.roz.taskDiff(taskId, { signal, scope: lastCommit ? 'last_commit' : undefined }).then(res => readApiJson<RozTaskDiff>(res))
      .then(data => { if (!signal.aborted) setDiff(data); }).catch(() => { if (!signal.aborted) setDiff(null); });
    return () => controller.abort();
  }, [taskId, lastCommit]);
  const switchButton = <button type="button" disabled={editing} onClick={() => onSelect(!lastCommit)}
    className="rounded-md border px-3 py-1.5 font-medium text-primary hover:bg-accent disabled:opacity-50">
    {lastCommit ? t('diffBack') : t('diffShowLast')}
  </button>;
  if (!diff) return <div className="flex-1 space-y-3 p-5 text-xs">
    <p role="status">{t(diff === null ? 'diffUnavailable' : 'common:status.loading')}</p>
    {lastCommit && switchButton}
  </div>;
  const { files, repo, branch, worktree, base, baseline, head, mode, status } = diff;
  const range = status === 'ok' && mode && mode !== 'workspace' && base && head;
  const clean = mode === 'workspace' && head && base === head;
  const totals = files.reduce((sum, row) => ({ added: sum.added + row.added, removed: sum.removed + row.removed }), { added: 0, removed: 0 });
  return <div ref={root} className="roz-diff min-h-0 flex-1 overflow-auto overscroll-contain text-xs leading-relaxed" dir="ltr">
    <div className="space-y-1.5 break-all border-b p-4 sm:px-6">
      <h3 className="flex flex-wrap items-center gap-2 font-semibold"><FolderGit2 size={16} />{repo}
        {branch && <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-1"><GitBranch size={14} />{branch}</span>}
      </h3>
      {worktree && <div>Worktree · <code>{worktree}</code></div>}
      {range ? <div className="flex flex-wrap items-center gap-2">
        {mode === 'last_commit' ? 'HEAD~1..HEAD' : t('diffTaskRange')}
        <code title={base + '..' + head}>{base.slice(0, 7)}..{head.slice(0, 7)}</code>
      </div> : base && status === 'ok' && <div>{t('worktreeBaseline')} · <code title={base}>
        {worktree ? `merge-base(${baseline || base.slice(0, 10)}, HEAD) · ` : base === head ? 'HEAD · ' : ''}{base.slice(0, 10)}
      </code></div>}
      {mode === 'cleaned_worktree' && status === 'ok' && <p>{t('diffRecovered')}</p>}
      {lastCommit && switchButton}
      {status !== 'ok' && <p role="status" className="rounded-lg bg-amber-500/10 p-2 text-amber-800 dark:text-amber-300">
        {t(status === 'no_parent' ? 'diffNoParent' : status === 'worktree_cleaned' ? 'worktreeRemoved' : status === 'not_git_repo' ? 'notGit' : 'diffUnavailable')}
      </p>}
    </div>
    {diff.truncated && <p className="px-4 pt-2 text-amber-800 dark:text-amber-300">{t('partialDiff')}</p>}
    <div className={file ? 'roz-diff-body' : 'space-y-3 p-4'}>
      {status === 'ok' && !file && !diff.truncated && (clean ? <>
        <p role="status">{t('diffClean', { sha: head.slice(0, 7) })}</p>
        {switchButton}
      </> : <p>{t('noDiff')}</p>)}
      {file && <>
        <div className="roz-diff-files overflow-hidden rounded-lg border">
          <div className="flex gap-3 bg-muted/50 px-3 py-2 font-medium">{t('changedFilesCount', { count: files.length })}<Stats {...totals} /></div>
          <div className="roz-diff-list relative max-h-[25dvh] overflow-auto overscroll-contain">
            {files.map(row => <button type="button" key={row.path} ref={row === file ? selected : undefined}
              disabled={editing} aria-pressed={row === file} title={row.path} onClick={() => onSelect(lastCommit, row.path)}
              className="flex w-full items-center gap-2 border-s-[3px] border-transparent px-3 py-1.5 hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary">
              <FileCode2 size={14} /><span className="flex-1 truncate text-left font-mono">{row.path}</span>
              {counts.has(row.path) && <span className="inline-flex items-center gap-1 text-primary"
                aria-label={t('noteCount', { count: counts.get(row.path) })}>
                <MessageSquareText size={13} />{counts.get(row.path)}
              </span>}
              {row.truncated && <span className="text-amber-800 dark:text-amber-300" title={t('partialDiff')}>…</span>}
              {row.binary ? t('binaryFile') : <Stats {...row} />}
            </button>)}
          </div>
        </div>
        <div className="roz-diff-patch"><Patch key={file.path} file={file} /></div>
      </>}
    </div>
  </div>;
}
