import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatch, useSearchParams } from 'react-router-dom';
import { ChevronRight, Search, X } from 'lucide-react';

import '@/modules/roz/taskList.css';
import { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
import { useRozTasks } from '@/modules/roz/hooks/useRozTasks';
import { ActiveTaskGroup } from '@/modules/roz/ActiveTaskGroup';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import { TaskListRow } from '@/modules/roz/TaskListRow';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { rozLocales } from '@shared/i18n/roz';
import { matchesTaskScope, taskDisplayStatus, taskListGroup } from '@shared/roz';
import type { RozTaskListItem, RozTaskPage, RozTaskScope } from '@shared/roz';

const GROUPS = [
  { key: 'attention', label: 'attentionTasks', accent: 'bg-amber-500' },
  { key: 'active', label: 'inProgress', accent: 'bg-blue-600 dark:bg-blue-500' },
  { key: 'scheduled', label: 'scheduledTasks', accent: 'bg-violet-500' },
  { key: 'closed', label: 'closedTasks', accent: 'bg-muted-foreground/35' },
] as const;

// A stored review heading can be in a different language from the current UI.
// Match only system labels so ordinary progress like "**Imported 1/2**" stays visible.
const REVIEW_LABELS = new Set(Object.values(rozLocales).flatMap(
  labels => [labels.reviewerRole, labels.reviewChanges, labels.reviewApproved],
));

// Only skip standalone labels and known release boilerplate, never arbitrary text
// before a colon (e.g. "部署失败：…"). Keep the original if nothing follows.
function firstSentence(text: string): string {
  const body = text
    // Only discard a URL on its own line, not adjacent Chinese text.
    .replace(/^<?https?:\/\/[!-~]+[ \t]*\n\s*/i, '')
    .replace(/^(?:本轮结果|结论|摘要|结果|summary|result)[ \t]*(?:[:：]|\n)\s*/i, '')
    .replace(/^(?:(?:Train[ \t]*\d+|(?:两|\d+)[支项]变更)[ \t]*已(?:合入|部署)|主仓收尾完成)[。；;：:，,\n]\s*/i, '')
    .replace(/^未重复部署[。；;：:\n]\s*/, '')
    .trim() || text;
  // A soft wrap may split a sentence. Stop at the next paragraph or list item.
  const paragraph = body.split(/\n[ \t]*\n/, 1)[0].trim();
  // ASCII punctuation inside filenames, versions and query strings is not a boundary.
  const end = /[。！？]+[”’」』】）]*|(?<!\be\.g|\bi\.e|[.!?])[.!?]+["'”’)\]]*(?=\s|$)/i.exec(paragraph);
  return end ? paragraph.slice(0, end.index + end[0].length) : paragraph;
}

// Keep code masked through sentence detection: punctuation in a literal is not prose.
function plainPreview(source: string, brief: boolean): string {
  const code: string[] = [];
  const text = source
    .replace(/\0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/^\*\*([^*\n]+) \d+\/\d+\*\*[ \t]*\n[ \t]*\n\s*(?=\S)/,
      (heading, label: string) => brief && REVIEW_LABELS.has(label) ? '' : heading)
    .replace(/(`{1,3})([^`]+)\1/g, (_, _ticks, text: string) => '\0' + (code.push(text) - 1) + '\0')
    .replace(/^[\t ]*(?:>[\t ]+)+/gm, '')
    .replace(/^[\t ]*(?:#{1,6}|[-+*]|\d+[.)])[\t ]+(?:\[[ xX]\][\t ]+)?/gm, '\n')
    .replace(/!?\[([^[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/(\*{2,3})(?![\s*])([^*\n]*?[^\s*])\1(?!\*)/g, '$2')
    .replace(/(?<![\d*/])\*(?![\s*.])([^*\n]*?[^\s*])\*(?!\*)/g, '$1')
    .replace(/(?<!\w)(_{1,2})(?![\s_])([^_\n]*?[^\s_])\1(?!\w)/g, '$2')
    .trim();
  return (brief ? firstSentence(text) : text)
    .replace(/\0(\d+)\0/g, (_, index) => code[Number(index)])
    .replace(/\s+/g, ' ').trim();
}

function listItem(task: RozTaskListItem) {
  const status = taskDisplayStatus(task);
  const group = taskListGroup(task);
  // The list API has no digest. Don't cut off the actual question or failure reason.
  const question = status === 'waiting' && task.question?.trim();
  const preview = plainPreview(question || task.summary || '', group !== 'attention');
  return { task, preview, group, status };
}

function TaskList({ live, page, loading, loadMore, scope, refresh, query, setQuery, showClosed, setShowClosed }: {
  live: RozTaskPage;
  page?: RozTaskPage;
  loading: boolean;
  loadMore: () => void;
  scope: RozTaskScope;
  refresh: () => Promise<void>;
  query: string;
  setQuery: (value: string) => void;
  showClosed: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('roz');
  const [params, setParams] = useSearchParams();
  const command = useTaskListCommand(refresh);
  const input = useRef<HTMLInputElement>(null);
  const search = query.trim();
  const now = page?.now ?? live.now;
  const counts = page && (search || page.now >= live.now) ? page.counts : live.counts;
  const tasks = useMemo(() => {
    if (search || scope === 'closed') return page?.items ?? [];
    if (scope !== 'all') return live.items.filter(task => matchesTaskScope(task, scope, live.now));
    if (!page) return live.items;
    // Separate live and history requests can straddle a status transition.
    const open = new Set(live.items.map(task => task.id));
    return live.items.concat(page.items.filter(task => !open.has(task.id)));
  }, [live, page, scope, search]);
  const items = useMemo(() => {
    // Some older list responses only supply ids. Keep off-page labels from the API.
    const byId = new Map(tasks.map(task => [task.id, task]));
    return tasks.map(task => {
      if (!task.dependsOn?.length) return listItem(task);
      const dependsOn = [...new Set(task.dependsOn)];
      const dependencies = dependsOn.flatMap(id => {
        const parent = byId.get(id) ?? task.dependencies?.find(row => row.id === id);
        return parent ? [{ id, title: parent.title, status: parent.status }] : [];
      });
      return listItem({ ...task, dependsOn, dependencies });
    });
  }, [tasks]);
  const filters = [{ key: 'all', label: 'allTasks', accent: '' } as const, ...GROUPS];
  const groups = useMemo(() => GROUPS.map(group => {
    const rows = items.filter(row => row.group === group.key)
      .sort((a, b) => Number(a.status === 'paused') - Number(b.status === 'paused'));
    return { ...group, rows };
  }), [items]);
  const hasHistoryGroup = scope === 'all' && !search && counts.closed > 0;
  const empty = !items.length && !hasHistoryGroup && !loading;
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
          {filters.map(({ key, label, accent }) => (
            <button key={key} ref={key === scope ? activeFilter : null} type="button" aria-pressed={key === scope} onClick={() => select(key)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:outline-primary ${key === scope
                ? 'bg-foreground text-card' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}`}>
              {key !== scope && counts[key] > 0 && (key === 'attention' || key === 'active') && (
                <span aria-hidden className={`size-1.5 rounded-full ${accent}`} />
              )}
              <span>{t(label)}</span><span className="text-[11px] font-semibold tabular-nums opacity-80">{counts[key]}</span>
            </button>
          ))}
        </div>
        <div className="relative flex w-full items-center sm:w-[268px]">
          <Search aria-hidden size={14} className="pointer-events-none absolute start-3 text-muted-foreground" />
          <input ref={input} type="search" maxLength={200} aria-label={t('searchTasks')} placeholder={t('searchTasks')}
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
      {empty ? (
        <div className="rounded-[14px] border border-dashed bg-card px-5 py-9 text-center text-[13px] text-muted-foreground">
          <p role="status">{t(search || scope !== 'all' ? 'noMatchingTasks' : 'empty')}</p>
          {(search || scope !== 'all') && (
            <button type="button" className="mt-2 text-primary hover:underline" onClick={() => { setQuery(''); select('all'); }}>
              {t('resetTaskFilters')}
            </button>
          )}
        </div>
      ) : groups.map(({ key, rows, label }) => {
        const collapsible = key === 'closed' && hasHistoryGroup;
        if (!rows.length && !collapsible) return null;
        const activeSchedules = key === 'scheduled'
          ? rows.filter(({ status }) => ROZ_TASK_STATES[status].group === 'active').length : 0;
        const heading = <>
          <span className={key === 'scheduled' ? 'truncate' : undefined}>{t(label)}</span>
          <span className="text-xs font-medium tabular-nums text-muted-foreground">{key === 'closed' ? counts.closed : rows.length}</span>
          {activeSchedules > 0 && (
            <span className="shrink-0 whitespace-nowrap text-xs font-medium tabular-nums text-blue-700 dark:text-blue-300">
              · {t('statusActive', { count: activeSchedules })}
            </span>
          )}
        </>;
        if (key === 'active') {
          return <ActiveTaskGroup key={key} rows={rows} heading={heading} command={command} now={now} />;
        }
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
              <div className="roz-cards">
                {rows.map(({ task, preview }) => (
                  <TaskListRow key={task.id} task={task} now={now} group={key} preview={preview} command={command} />
                ))}
              </div>
            )}
          </section>
        );
      })}
      {loading && !page && <p role="status" className="text-center text-sm text-muted-foreground">{t('common:status.loading')}</p>}
      {page && page.nextOffset !== null && (
        <button type="button" disabled={loading} onClick={loadMore}
          className="block w-full rounded-xl border bg-card px-4 py-2.5 text-sm font-medium tabular-nums hover:bg-muted disabled:opacity-60">
          {loading ? t('common:status.loading') : t('loadMoreTasks', { shown: page.items.length, total: page.total })}
        </button>
      )}
    </>
  );
}

/** Rendered by RozPage on the `/roz/tasks` and `/roz/tasks/:id` routes. */
export function RozTasksView() {
  const { t } = useTranslation('roz');
  const id = useMatch('/roz/tasks/:id')?.params.id;
  const [params] = useSearchParams();
  const view = params.get('view');
  const scope = view === 'history' ? 'closed' : view === 'paused' ? 'paused'
    : GROUPS.find(group => group.key === view)?.key ?? 'all';
  // Keep the reader's history group open after returning from task details.
  const [showClosed, setShowClosed] = useState(false);
  // Preserve local search across detail visits without publishing it in the URL.
  const [query, setQuery] = useState('');
  const { live, detail, error, refresh, ...pages } = useRozTasks(id, scope, showClosed, query.trim());

  return (
    <div className="flex-1 overflow-y-auto bg-muted/30">
      <div className={`mx-auto px-4 py-5 sm:px-6 sm:py-7 ${id ? 'max-w-6xl space-y-4 [overflow-wrap:anywhere]' : 'max-w-5xl space-y-[22px]'}`}>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {id && detail ? (
          <TaskDetailView key={id} detail={detail} refresh={refresh} />
        ) : !id && live ? (
          <TaskList live={live} {...pages} scope={scope} refresh={refresh} query={query} setQuery={setQuery}
            showClosed={showClosed} setShowClosed={setShowClosed} />
        ) : !error && <p role="status">{t('common:status.loading')}</p>}
      </div>
    </div>
  );
}
