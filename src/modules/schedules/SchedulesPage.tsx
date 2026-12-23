import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCircle2, Clock, Plus, RefreshCw, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle, Input, Pill, PillBar, Shimmer } from '@/shared/ui';
import type { Schedule, ScheduleTaskStatus } from '@/shared/types';
import { cn, createClientToken } from '@/shared/utils';
import { ScheduleForm } from '@/modules/schedules/ScheduleForm';
import { ScheduleCard } from '@/modules/schedules/ScheduleCard';
import { useScheduleFeed } from '@/modules/schedules/hooks/useScheduleFeed';
import { scheduleTaskStatus } from '@/modules/schedules/utils/scheduleTiming';

type Confirmation =
  | { task: Schedule; kind: 'delete' }
  | { task: Schedule; kind: 'rotate'; archivePrevious: boolean; clientToken: string };

type StatusFilter = 'all' | 'attention' | ScheduleTaskStatus;
const STATUS_FILTERS: StatusFilter[] = ['all', 'attention', 'enabled', 'paused', 'completed'];

const needsAttention = ({ lastState }: Schedule) =>
  lastState === 'failed' || lastState === 'interrupted' || lastState === 'waiting-for-input';

function priority(task: Schedule) {
  if (needsAttention(task)) return 0;
  if (task.lastState === 'running' || task.lastState === 'queued') return 1;
  return { enabled: 2, paused: 3, completed: 4 }[scheduleTaskStatus(task)];
}

// The list API exposes the last state, not the last execution time. Break ties by next run and stable id.
const compareTasks = (left: Schedule, right: Schedule) => (
  priority(left) - priority(right)
  || (left.nextRunAt ?? '\uffff').localeCompare(right.nextRunAt ?? '\uffff')
  || left.name.localeCompare(right.name)
  || left.scheduleId.localeCompare(right.scheduleId)
);

/** ProjectMainRegion renders schedules in the workspace, retaining the sidebar and global controls. */
export function SchedulesPage({ mobileMenu }: { mobileMenu?: ReactNode }) {
  const { t } = useTranslation('schedules');
  const [params, setSearchParams] = useSearchParams();
  const fetchSchedulesPage = useCallback(
    async (token?: string) =>
      readApiJson<{ items: Schedule[]; nextToken: string | null }>(await api.schedules.list(token)),
    [],
  );
  const data = useScheduleFeed(fetchSchedulesPage, { allPages: true });
  const counts = useMemo(() => {
    const result = { all: data.items.length, attention: 0, enabled: 0, paused: 0, completed: 0 };
    for (const task of data.items) {
      result[scheduleTaskStatus(task)]++;
      if (needsAttention(task)) result.attention++;
    }
    return result;
  }, [data.items]);
  const requested = params.get('status');
  const statusFilter = STATUS_FILTERS.find(value => value === requested) ?? 'all';

  function changeFilter(value: StatusFilter) {
    const next = new URLSearchParams(params);
    if (value === 'all') next.delete('status');
    else next.set('status', value);
    setSearchParams(next);
  }

  // Snapshot the session or task once so a live feed update cannot overwrite the draft.
  const [editing, setEditing] = useState<Schedule | { initialSessionId: string } | null>(null);
  const requestedSessionId = params.get('sessionId');
  if (requestedSessionId && !editing) setEditing({ initialSessionId: requestedSessionId });
  const creating = editing && 'initialSessionId' in editing;
  useEffect(() => {
    const next = new URLSearchParams(params);
    if (requestedSessionId) next.delete('sessionId');
    // Never leave a hidden, empty attention tab selected, including after a successful retry.
    if (statusFilter === 'attention' && data.page && !counts.attention) next.delete('status');
    if (next.toString() !== params.toString()) setSearchParams(next, { replace: true });
  }, [params, requestedSessionId, setSearchParams, statusFilter, data.page, counts.attention]);

  const canClose = useRef<() => boolean>(null);
  function closeEditor() {
    if (canClose.current && !canClose.current()) return;
    setEditing(null);
  }
  // A new manual submission remounts even an already open history, retiring its old requests.
  const [history, setHistory] = useState<{ id: string; submission?: string } | null>(null);
  // Mutation failures remain visible independently from background fetches and delete errors.
  const [error, setError] = useState('');
  // A confirmation failure belongs to its dialog even if another card finishes concurrently.
  const [confirmError, setConfirmError] = useState('');
  // Multiple rows can be pending independently, including across filter changes.
  const [busyIds, setBusyIds] = useState<string[]>([]);
  // A fresh notice restarts the dismissal timer even for repeated actions on the same task.
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3600);
    return () => clearTimeout(timer);
  }, [notice]);
  // Freeze the confirmed revision and keep the same token for retries of the same choice.
  const [pending, setPending] = useState<Confirmation | null>(null);
  // Free-text filter over task names, prompts and session titles; local to this page.
  const [search, setSearch] = useState('');
  const confirming = pending !== null && busyIds.includes(pending.task.scheduleId);
  const runTokens = useRef(new Map<string, string>());
  // A late submission may refresh its own drawer but must not undo newer navigation.
  const pendingHistory = useRef<string | null>(null);
  useEffect(() => { pendingHistory.current = null; }, [params]);

  const tasks = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const visible = data.items.filter((task) => (
      (statusFilter === 'all' || (statusFilter === 'attention' ? needsAttention(task) : scheduleTaskStatus(task) === statusFilter))
      && (!needle || [task.name, task.message, task.sessionTitle ?? '', task.projectPath ?? ''].some((text) => text.toLowerCase().includes(needle)))
    ));
    return visible.sort(compareTasks);
  }, [data.items, search, statusFilter]);
  const isFiltered = Boolean(search.trim()) || statusFilter !== 'all';

  async function action(input: Confirmation | { task: Schedule; kind: 'pause' | 'resume' | 'run' }) {
    const { task, kind } = input;
    const id = task.scheduleId;
    if (busyIds.includes(id)) return;
    setBusyIds(current => [...current, id]);
    const reportError = kind === 'delete' || kind === 'rotate' ? setConfirmError : setError;
    reportError('');
    try {
      if (kind === 'delete') {
        await readApiJson(await api.schedules.remove(task.scheduleId));
        setPending(null);
      } else if (kind === 'rotate') {
        const result = await readApiJson<{ previousSessionArchived: boolean }>(
          await api.schedules.action(id, 'rotate-session', {
            revision: task.revision, archivePrevious: input.archivePrevious, clientToken: input.clientToken,
          }),
        );
        setPending(null);
        setNotice({ text: t(result.previousSessionArchived ? 'feedback.rotatedArchived' : 'feedback.rotated') });
      } else {
        if (kind === 'run') {
          if (!runTokens.current.has(id)) runTokens.current.set(id, createClientToken());
          pendingHistory.current = id;
        }
        await readApiJson(
          await api.schedules.action(
            id,
            kind,
            kind === 'run' ? { clientToken: runTokens.current.get(id) } : {},
          ),
        );
        if (kind === 'run') {
          const updated = { id, submission: runTokens.current.get(id) };
          runTokens.current.delete(id);
          if (pendingHistory.current === id) {
            // Queuing clears a previous failure and can move a paused one-off to completed.
            if (statusFilter === 'attention' || (statusFilter === 'paused' && task.runAt)) changeFilter('all');
            setHistory(updated);
          } else {
            setHistory(current => current?.id === id ? updated : current);
          }
        }
        setNotice({ text: t(`feedback.${kind}`, { name: task.name }) });
      }
      await data.refresh();
    } catch (e) {
      const code = kind === 'rotate' && e instanceof ApiRequestError ? e.code : undefined;
      if (code === 'SESSION_SHARED') reportError(t('rotateShared'));
      else if (code === 'SESSION_BUSY' && kind === 'rotate' && input.archivePrevious)
        reportError(t('rotateBusy'));
      else reportError((e as Error).message);
    } finally {
      setBusyIds(current => current.filter(value => value !== id));
    }
  }

  const listError = error || data.error;

  return (
    <main className="relative flex h-full min-h-0 min-w-0 flex-col bg-muted/30 text-sm text-foreground">
      <header className="pwa-header-safe flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card px-3 py-2 sm:px-5 sm:py-3">
        <div className="flex min-w-0 items-center gap-2">
          {mobileMenu}
          <Clock className="hidden h-7 w-7 shrink-0 rounded-lg bg-muted p-1.5 sm:block" />
          <h1 className="truncate text-sm font-semibold">{t('title')}</h1>
          {data.page && (
            <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
              {t('summary', { total: counts.all, enabled: counts.enabled, attention: counts.attention })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 px-0 text-muted-foreground"
            onClick={() => void data.refresh()}
            aria-label={t('refresh')}
            title={t('refresh')}
          >
            <RefreshCw />
          </Button>
          <Button size="sm" className="h-8 rounded-lg text-xs" onClick={() => setEditing({ initialSessionId: '' })}>
            <Plus />
            {t('create')}
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:px-6 sm:py-5">
        <div className="mx-auto max-w-5xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <PillBar className="max-w-full overflow-x-auto rounded-xl border bg-card">
              {STATUS_FILTERS.map(filter => {
                if (filter === 'attention' && !counts.attention) return null;
                const active = statusFilter === filter;
                return (
                  <Pill
                    key={filter}
                    isActive={active}
                    aria-pressed={active}
                    className={cn(
                      'gap-1 px-1.5 py-1.5 text-xs sm:gap-1.5 sm:px-2.5',
                      active ? 'bg-muted font-semibold shadow-none ring-0' : 'hover:bg-muted/60',
                      filter === 'attention' && 'text-red-700 dark:text-red-300',
                    )}
                    onClick={() => changeFilter(filter)}
                  >
                    {t(`filters.${filter}`)}
                    <span className={cn(
                      'min-w-[18px] rounded-full px-1 text-[11px] leading-[18px] tabular-nums',
                      active ? 'bg-card' : 'bg-muted/50',
                      filter === 'attention' && 'bg-red-50 dark:bg-red-950/60',
                    )}>{counts[filter]}</span>
                  </Pill>
                );
              })}
            </PillBar>
            <div className="relative w-full sm:w-[280px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('filterPlaceholder')}
                aria-label={t('filterPlaceholder')}
                className="h-9 rounded-lg bg-card px-8 text-[13px]"
              />
              {search && (
                <Button variant="ghost" size="icon" className="absolute right-1 top-1 h-7 w-7"
                  aria-label={t('clearSearch')} onClick={() => setSearch('')}>
                  <X />
                </Button>
              )}
            </div>
          </div>

          {notice && (
            <div role="status" className="sticky top-0 z-10 flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{notice.text}</span>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('common:buttons.close')} onClick={() => setNotice(null)}><X /></Button>
            </div>
          )}
          {listError && (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {listError}
            </p>
          )}
          {data.loading && (
            <p className="py-6 text-center text-sm"><Shimmer>{t('loading')}</Shimmer></p>
          )}
          {!data.loading && !data.error && data.items.length === 0 && (
            <div className="rounded-lg border border-dashed border-border/70 bg-muted/15 px-4 py-10 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-muted-foreground">
                <Clock className="h-5 w-5" />
              </div>
              <p className="mt-3 text-sm font-medium text-foreground">{t('empty')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('intro')}</p>
              <Button size="sm" className="mt-4" onClick={() => setEditing({ initialSessionId: '' })}>
                <Plus />
                {t('create')}
              </Button>
            </div>
          )}
          {!data.loading && data.items.length > 0 && tasks.length === 0 && isFiltered && (
            <div className="space-y-3 rounded-xl border border-dashed bg-card/60 px-4 py-8 text-center text-sm text-muted-foreground">
              <p>{t('noMatches')}</p>
              <Button size="sm" variant="outline" onClick={() => { setSearch(''); changeFilter('all'); }}>
                {t('resetFilters')}
              </Button>
            </div>
          )}

          <div className="space-y-2.5">
            {tasks.map((task) => (
              <ScheduleCard
                key={task.scheduleId}
                task={task}
                busy={busyIds.includes(task.scheduleId)}
                expanded={history?.id === task.scheduleId}
                historyKey={history?.submission}
                onEdit={() => setEditing(task)}
                onAction={(kind) => void action({ task, kind })}
                onHistory={() => {
                  pendingHistory.current = null;
                  setHistory(history?.id === task.scheduleId ? null : { id: task.scheduleId });
                }}
                onRotate={() => {
                  setConfirmError('');
                  setPending({ task, kind: 'rotate', archivePrevious: true, clientToken: createClientToken() });
                }}
                onDelete={() => {
                  setConfirmError('');
                  setPending({ task, kind: 'delete' });
                }}
              />
            ))}
          </div>
        </div>
      </div>

      <Dialog open={editing !== null} onOpenChange={open => { if (!open) closeEditor(); }}>
        <DialogContent
          aria-label={t(creating ? 'create' : 'edit')}
          className="top-[calc((100dvh-var(--keyboard-height,0px))/2)] flex max-h-[calc(100dvh-var(--keyboard-height,0px)-2rem)] w-[calc(100%-2rem)] max-w-[620px] overflow-hidden bg-card"
        >
          {editing && (
            <ScheduleForm
              task={'scheduleId' in editing ? editing : null}
              initialSessionId={'initialSessionId' in editing ? editing.initialSessionId : ''}
              onClose={closeEditor}
              canCloseRef={canClose}
              onSaved={() => {
                setEditing(null);
                setNotice({ text: t('feedback.saved') });
                void data.refresh();
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !confirming) setPending(null);
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-y-auto p-5">
          <DialogTitle className="not-sr-only break-words text-base font-semibold text-foreground">
            {t(pending?.kind ?? 'delete')} · {pending?.task.name}
          </DialogTitle>
          <p className="mt-2 text-sm text-muted-foreground">{t(pending?.kind === 'rotate' ? 'rotateConfirm' : 'deleteConfirm')}</p>
          {pending?.kind === 'rotate' && (
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={pending.archivePrevious}
                disabled={confirming}
                onChange={event => {
                  setPending({ ...pending, archivePrevious: event.target.checked, clientToken: createClientToken() });
                  setConfirmError('');
                }}
              />
              {t('archivePrevious')}
            </label>
          )}
          {confirmError && (
            <p role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {confirmError}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={confirming}
              onClick={() => setPending(null)}
            >
              {t('common:buttons.cancel')}
            </Button>
            <Button
              size="sm"
              variant={pending?.kind === 'delete' ? 'destructive' : 'default'}
              disabled={confirming}
              onClick={() => pending && void action(pending)}
            >
              {t(pending?.kind ?? 'delete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </main>
  );
}
