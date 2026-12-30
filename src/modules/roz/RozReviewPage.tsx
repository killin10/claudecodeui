import { ArrowLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { useAuth } from '@/modules/auth';
import { ReviewSurface } from '@/modules/roz/ArtifactReader';
import { RozPresenceContext } from '@/modules/roz/context/RozPresenceContext';
import { createRozOutputLocationState, reviewHandoffKey, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import type { RozDetail, RozPresence } from '@shared/roz';

/** App mounts this protected route without the workspace, chat binding or task observers. */
export function RozReviewPage() {
  const { taskId } = useParams();
  const { user } = useAuth();
  const owner = String(user?.id ?? user?.username ?? '');
  return owner && taskId ? <TaskReview key={`${owner}:${taskId}`} owner={owner} taskId={taskId} /> : null;
}

function TaskReview({ owner, taskId }: { owner: string; taskId: string }) {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  // Resolve the task through the owner-checked endpoint before exposing even local drafts.
  const [detail, setDetail] = useState<RozDetail | null>();
  // A Side Chat must be in the active set before we offer a writable return path.
  const [threads, setThreads] = useState<RozPresence['threads']>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const data = await readApiJson<RozDetail>(await api.roz.taskDetail(taskId, { signal }));
      if (signal.aborted) return;
      if (data.task.id !== taskId) return setDetail(null);
      setDetail(data);
      if (data.task.originThreadId && !data.task.deletion) {
        const presence = await readApiJson<RozPresence>(await api.roz.presence({ signal }));
        if (!signal.aborted) setThreads(presence.threads);
      }
    }
    void load().catch(() => { if (!signal.aborted) setDetail(current => current ?? null); });
    return () => controller.abort();
  }, [taskId]);

  if (!detail || detail.task.deletion) return <main className="h-dvh bg-card p-6 text-foreground">
    {detail === undefined ? <p role="status">{t('common:status.loading')}</p> : <>
      <p role="alert">{t(detail ? 'deletedTask' : 'taskMissing')}</p>
      <Link to="/roz/tasks" className="text-primary">{t('backToTasks')}</Link>
    </>}
  </main>;

  const { task, artifacts } = detail;
  const showDiff = !!(task.cwd || task.worktree);
  // A bookmark made before switching tabs must not silently advance to a later delivery.
  if (artifacts.length && (!showDiff || params.get('tab') !== 'diff') && !params.has('artifactId')) {
    const next = new URLSearchParams(params);
    next.set('tab', 'artifact');
    next.set('artifactId', artifacts[0].id);
    return <Navigate replace to={{ search: next.toString() }} />;
  }
  const { originThreadId, title } = task;
  const origin = originThreadId ? '/roz?thread=' + encodeURIComponent(originThreadId) : '/roz';
  const writable = !originThreadId || threads?.some(row => row.threadId === originThreadId);
  function returnDraft(feedback: string) {
    const reviewToken = createClientToken();
    try {
      localStorage.setItem(reviewHandoffKey(owner, originThreadId, reviewToken),
        JSON.stringify({ id: taskId, title, feedback, time: Date.now() }));
    } catch { return false; }
    navigate(origin, { state: { reviewToken } });
    return true;
  }
  return <RozPresenceContext.Provider value={{ owner, threads, mainSessionRunning: false, unread: false }}>
    <main className="roz-review-expanded flex h-dvh w-full flex-col overflow-hidden bg-card text-sm text-foreground">
      <div className="flex items-center gap-3 border-b px-4 py-3">
        <Link to={origin} className="flex shrink-0 items-center gap-1 text-primary hover:underline">
          <ArrowLeft size={16} />{t('reviewReturn')}
        </Link>
        <h1 className="min-w-0 flex-1 truncate font-semibold" title={title}>{title}</h1>
        <Link className="shrink-0 text-primary hover:underline" to={rozTaskLink(taskId)}>{t('taskDetails')}</Link>
      </div>
      <ReviewSurface taskId={taskId} artifacts={artifacts} detail={detail} showDiff={showDiff}
        params={params} change={next => setParams(next, { replace: true })}
        onFileOpen={(path, line) => navigate(origin, { state: createRozOutputLocationState(path, line) })}
        onFill={writable ? returnDraft : undefined} />
    </main>
  </RozPresenceContext.Provider>;
}
