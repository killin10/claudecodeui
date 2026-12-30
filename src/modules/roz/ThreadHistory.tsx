import { useContext, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Bookmark, Lock, Quote } from 'lucide-react';

import { ReplyHeader } from '@/modules/roz/MessageReplyHeader';
import { highlightTranscriptTarget } from '@/shared/utils';
import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { ArtifactReader } from '@/modules/roz/ArtifactReader';
import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import { useThreads } from '@/modules/roz/context/ThreadContext';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import { api, readApiJson } from '@/shared/api';
import type { RozThreadDetail, RozThreadHistory } from '@shared/roz';

/** RozPage shows only the material resolved by the server for this source, never the latest task. */
export function ThreadSource({ thread }: { thread: RozThreadDetail }) {
  const { t } = useTranslation('roz');
  const { material, source } = thread;
  const fill = useRozWorkspace()?.fillReview;
  const threads = useThreads();
  const followups = useContext(FollowupsContext)!;
  const item = followups.items.find(item => item.id === thread.followupId);
  if (!source) return null;
  if (!material) return <div className="mx-auto max-w-[850px] p-3 text-sm text-muted-foreground">
    {t('threadMissing')} <button className="text-primary" onClick={threads?.create}>{t('threadNew')}</button>
  </div>;
  const saved = item?.anchor.kind === 'main_message' && item.anchor.ref === source.ref;
  const href = saved ? item.source.href : material.href;
  const openFollowup = source.kind === 'followup' && item;
  const body = <>
    <Quote size={15} className="shrink-0 text-teal-600" />
    <div className="min-w-0 flex-1 border-s-2 border-teal-600/40 ps-2">
      <div className="truncate font-semibold" dir="auto">{t(source.kind === 'followup' ? 'threadFollowups' : material.href?.includes('thread=') ? 'threadSide' : 'threadMain')} · {material.title}</div>
      <div className="truncate text-muted-foreground" dir="auto">{material.excerpt}</div>
    </div>
    {(href || openFollowup) && <><span className="hidden sm:inline">{t('followupLocate')}</span><ArrowUpRight size={15} /></>}
  </>;
  const style = 'flex items-center gap-3 rounded-xl bg-muted px-3 py-3 text-xs';
  return <section className="mx-auto w-full max-w-[850px] space-y-1 px-3 pt-2">
    {href ? <Link className={style + ' hover:border-primary/50'} to={href}
      state={{ rozSource: thread.id }}>{body}</Link>
      : openFollowup ? <button className={style + ' w-full text-start'} onClick={() => followups.show(item.id)}>{body}</button>
        : <div className={style}>{body}</div>}
    {item?.point && item.point !== material.excerpt && <p className="truncate px-2 text-xs text-muted-foreground">{item.point}</p>}
    {material.taskId && !!material.artifacts.length && <div className="max-h-[18dvh] space-y-1 overflow-y-auto">
      <ArtifactReader key={material.taskId} artifacts={material.artifacts} taskId={material.taskId} showDiff
        onFill={fill && (markdown => fill(material.taskId!, material.title, markdown))} />
    </div>}
  </section>;
}

/** Standalone archive in RozPage: no native session, composer, or message mutation controls. */
export function ArchivedThread({ thread, author }: { thread: RozThreadDetail; author: string }) {
  const { t } = useTranslation('roz');
  const threads = useThreads()!;
  const followups = useContext(FollowupsContext)!;
  const linked = followups.items.find(item => item.id === thread.followupId);
  // Collect exclusive pages before painting, so the summary stays above the oldest turn.
  const [entries, setEntries] = useState<RozThreadHistory['entries']>();
  // Never display an incomplete history as a successful empty archive.
  const [failed, setFailed] = useState(false);
  // User-requested retry of the frozen archive.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const rows = new Map<number, RozThreadHistory['entries'][number]>();
      let before: number | undefined;
      for (;;) {
        const page: RozThreadHistory = await readApiJson(await api.roz.threadHistory(thread.id, before, { signal }));
        if (signal.aborted) return;
        for (const entry of page.entries) rows.set(entry.id, entry);
        if (page.before === null) break;
        if (!page.entries.length || page.before >= (before ?? Infinity)) throw new Error();
        before = page.before;
      }
      setEntries([...rows.values()].sort((a, b) => a.id - b.id));
    }
    void load().catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [thread.id, attempt]);
  const last = entries?.slice().reverse().find(row => 'kind' in row && row.kind === 'delivery');
  return <div className="flex h-full min-w-0 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[850px] space-y-5 px-3 py-4 [overflow-wrap:anywhere]">
        <section className="space-y-4 rounded-2xl border bg-card p-4 text-sm sm:p-6">
          <span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">{t('threadArchived')}</span>
          <h2 className="text-xl font-semibold">{thread.title}</h2>
          {thread.digest?.summary && <TaskMarkdown>{thread.digest.summary}</TaskMarkdown>}
          {last && 'kind' in last && <>
            <Link className="block text-primary" to={'/roz?thread=' + thread.id + '#roz-event-' + last.id}>
              {t('threadFinal')} · {last.title}</Link>
            <ArtifactReader taskId={last.task} artifacts={last.artifacts} deleted={last.deleted} />
          </>}
          {thread.followupId && followups.active && <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Bookmark size={14} />{t('followupSave')} · {linked?.title ?? '#' + thread.followupId} · {
              t(linked ? linked.state === 'snoozed' ? 'followupLater' : 'followupSaved' : 'followupClosed')}
          </span>}
        </section>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <hr className="flex-1" />{t('conversation')}<hr className="flex-1" />
        </div>
        <ThreadSource thread={thread} />
        {failed ? <button className="text-primary" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>{t('common:buttons.retry')}</button>
          : !entries ? <p role="status">{t('common:status.loading')}</p>
          : entries.map(entry => 'kind' in entry
            ? <section key={entry.id} id={'roz-event-' + entry.id}><RozTaskEventCard event={entry} /></section>
            : <div key={entry.id} id={'roz-message-' + entry.id}
              className={entry.role === 'user' ? 'ms-auto w-fit max-w-[90%] rounded-2xl bg-muted px-4 py-2' : ''}>
              {entry.reply && <ReplyHeader target={entry.reply} author={author} onLocate={() => {
                const ref = entry.reply?.entryId ?? entry.reply?.archiveId;
                const row = ref && document.getElementById('roz-message-' + ref);
                if (row) highlightTranscriptTarget(row);
              }} />}
              <TaskMarkdown>{entry.body}</TaskMarkdown>
            </div>)}
      </div>
    </div>
    <footer className="mx-auto my-3 flex w-[calc(100%-24px)] max-w-[850px] shrink-0 items-center gap-3 rounded-xl bg-muted p-3 text-sm text-muted-foreground">
      <Lock size={15} />{t('threadReadOnly')}
      <button className="ms-auto rounded-lg bg-foreground px-3 py-2 font-medium text-background" disabled={threads.busy}
        onClick={() => threads.manage('restore')}>{t('threadRestore')}</button>
    </footer>
  </div>;
}
