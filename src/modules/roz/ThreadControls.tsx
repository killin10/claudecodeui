import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Archive, ArrowLeft, Check, ChevronDown, Ellipsis, GitFork, MessageCircle, Plus, X } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import { ThreadContext, useThreads } from '@/modules/roz/context/ThreadContext';
import { useRozOverview } from '@/modules/roz/hooks/useRozOverview';
import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { RozMessageDot } from '@/modules/roz/RozMessageDot';
import { TaskStatus } from '@/modules/roz/TaskStatus';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { taskDisplayStatus, type RozTask, type RozThread, type RozThreadDetail, type RozThreadSource } from '@shared/roz';

const row = 'flex min-h-12 w-full items-center gap-2 rounded-xl px-3 text-start text-sm hover:bg-muted disabled:opacity-50';
const primary = 'rounded-lg bg-foreground px-3 py-2 text-sm font-medium text-background disabled:opacity-50';
type Blocker = { taskId?: string; eventId?: number; url: string };
type Mode = 'open' | 'archived' | 'more' | 'new' | 'rename' | 'archive' | 'blocked' | 'error' | 'missing';

function ThreadList({ archived, change, close }: { archived: boolean; change: (mode: Mode) => void; close: () => void }) {
  const { t } = useTranslation('roz');
  const { threadId, select, create } = useThreads()!;
  const { threads, unreadIds } = useMainPresence();
  const { mainPending, mainRunning } = useRozOverview();
  // Pages belong to a single snapshot. Reopening the menu always reads server order.
  const [items, setItems] = useState<RozThread[]>();
  // Distinguish a load failure from a genuinely empty archive.
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController>();
  const load = useCallback(async () => {
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    const { signal } = current;
    try {
      const all = new Map<string, RozThread>();
      let offset = 0;
      while (!signal.aborted) {
        const page = await readApiJson<{ items: RozThread[]; nextOffset: number | null }>(
          await api.roz.threads(archived ? 'archived' : 'open', offset, { signal }));
        if (signal.aborted) return;
        for (const item of page.items) all.set(item.id, item);
        if (page.nextOffset === null) break;
        if (!(page.nextOffset > offset)) throw new Error();
        offset = page.nextOffset;
      }
      if (!signal.aborted) {
        setItems([...all.values()]);
        setFailed(false);
      }
    } catch {
      if (!signal.aborted) setFailed(true);
    }
  }, [archived]);
  useLayoutEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);
  useRealtimePolling({ onRefresh: load, eventDebounceMs: 150, onEvent(event, refresh) {
    if (['roz_thread_changed', 'roz_main_turn_settled', 'roz_task_event', 'websocket_reconnected'].includes(event.kind ?? '')) refresh();
  } });
  function entry(title: string, id?: string, updated?: number) {
    const current = id === threadId;
    const status = id ? threads?.find(item => item.threadId === id) : { pending: mainPending, running: mainRunning };
    const Icon = id ? GitFork : MessageCircle;
    return <button key={id ?? 'main'} className={row + (current ? ' bg-muted font-medium' : '')}
      aria-current={current || undefined} onClick={() => select(id)}>
      <Icon size={15} className="shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-2">
        <span className="min-w-0 grow basis-36 [overflow-wrap:anywhere]">
          <bdi className="font-medium">{title}</bdi>
          {!!updated && <time className="block pt-1 text-xs text-muted-foreground">
            {new Date(updated).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </time>}
        </span>
        <span className="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 whitespace-nowrap text-xs empty:hidden">
          {!!status?.running && <span className="shrink-0 text-muted-foreground">{t('statusActive', { count: status.running })}</span>}
          {unreadIds?.has(id ?? '') && <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-teal-500/[0.12] px-2 py-0.5 font-medium text-teal-800 dark:text-teal-300">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-teal-600 dark:bg-teal-400" />
            {t('unread')}
          </span>}
          {!!status?.pending && <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300">
            {t('statusWaiting', { count: status.pending })}</span>}
        </span>
      </span>
      {current && <Check size={16} className="shrink-0 text-primary" />}
    </button>;
  }
  return <>
    <div className="mx-auto mb-1 h-1 w-9 rounded-full bg-muted-foreground/50 min-[701px]:hidden" />
    <div className="flex items-center justify-between px-3 py-1">
      <h2 className="font-semibold">{t('threadSwitch')}</h2>
      <button className="p-2" aria-label={t('common:buttons.close')} onClick={close}><X size={16} /></button>
    </div>
    {archived ? <button className={row} onClick={() => change('open')}><ArrowLeft size={16} />{t('threadArchived')}</button> : <>
      {entry(t('threadMain'))}
      <div className="mt-1 flex items-center justify-between border-t px-3 text-xs">
        <strong className="text-muted-foreground">{t('threadList')} {items?.length}</strong>
        <button className="flex min-h-11 items-center gap-1 text-primary" onClick={create}><Plus size={14} />{t('threadNew')}</button>
      </div>
    </>}
    {failed ? <button className={row} onClick={load}>{t('common:buttons.retry')}</button>
      : !items ? <p className="p-3 text-xs">{t('common:status.loading')}</p>
      : items.length ? items.map(item => entry(item.title, item.id, item.updatedAt))
        : <p className="p-4 text-sm text-muted-foreground">{t(archived ? 'threadEmptyArchive' : 'threadEmpty')}</p>}
    {!archived && <div className="mt-1 border-t pt-1">
      <button className={row} onClick={() => change('archived')}><Archive size={16} />{t('threadArchived')}</button>
    </div>}
  </>;
}

/** Single breadcrumb trigger inside RozPage's existing header. */
function ThreadSwitcher({ show }: { show: (mode: Mode, anchor: HTMLElement) => void }) {
  const { t } = useTranslation('roz');
  const { thread, threadId } = useThreads()!;
  const { unreadIds } = useMainPresence();
  const title = thread?.title ?? t(threadId === undefined ? 'threadMain' : 'threadSide');
  return <>
    <button type="button" aria-haspopup="dialog" title={title} aria-label={title}
      className="flex h-8 min-w-0 items-center gap-1 rounded-lg px-1 text-sm font-semibold hover:bg-muted [@container(min-width:32rem)]:max-w-[34%]"
      onClick={e => show('open', e.currentTarget)}>
      <bdi className="truncate">{title}</bdi>
      {unreadIds && [...unreadIds].some(id => id !== (threadId ?? '')) && <RozMessageDot />}
      <ChevronDown size={15} className="shrink-0 text-muted-foreground" />
    </button>
    {thread && !thread.archivedAt && <button type="button" aria-label={t('threadActions')} aria-haspopup="dialog"
      className="grid size-7 shrink-0 place-items-center rounded-lg hover:bg-muted" onClick={e => show('more', e.currentTarget)}>
      <Ellipsis size={16} />
    </button>}
  </>;
}

/** RozPage owns one modal for switching, editing and explicit archive confirmation. */
export function ThreadProvider({ thread, threadId, retry, onSelectChat, tasks, children }: {
  thread?: RozThreadDetail; threadId?: string; retry?: () => void; onSelectChat?: () => void;
  tasks: RozTask[]; children: (trigger: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  const location = useLocation();
  const followups = useContext(FollowupsContext)!;
  const { refreshPresence } = useMainPresence();
  // Place the desktop menu at the triggering breadcrumb, including with the sidebar expanded.
  const [rect, setRect] = useState<DOMRect>();
  // Only a single panel can own focus and its original optimistic concurrency token.
  const [mode, setMode] = useState<Mode>();
  // Do not silently approve a rename or a changed linked Follow-up during confirmation.
  const [snapshot, setSnapshot] = useState<{ thread: RozThreadDetail; label?: string }>();
  // Preserve input across validation until the user cancels or saves.
  const [name, setName] = useState('');
  // A rejected transaction lists only server-provided navigation targets.
  const [blockers, setBlockers] = useState<Blocker[]>([]);
  // Disable repeat submissions while the synchronous lock also covers rapid double clicks.
  const [busy, setBusy] = useState(false);
  const flight = useRef<AbortController>();
  const lastCommand = useRef<{ key: string; token: string }>();
  const close = useCallback(() => {
    flight.current?.abort();
    flight.current = undefined;
    setBusy(false);
    setMode(undefined);
  }, []);
  useLayoutEffect(() => {
    close();
    if (location.state?.rozSwitcher) setMode('open');
    return () => flight.current?.abort();
  }, [location.key, location.state, close]);
  const linked = followups.items.find(item => item.id === thread?.followupId);
  function show(next: Mode, element?: HTMLElement) {
    if (element) setRect(element.getBoundingClientRect());
    if (next === 'new' || next === 'rename') setName(next === 'new' ? '' : thread?.title ?? '');
    if (next === 'new') lastCommand.current = undefined;
    if (thread && (next === 'archive' || next === 'rename')) {
      setSnapshot({ thread: { ...thread, followupVersion: linked?.version ?? thread.followupVersion }, label: linked?.title });
    }
    setMode(next);
  }
  function select(id?: string) {
    close();
    followups.setPanel(false);
    onSelectChat?.();
    navigate(id ? '/roz?thread=' + encodeURIComponent(id) : '/roz');
  }
  async function run(action: 'new' | 'rename' | 'archive' | 'restore', title?: string, source?: RozThreadSource, followupVersion?: number) {
    if (flight.current) return;
    const target = action === 'restore' ? thread : snapshot?.thread;
    const key = JSON.stringify([action, target?.id, target?.version, target?.followupVersion, title, source, followupVersion]);
    if (lastCommand.current?.key !== key) lastCommand.current = { key, token: createClientToken() };
    const clientToken = lastCommand.current.token;
    const controller = new AbortController();
    flight.current = controller;
    const options = { signal: controller.signal };
    setBusy(true);
    try {
      let response: Response;
      if (action === 'new') {
        response = await api.roz.createThread({ clientToken, title, source, followupVersion }, options);
      } else {
        if (!target) return;
        const { id, version, followupId, followupVersion } = target;
        response = await (action === 'rename' ? api.roz.renameThread(id, { clientToken, version, title: title! }, options)
          : action === 'restore' ? api.roz.restoreThread(id, { clientToken, version }, options)
          : api.roz.archiveThread(id, { clientToken, version, followupId, followupVersion }, options));
      }
      const result = await readApiJson<RozThread>(response);
      if (controller.signal.aborted) return;
      if (!result.id || (action !== 'new' && result.id !== target?.id)) throw new Error();
      lastCommand.current = undefined;
      refreshPresence?.();
      void followups.refresh();
      if (action === 'new') {
        if (result.id === threadId) retry?.();
        select(result.id);
      } else {
        close();
        retry?.();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      followups.setPanel(false);
      const failure = error instanceof ApiRequestError ? error : undefined;
      const details = failure?.details as { blockers?: Blocker[]; url?: string } | undefined;
      if (action === 'archive' && (details?.blockers?.length || details?.url)) {
        setBlockers(details.blockers ?? [{ url: details.url! }]);
        show('blocked');
      } else {
        show(source && failure?.status === 404 ? 'missing' : 'error');
        if (failure?.status === 409) {
          retry?.();
          void followups.refresh();
        }
      }
    } finally {
      if (flight.current === controller) {
        flight.current = undefined;
        setBusy(false);
      }
    }
  }
  const menu = mode === 'open' || mode === 'archived' || mode === 'more';
  const width = mode === 'more' ? 224 : 388;
  const position = menu ? { width, top: (rect?.bottom ?? 50) + 6, left: Math.max(10, Math.min(rect?.left ?? 10, window.innerWidth - width - 10)) } : {};
  const title = mode === 'new' || mode === 'missing' ? t('threadNew') : mode === 'rename' ? t('threadRename')
    : mode === 'archive' ? t('threadConfirm') : mode === 'blocked' ? t('threadBlocked')
    : mode === 'more' ? t('threadActions') : t('threadSwitch');
  return <ThreadContext.Provider value={{ thread, threadId, busy, obscured: !!mode || followups.panel, select, create: () => show('new'),
    missing: () => show('missing'),
    open: (source, version, title) => void run('new', title, source, version),
    manage: (action, title) => void run(action, title) }}>
    {children(<ThreadSwitcher show={show} />)}
    <Dialog open={!!mode} onOpenChange={open => { if (!open) close(); }}>
      <DialogContent aria-label={title} style={position}
        animationClassName="" wrapperClassName={menu ? 'z-[110] min-[701px]:[&>div:first-child]:bg-transparent min-[701px]:[&>div:first-child]:backdrop-blur-none' : 'z-[110]'}
        className={'max-h-[86dvh] max-w-[calc(100vw-20px)] overflow-y-auto overscroll-contain rounded-2xl bg-card text-sm text-foreground shadow-xl ' +
          (menu ? 'roz-thread-menu translate-x-0 translate-y-0 p-2' : 'w-[400px] space-y-4 p-5')}>
        {mode === 'open' || mode === 'archived' ? <ThreadList key={mode} archived={mode === 'archived'} change={show} close={close} />
          : mode === 'more' && thread ? <>
            <button className={row} onClick={() => show('rename')}>{t('threadRename')}</button>
            {followups.active && <button className={row} onClick={() => {
              close();
              if (linked) followups.show(linked.id);
              else followups.capture({ kind: 'side_chat', ref: thread.id }, '', thread.title, true);
            }}>{t(linked ? 'followupSaved' : 'followupSave')}</button>}
            <button className={row} disabled={!!thread.followupId && (!followups.mode || followups.failed)}
              onClick={() => show('archive')}>{t('threadArchive')}</button>
          </> : <>
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold">{title}</h2>
              <button aria-label={t('common:buttons.close')} onClick={close}><X size={16} /></button>
            </div>
            {mode === 'new' || mode === 'rename' ? <form className="space-y-3" onSubmit={e => {
              e.preventDefault();
              if (mode === 'new' || name.trim()) void run(mode, name.trim());
            }}>
              <label className="block">{t('followupTitle')}
                <input className="mt-1 w-full rounded-lg border bg-background px-3 py-2" value={name} dir="auto"
                  autoFocus required={mode === 'rename'} placeholder={mode === 'new' ? t('threadAuto') : undefined}
                  onChange={e => setName(Array.from(e.target.value).slice(0, 48).join(''))} />
              </label>
              <button className={primary} disabled={busy || (mode === 'rename' && !name.trim())}>{t(mode === 'new' ? 'threadNew' : 'common:buttons.save')}</button>
            </form> : mode === 'archive' && snapshot ? <>
              <p className="break-words">{snapshot.thread.title}</p>
              {snapshot.thread.followupId && (snapshot.label || followups.mode === 'off') &&
                <p>{t('threadCloseFollowup')} <bdi>{snapshot.label ?? '#' + snapshot.thread.followupId}</bdi></p>}
              <button className={primary} disabled={busy} onClick={() => void run('archive')}>{t('threadConfirmAction')}</button>
            </> : mode === 'blocked' ? blockers.map((item, index) => {
              const task = tasks.find(task => task.id === item.taskId);
              return <Link className={row + ' text-primary'} key={index} to={item.url} onClick={close}>
                {task?.title ?? item.taskId ?? t('conversation')}
                {task ? <TaskStatus status={taskDisplayStatus(task)} /> : item.eventId ? t('waiting') : null}
              </Link>;
            }) : <><p role="alert">{t(mode === 'missing' ? 'threadMissing' : 'followupConflict')}</p>
              {mode === 'missing' && <button className={primary} onClick={() => show('new')}>{t('threadNew')}</button>}</>}
          </>}
      </DialogContent>
    </Dialog>
  </ThreadContext.Provider>;
}
