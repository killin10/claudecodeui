import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatch, useSearchParams } from 'react-router-dom';
import { ChevronRight, Search, X } from 'lucide-react';

import '@/modules/roz/taskList.css';
import { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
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
  const preview = plainPreview((status === 'waiting' && task.question) || task.summary || '');
  const base = ROZ_TASK_STATES[status].group;
  // Attention and terminal states outrank a trigger. A paused one-off is still actionable.
  const group = base === 'attention' || base === 'closed' ? base
    : task.trackingCron || base === 'scheduled' || (base === 'paused' && task.nextCheck) ? 'scheduled' : 'active';
  return { task, preview, group, status };
}

type Item = ReturnType<typeof listItem>;

function orderRows(rows: Item[]) {
  const active = new Set(rows.filter(row => row.group === 'active').map(row => row.task.id));
  const children = new Map<string, Item[]>();
  const roots: Item[] = [];
  for (const row of rows) {
    const ids = row.task.dependsOn;
    if (row.group === 'active' && ids?.length === 1 && active.has(ids[0])) {
      const siblings = children.get(ids[0]) ?? [];
      siblings.push(row);
      children.set(ids[0], siblings);
    } else roots.push(row);
  }
  const ordered: { row: Item; depth: number; branch: boolean; rails: number[] }[] = [];
  const seen = new Set<string>();
  function append(row: Item, depth: number, rails: number[] = []) {
    if (seen.has(row.task.id)) return;
    seen.add(row.task.id);
    const nested = children.get(row.task.id);
    ordered.push({ row, depth, branch: !!nested, rails });
    // Continue the parent's vertical line through every subtree except the last.
    nested?.forEach((child, index) => append(child, depth + 1,
      index < nested.length - 1 ? [...rails, depth] : rails));
  }
  roots.forEach(row => append(row, 0));
  // Don't lose rows if an old snapshot contains a cycle.
  rows.forEach(row => append(row, 0));
  return { ordered, levels: Math.max(1, ...ordered.map(row => row.depth)) };
}

function supportsHighlight(group: Item['group']) {
  return group === 'attention' || group === 'active';
}

function relatedTasks(tasks: Map<string, RozTask>, source?: string) {
  const related = new Set<string>();
  if (!source) return related;
  const current = tasks.get(source);
  if (!current) return related;

  const parents = new Set(current.dependsOn);
  for (const task of tasks.values()) {
    if (task.id !== source && (parents.has(task.id) || task.dependsOn?.includes(source))) {
      related.add(task.id);
    }
  }
  return related;
}

function matchesSearch({ task, preview }: ReturnType<typeof listItem>, query: string) {
  return !query || [task.title, preview, task.summary, task.question, task.requirement, task.cwd,
    rozProviders[task.provider], task.model, task.trackingCron].some(value => value?.toLowerCase().includes(query));
}

function TaskList({ tasks, refresh, now, query, setQuery, showClosed, setShowClosed }: {
  tasks: RozTask[];
  refresh: () => Promise<void>;
  now: number;
  query: string;
  setQuery: (value: string) => void;
  showClosed: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('roz');
  const [params, setParams] = useSearchParams();
  const command = useTaskListCommand(refresh);
  const input = useRef<HTMLInputElement>(null);
  const items = useMemo(() => {
    // Some older list responses only supply ids. Keep off-page labels from the API.
    const byId = new Map(tasks.map(task => [task.id, task]));
    return tasks.map(task => {
      if (!task.dependsOn?.length) return listItem(task);
      const dependencies = task.dependsOn.flatMap(id => {
        const parent = byId.get(id) ?? task.dependencies?.find(row => row.id === id);
        return parent ? [{ id, title: parent.title, status: parent.status }] : [];
      });
      return listItem({ ...task, dependencies });
    });
  }, [tasks]);
  const search = query.trim().toLowerCase();
  // Preserve keyboard highlighting when a pointer leaves the list.
  const [focused, setFocused] = useState<string>();
  // Hover temporarily takes precedence over a previously focused row.
  const [hovered, setHovered] = useState<string>();

  const matches = useMemo(() => items.filter(item => matchesSearch(item, search)), [items, search]);
  const view = params.get('view');
  const scope = view === 'history' ? 'closed' : view === 'paused' ? 'paused'
    : GROUPS.find(group => group.key === view)?.key ?? 'all';
  // Keep legacy scheduled links to upcoming checks, including a turn already in progress.
  const { filters, visible, groups } = useMemo(() => {
    const filters = [{ key: 'all', label: 'allTasks', accent: '', rows: matches }, ...GROUPS.map(group =>
      ({ ...group, rows: matches.filter(item => item.group === group.key ||
        (group.key === 'scheduled' && hasUpcomingRozCheck(item.task, now))) }))];
    const visible = scope === 'paused' ? matches.filter(item => item.status === 'paused')
      : filters.find(filter => filter.key === scope)!.rows;
    const groups = GROUPS.map(group => {
      const rows = visible.filter(row => row.group === group.key)
        .sort((a, b) => Number(a.status === 'paused') - Number(b.status === 'paused'));
      return { ...group, rows, ...orderRows(rows) };
    });
    return { filters, visible, groups };
  }, [matches, scope, now]);
  const highlightable = useMemo(() => new Map(visible.filter(row => supportsHighlight(row.group))
    .map(({ task }) => [task.id, task])), [visible]);
  const activeFocus = focused && highlightable.has(focused) ? focused : undefined;
  // Regrouping can unmount a row without blur or pointerleave. An excluded hover
  // only masks a live keyboard focus, so discard it as soon as that focus leaves.
  if (focused && !activeFocus) setFocused(undefined);
  if (hovered && !highlightable.has(hovered)) {
    if (!activeFocus || !visible.some(row => row.task.id === hovered)) setHovered(undefined);
  }
  const related = relatedTasks(highlightable, hovered ?? activeFocus);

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

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== '/' || event.defaultPrevented || event.metaKey || event.altKey || event.ctrlKey ||
          event.isComposing || document.querySelector('[role="dialog"], [role="menu"]') ||
          (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]'))) return;
      event.preventDefault();
      input.current?.focus();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label={t('filterTasks')} className="roz-filters flex max-w-full gap-1 overflow-x-auto rounded-xl border bg-card p-[3px]">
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
        <div className="relative flex w-full items-center sm:w-[268px]">
          <Search aria-hidden size={14} className="pointer-events-none absolute start-3 text-muted-foreground" />
          <input ref={input} type="search" aria-label={t('searchTasks')} placeholder={t('searchTasks')}
            value={query} onChange={event => setQuery(event.target.value)}
            className="h-9 w-full rounded-[10px] border bg-card pe-8 ps-9 text-[13px] outline-none focus:border-primary [&::-webkit-search-cancel-button]:hidden" />
          {!query && <kbd aria-hidden className="absolute end-2 hidden rounded border bg-muted/40 px-1.5 font-sans text-xs text-muted-foreground sm:block">/</kbd>}
          {query && <button type="button" aria-label={t('clearTaskSearch')} onClick={() => { setQuery(''); input.current?.focus(); }}
            className="absolute end-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
            <X aria-hidden size={14} />
          </button>}
        </div>
      </div>
      {command.error && <div role="alert" className="sticky top-1 z-10 flex items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-card px-4 py-2 text-sm text-destructive [overflow-wrap:anywhere]">
        {command.error}
        <button type="button" className="rounded p-1 hover:bg-muted" aria-label={t('common:buttons.close')} onClick={command.clearError}><X size={16} /></button>
      </div>}
      {!visible.length ? (
        <div className="rounded-[14px] border border-dashed bg-card px-5 py-9 text-center text-[13px] text-muted-foreground">
          <p role="status">{t(search || scope !== 'all' ? 'noMatchingTasks' : 'empty')}</p>
          {(search || scope !== 'all') && (
            <button type="button" className="mt-2 text-primary hover:underline" onClick={() => { setQuery(''); select('all'); }}>
              {t('resetTaskFilters')}
            </button>
          )}
        </div>
      ) : groups.map(({ key, rows, label, ordered, levels }) => {
        if (!rows.length) return null;
        const highlight = supportsHighlight(key);
        // Hovering an excluded row temporarily masks a keyboard highlight until the pointer leaves.
        const hover = highlight || activeFocus ? setHovered : undefined;
        const collapsible = key === 'closed' && scope === 'all' && !search;
        const heading = <>
          <span>{t(label)}</span>
          <span className="text-xs font-medium tabular-nums text-muted-foreground">{rows.length}</span>
        </>;
        return (
          <section key={key} className="roz-list space-y-2" data-group={key}>
            <div className={key === 'scheduled' ? 'roz-clockbar' : ''}>
              <h2 className="flex items-center gap-2 px-0.5 text-sm font-semibold leading-[22px]">
                {collapsible ? (
                  <button type="button" className="-ms-1 flex items-center gap-2 rounded-md px-1 py-1 text-[13px] text-muted-foreground hover:bg-muted"
                    aria-expanded={showClosed} onClick={() => setShowClosed(!showClosed)}>
                    <ChevronRight aria-hidden size={14} className={showClosed ? 'rotate-90' : 'rtl:rotate-180'} />
                    {heading}
                  </button>
                ) : heading}
              </h2>
              {key === 'scheduled' && <>
                <span>{t('lastResult')}</span>
                <span className="text-end">{t('nextRun')}</span>
              </>}
            </div>
            {(!collapsible || showClosed) && (
              <div className="roz-cards" onFocus={highlight ? undefined : () => setHovered(undefined)}>
                {ordered.map(({ row: { task, preview }, depth, branch, rails }) => (
                  <TaskListRow key={task.id} task={task} now={now} group={key} preview={preview} depth={depth}
                    branch={branch} rails={rails} levels={levels} related={related.has(task.id)} command={command}
                    hover={hover} focus={highlight ? setFocused : undefined} />
                ))}
              </div>
            )}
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
      <div className={`mx-auto px-4 py-5 sm:px-6 sm:py-7 ${id ? 'max-w-6xl space-y-4 [overflow-wrap:anywhere]' : 'max-w-5xl space-y-[22px]'}`}>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!loaded ? (
          !error && <p role="status">{t('common:status.loading')}</p>
        ) : id ? (
          detail && <TaskDetailView key={id} detail={detail} refresh={refresh} />
        ) : (
          <TaskList tasks={tasks} refresh={refresh} now={receivedAt} query={query} setQuery={setQuery} showClosed={showClosed} setShowClosed={setShowClosed} />
        )}
      </div>
    </div>
  );
}
