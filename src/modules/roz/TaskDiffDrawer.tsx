import { FileCode2, FolderGit2, GitBranch, MessageSquareText } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useReviewScroll } from '@/modules/roz/hooks/useReviewScroll';
import { ReviewLine } from '@/modules/roz/ReviewNotes';
import { api, readApiJson } from '@/shared/api';
import type { RozTaskDiff, RozTaskDiffFile } from '@shared/roz';

function Stats({ added, removed }: { added: number; removed: number }) {
  return <span className="inline-flex gap-2 font-mono"><span className="text-green-800 dark:text-green-300">+{added}</span>
    <span className="text-red-700 dark:text-red-300">−{removed}</span></span>;
}

const STEP = 20;
type Gap = { before: number; start: number; end?: number; header?: string };
type PatchRow = Gap | { raw: string; before?: number | null; after?: number | null };

// Gap bounds are half-open, in new-file coordinates. Keep the old start too:
// each preceding hunk can change the offset between the two sides.
function parsePatch(file: RozTaskDiff['files'][number]) {
  const rows: PatchRow[] = [];
  const patch = file.patch.split('\n', 3001);
  const partial = file.truncated || patch.length > 3000;
  let before = 1, after = 1, inHunk = false, trailing = 0;
  for (const raw of patch.slice(0, 3000)) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      // For a zero-length side Git gives the preceding line, not the first line.
      const old = Number(hunk[1]) + Number(hunk[2] === '0');
      const next = Number(hunk[3]) + Number(hunk[4] === '0');
      rows.push({ header: raw, before, start: after, end: next });
      before = old;
      after = next;
      inHunk = true;
      trailing = 0;
    } else if (inHunk && /^[ +\-]/.test(raw)) {
      rows.push({ raw, before: raw[0] === '+' ? null : before++, after: raw[0] === '-' ? null : after++ });
      trailing = raw[0] === ' ' ? trailing + 1 : 0;
    } else if (raw) {
      rows.push({ raw });
      trailing = 0;
    }
  }
  // If the optional numstat failed, resolve a possible tail on first expansion.
  if (trailing >= 3) rows.push({ before, start: after, end: file.newLines == null ? undefined : file.newLines + 1 });
  return { rows, partial };
}

function Patch({ taskId, lastCommit, editing, file }: {
  taskId: string; lastCommit: boolean; editing: boolean; file: RozTaskDiff['files'][number];
}) {
  const { t } = useTranslation('roz');
  const { rows, partial } = useMemo(() => parsePatch(file), [file]);
  // Cache only the mounted file. Closing, changing file, task or scope unmounts this patch.
  const [content, setContent] = useState<RozTaskDiffFile>();
  // A failed read keeps the original patch interactive and can be retried.
  const [request, setRequest] = useState<'loading' | 'failed'>();
  // Each gap opens independently from either edge. Full view discards these offsets on collapse.
  const [opened, setOpened] = useState<'all' | Record<number, { up: number; down: number }>>({});
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);

  async function expand(gap?: Gap, direction: 'up' | 'down' = 'down') {
    if (pending.current) return;
    let loaded = content;
    if (!loaded) {
      const controller = new AbortController();
      pending.current = controller;
      setRequest('loading');
      try {
        const res = await api.roz.taskDiffFile(taskId, file.path, {
          signal: controller.signal, scope: lastCommit ? 'last_commit' : undefined,
        });
        const data = await readApiJson<RozTaskDiffFile>(res);
        if (controller.signal.aborted) return;
        // Don't splice a newer working copy into a stale patch.
        if (!data.binary) {
          if (!data.truncated && file.newLines != null && file.newLines !== data.lines.length) throw new Error();
          for (const row of rows) {
            if (!('raw' in row) || !row.after || (data.truncated && row.after > data.lines.length)) continue;
            if (data.lines[row.after - 1]?.replace(/\r$/, '') !== row.raw.slice(1).replace(/\r$/, '')) throw new Error();
          }
        }
        loaded = data;
        setContent(data);
        setRequest(undefined);
      } catch {
        if (!controller.signal.aborted) setRequest('failed');
        return;
      } finally { pending.current = undefined; }
    }
    if (loaded.binary) return;
    if (!gap) { setOpened('all'); return; }
    // The first request can reveal that the prefix never reaches the next hunk.
    if (direction === 'up' && (gap.end == null || gap.end > loaded.lines.length + 1)) return;
    setOpened(current => {
      if (current === 'all') return current;
      const edges = current[gap.start] ?? { up: 0, down: 0 };
      return { ...current, [gap.start]: { ...edges, [direction]: edges[direction] + STEP } };
    });
  }

  const lines = content?.lines;
  const limit = lines ? lines.length + 1 : Infinity;
  const expandable = !file.binary && !partial && !content?.binary;
  const gaps = rows.filter((row): row is Gap => 'start' in row && row.start < Math.min(row.end ?? limit, limit));
  // Upward expansion is anchored to the actual hunk, never to the truncation point.
  function gapWindow(gap: Gap) {
    const end = Math.min(gap.end ?? limit, limit);
    const edges = opened === 'all' ? undefined : opened[gap.start];
    const left = Math.min(end, gap.start + (edges?.down ?? 0));
    const up = end === gap.end ? edges?.up ?? 0 : 0;
    const right = opened === 'all' ? left : Math.max(left, end - up);
    return { end, left, right, remaining: right - left };
  }
  const full = gaps.length > 0 && gaps.every(gap => gapWindow(gap).remaining === 0);
  const disabled = editing || request === 'loading';
  const action = 'rounded px-2 py-1 font-medium text-primary hover:bg-primary/10 disabled:opacity-50';

  function renderGap(gap: Gap) {
    const { start, header, before } = gap;
    const { end, left, right, remaining } = gapWindow(gap);
    function context(from: number, to: number) {
      return lines?.slice(from - 1, to - 1).map((line, i) =>
        <ReviewLine key={from + i} path={file.path} before={before + from + i - start} after={from + i} raw={' ' + line} />);
    }
    return <>
      {context(start, left)}
      {expandable && remaining > 0 && <div className="flex flex-wrap gap-2 border-y border-primary/10 bg-primary/5 px-1 py-0.5">
        {remaining <= STEP ? <button type="button" className={action} disabled={disabled}
          onClick={() => void expand(gap)}>{t('diffExpandLines', { count: remaining })}</button> : <>
          {(start > 1 || end !== gap.end) && <button type="button" className={action} disabled={disabled}
            onClick={() => void expand(gap, 'down')}>{t('diffExpandDown', { count: STEP })}</button>}
          {header && end === gap.end && <button type="button" className={action} disabled={disabled}
            onClick={() => void expand(gap, 'up')}>{t('diffExpandUp', { count: STEP })}</button>}
        </>}
      </div>}
      {context(right, end)}
      {header && (!full || end !== gap.end) && <div className="break-all bg-primary/10 px-3 py-1.5 font-mono text-primary">{header}</div>}
    </>;
  }

  return <section className="overflow-hidden rounded-lg border">
    <h3 className="flex items-center gap-2 bg-muted/50 px-3 py-2 font-semibold">
      <span className="min-w-0 flex-1 break-all font-mono">{file.path}</span>
      {expandable && gaps.length > 0 && <button type="button" className={action + ' shrink-0'} disabled={disabled}
        onClick={() => full ? setOpened({}) : void expand()}>{t(full ? 'diffChangesOnly' : 'diffExpandFile')}</button>}
    </h3>
    {request && <p role="status" className="p-3 text-muted-foreground">{t(request === 'loading' ? 'common:status.loading' : 'diffContextError')}</p>}
    {content?.truncated && <p role="status" className="p-3 text-amber-800 dark:text-amber-300">{t('diffContextPartial')}</p>}
    {(file.binary || content?.binary) && <p className="p-3">{t('binaryFile')}</p>}
    {!file.binary && rows.map((row, index) => {
      if ('start' in row) return <Fragment key={index}>{renderGap(row)}</Fragment>;
      if (row.before === undefined) return <div key={index} className="break-all px-3 font-mono text-muted-foreground">{row.raw}</div>;
      return <ReviewLine key={index} path={file.path} before={row.before} after={row.after!} raw={row.raw} />;
    })}
    {partial && <p className="p-3 text-amber-800 dark:text-amber-300">{t('partialDiff')}</p>}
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
        <div className="roz-diff-patch"><Patch key={file.path} file={file} taskId={taskId} lastCommit={lastCommit} editing={editing} /></div>
      </>}
    </div>
  </div>;
}
