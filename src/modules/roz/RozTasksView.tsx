import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatch, useSearchParams } from 'react-router-dom';
import { ChevronRight, Search, X } from 'lucide-react';

import { useRozTasks } from '@/modules/roz/hooks/useRozTasks';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import { TaskListRow } from '@/modules/roz/TaskListRow';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { hasUpcomingRozCheck } from '@/shared/utils';
import { rozProviders, taskDisplayStatus } from '@shared/roz';
import type { RozTask } from '@shared/roz';

const GROUPS = [
  { key: 'attention', label: 'attentionTasks', accent: 'bg-amber-500' },
  { key: 'active', label: 'inProgress', accent: 'bg-blue-600 dark:bg-blue-500' },
  { key: 'scheduled', label: 'scheduledTasks', accent: 'bg-violet-500' },
  { key: 'paused', label: 'paused', accent: 'bg-muted-foreground/50' },
  { key: 'closed', label: 'closedTasks', accent: 'bg-muted-foreground/35' },
] as const;

// Mask literal code before stripping emphasis. Delimited matches exclude their own
// opener from the body, so malformed input cannot repeatedly scan a long suffix.
function plainPreview(source: string): string {
  const code: string[] = [];
  return source
    .replace(/\0/g, ' ')
    .replace(/(`{1,3})([^`]+)\1/g, (_, _ticks, text: string) => '\0' + (code.push(text) - 1) + '\0')
    .replace(/^[\t ]*(?:#{1,6}|[-+*]|\d+[.)]|>)[\t ]+/gm, '')
    .replace(/!?\[([^[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/(\*{2,3})(?![\s*])([^*\n]*?[^\s*])\1(?!\*)/g, '$2')
    .replace(/(?<![\d*/])\*(?![\s*.])([^*\n]*?[^\s*])\*(?!\*)/g, '$1')
    .replace(/(?<!\w)(_{1,2})(?![\s_])([^_\n]*?[^\s_])\1(?!\w)/g, '$2')
    .replace(/\0(\d+)\0/g, (_, index) => code[Number(index)])
    .replace(/\s+/g, ' ').trim();
}

function listItem(task: RozTask) {
  const status = taskDisplayStatus(task);
  const preview = plainPreview((status === 'waiting' && task.question) || task.summary || task.requirement || '');
  const group = ROZ_TASK_STATES[status].group;
  return { task, preview, group, accent: GROUPS.find(entry => entry.key === group)!.accent };
}

function matchesSearch({ task, preview }: ReturnType<typeof listItem>, query: string) {
  return !query || [task.title, preview, task.summary, task.question, task.requirement, task.cwd,
    rozProviders[task.provider], task.model, task.trackingCron].some(value => value?.toLowerCase().includes(query));
}

function TaskList({ tasks, now, query, setQuery, showClosed, setShowClosed }: {
  tasks: RozTask[];
  now: number;
  query: string;
  setQuery: (value: string) => void;
  showClosed: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('roz');
  const [params, setParams] = useSearchParams();
  const input = useRef<HTMLInputElement>(null);
  const items = useMemo(() => tasks.map(listItem), [tasks]);
  const search = query.trim().toLowerCase();
  const matches = items.filter(item => matchesSearch(item, search));
  const groups = GROUPS.map(group => ({ ...group, rows: matches.filter(item => item.group === group.key) }));
  // The legacy scheduled URL also covers active tasks with an upcoming trigger.
  // Keep the all view disjoint, but count exactly what each filter will open.
  const filters = [{ key: 'all', label: 'allTasks', accent: '', rows: matches }, ...groups.map(group =>
    group.key === 'scheduled'
      ? { ...group, rows: matches.filter(item => item.group === 'scheduled' || hasUpcomingRozCheck(item.task, now)) }
      : group)];
  const selected = filters.find(filter => filter.key === params.get('view')) ?? filters[0];
  const scope = selected.key;
  const activeFilter = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // A deep link or browser Back can select a filter beyond the phone's visible strip.
    activeFilter.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [scope]);

  function select(key: string) {
    const next = new URLSearchParams(params);
    if (key === 'all') next.delete('view');
    else next.set('view', key);
    if (next.toString() !== params.toString()) setParams(next);
  }

  function cards(rows: typeof items) {
    return (
      <div className="divide-y divide-border overflow-hidden rounded-[14px] border bg-card">
        {rows.map(({ task, preview, accent }) => (
          <TaskListRow key={task.id} task={task} now={now} preview={preview} accent={accent} />
        ))}
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label={t('filterTasks')} className="flex max-w-full gap-1 overflow-x-auto rounded-xl border bg-card p-[3px]">
          {filters.map(({ key, label, accent, rows }) => (
            <button key={key} ref={key === scope ? activeFilter : null} type="button" aria-pressed={key === scope} onClick={() => select(key)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:outline-primary ${key === scope
                ? 'bg-foreground text-card' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}`}>
              {key !== scope && rows.length > 0 && (key === 'attention' || key === 'active') && (
                <span aria-hidden className={`size-1.5 rounded-full ${accent}`} />
              )}
              <span>{t(label)}</span><span className="text-[11px] font-semibold tabular-nums opacity-80">{rows.length}</span>
            </button>
          ))}
        </div>
        <div className="relative flex w-full items-center sm:w-[280px]">
          <Search aria-hidden size={14} className="pointer-events-none absolute start-3 text-muted-foreground" />
          <input ref={input} type="search" aria-label={t('searchTasks')} placeholder={t('searchTasks')}
            value={query} onChange={event => setQuery(event.target.value)}
            className="h-9 w-full rounded-[10px] border bg-card pe-8 ps-9 text-[13px] outline-none focus:border-primary [&::-webkit-search-cancel-button]:hidden" />
          {query && <button type="button" aria-label={t('clearTaskSearch')} onClick={() => { setQuery(''); input.current?.focus(); }}
            className="absolute end-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
            <X aria-hidden size={14} />
          </button>}
        </div>
      </div>
      {!selected.rows.length ? (
        <div className="rounded-[14px] border border-dashed bg-card px-5 py-9 text-center text-[13px] text-muted-foreground">
          <p role="status">{t(search || scope !== 'all' ? 'noMatchingTasks' : 'empty')}</p>
          {(search || scope !== 'all') && (
            <button type="button" className="mt-2 text-primary hover:underline" onClick={() => { setQuery(''); select('all'); }}>
              {t('resetTaskFilters')}
            </button>
          )}
        </div>
      ) : scope !== 'all' ? cards(selected.rows) : groups.map(({ key, rows, label, accent }) => {
        if (!rows.length) return null;
        const collapsible = key === 'closed' && !search;
        const heading = <>
          <span aria-hidden className={`size-1.5 rounded-full ${accent}`} />
          <span>{t(label)}</span>
          <span className="rounded-full bg-muted px-2 py-px text-[11px] font-medium tabular-nums text-muted-foreground">{rows.length}</span>
        </>;
        return (
          <section key={key} className="space-y-2">
            <h2 className="flex items-center gap-2 px-0.5 text-[13px] font-semibold">
              {collapsible ? (
                <button type="button" className="-ms-1 flex items-center gap-2 rounded-md px-1 py-0.5 hover:bg-muted"
                  aria-expanded={showClosed} onClick={() => setShowClosed(!showClosed)}>
                  {heading}
                  <ChevronRight aria-hidden size={14} className={showClosed ? 'rotate-90' : 'rtl:rotate-180'} />
                </button>
              ) : heading}
            </h2>
            {(!collapsible || showClosed) && cards(rows)}
          </section>
        );
      })}
    </>
  );
}

/** Rendered by RozPage on the `/roz/tasks` and `/roz/tasks/:id` routes. */
export function RozTasksView() {
  const { t } = useTranslation('roz');
  const id = useMatch('/roz/tasks/:id')?.params.id;
  const { tasks, receivedAt, detail, error, loaded, refresh } = useRozTasks(id);
  // Keep the reader's history group open after returning from task details.
  const [showClosed, setShowClosed] = useState(false);
  // Preserve local search across detail visits without publishing it in the URL.
  const [query, setQuery] = useState('');

  return (
    <div className="flex-1 overflow-y-auto bg-muted/30">
      <div className={`mx-auto px-4 py-5 sm:px-6 sm:py-7 ${id ? 'max-w-6xl space-y-4 [overflow-wrap:anywhere]' : 'max-w-5xl space-y-[18px]'}`}>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!loaded ? (
          !error && <p role="status">{t('common:status.loading')}</p>
        ) : id ? (
          detail && <TaskDetailView key={id} detail={detail} refresh={refresh} />
        ) : (
          <TaskList tasks={tasks} now={receivedAt} query={query} setQuery={setQuery} showClosed={showClosed} setShowClosed={setShowClosed} />
        )}
      </div>
    </div>
  );
}
