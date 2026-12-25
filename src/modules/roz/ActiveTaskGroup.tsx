import { List, Workflow } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import type { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
import { TaskListRow, ExecutionMeta, TaskStateLabel } from '@/modules/roz/TaskListRow';
import { TaskNodePreview } from '@/modules/roz/TaskNodePreview';
import { TaskRowMenu } from '@/modules/roz/TaskRowMenu';
import { TaskTopologyViewer } from '@/modules/roz/TaskTopologyViewer';
import { rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { taskTopology } from '@/modules/roz/utils/taskTopology';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTaskListItem } from '@shared/roz';
import '@/modules/roz/taskTopology.css';

type Row = { task: RozTaskListItem; preview: string };
type GroupProps = {
  rows: Row[];
  heading: ReactNode;
  command: ReturnType<typeof useTaskListCommand>;
  now: number;
};
type BoardProps = Pick<GroupProps, 'command' | 'now'> & {
  graph: NonNullable<ReturnType<typeof taskTopology<Row>>>;
  dragging?: boolean;
};

const WIDE = '(min-width: 900px)';
const isWide = () => window.matchMedia(WIDE).matches;
function subscribe(listener: () => void) {
  const media = window.matchMedia(WIDE);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

function NodeStatus({ task }: { task: RozTaskListItem }) {
  const status = taskDisplayStatus(task);
  const review = task.reviewPolicy;
  const total = task.dependsOn?.length;
  const done = task.dependencies?.filter(parent => parent.status === 'completed').length ?? 0;
  return (
    <span className={`flex items-center gap-1.5 pe-6 text-xs font-medium ${status === 'running'
      ? 'text-blue-700 dark:text-blue-300' : 'text-muted-foreground'}`}>
      <span aria-hidden className={`size-[7px] shrink-0 rounded-full ${status === 'queued' ? 'border border-current' : 'bg-current'}`} />
      <span className="truncate">
        <TaskStateLabel task={task} />
        {status === 'queued' && total ? ` ${done}/${total}` : review?.enabled && ` ${review.round}/${review.maxRounds}`}
      </span>
    </span>
  );
}

function Board({ graph, now, command, dragging }: BoardProps) {
  // Share the preview and one-hop trace; retain only an id across polled snapshots.
  const [active, setActive] = useState<string>();
  const timer = useRef<number>();
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!active) return;
    // A hover-only preview may have no focused element inside the board.
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape') setActive(undefined);
    }
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [active]);
  const { width, height, nodes, edges, card } = graph;
  if (active && (dragging || !nodes.some(node => node.task.id === active))) setActive(undefined);
  const related = new Set<string>();
  for (const { from, to } of edges) {
    if (from === active) related.add(to);
    if (to === active) related.add(from);
  }

  function show(id: string) {
    cancel();
    if (!dragging) setActive(id);
  }

  return (
    <div className="roz-board" style={{ width, height }} data-tracing={!!active || undefined}>
      <svg aria-hidden="true" width={width} height={height} className="pointer-events-none absolute inset-0">
        {edges.map(({ from, to, path, arrow, x, y }) => (
          <g key={JSON.stringify([from, to])} className="roz-edge" data-hot={active === from || active === to || undefined}>
            <circle cx={x} cy={y} r="2.3" fill="currentColor" />
            <path d={path} /><path d={arrow} />
          </g>
        ))}
      </svg>
      {nodes.map(({ task, preview, left, top }) => {
        const { id } = task;
        const selected = active === id;
        return (
          <article key={id} className="roz-node" style={{ left, top, width: card }}
            data-source={selected || undefined} data-related={related.has(id) || undefined}
            onPointerEnter={event => {
              if (event.pointerType !== 'touch' && !event.buttons && !document.querySelector('[role="menu"]')) show(id);
            }}
            onPointerLeave={event => {
              if (!selected || event.currentTarget.querySelector(':focus-visible')) return;
              // Bridge the small gap between the node and the floating surface.
              cancel();
              timer.current = window.setTimeout(() => setActive(current => current === id ? undefined : current), 180);
            }}
            onFocus={event => {
              if (event.target.closest('.roz-more') || !event.currentTarget.contains(event.target)) setActive(undefined);
              else show(id);
            }}
            onBlur={event => {
              if (selected && !event.currentTarget.contains(event.relatedTarget)) setActive(undefined);
            }}
            onKeyDown={event => {
              if (event.key === 'Escape' && event.target instanceof Element && event.target.closest('.roz-preview')) {
                event.currentTarget.querySelector<HTMLElement>('.roz-hit')?.focus();
              }
            }}>
            <Link className="roz-hit" to={rozTaskLink(id)} aria-label={task.title}>
              <NodeStatus task={task} />
              <span dir="auto" className="my-1.5 line-clamp-2 h-10 text-sm font-semibold [overflow-wrap:anywhere]">{task.title}</span>
              <span className="block truncate text-xs text-muted-foreground"><ExecutionMeta task={task} mode="node" /></span>
            </Link>
            {selected && <TaskNodePreview task={task} preview={preview} now={now} />}
            <TaskRowMenu task={task} command={command} />
          </article>
        );
      })}
    </div>
  );
}

/** RozTasksView keeps the local presentation choice independent of the URL's task filters. */
export function ActiveTaskGroup({ rows, heading, command, now }: GroupProps) {
  const { t } = useTranslation('roz');
  const wide = useSyncExternalStore(subscribe, isWide);
  const cards = useRef<HTMLDivElement>(null);
  // Size cards to the actual reading pane, which changes when a sidebar opens.
  const [available, setAvailable] = useState(974);
  useLayoutEffect(() => {
    const element = cards.current;
    if (!wide || !element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [wide]);
  const graph = useMemo(() => wide ? taskTopology(rows, available) : null, [wide, rows, available]);
  // A manual choice survives responsive fallback and background refreshes.
  const [list, setList] = useState(false);
  const shown = graph && !list;
  return (
    <section className="roz-list space-y-2" data-group="active">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 px-0.5 text-sm font-semibold leading-[22px]">{heading}</h2>
        {graph && (
          <div className="roz-views" role="group" aria-label={t('inProgress')}>
            {shown && <TaskTopologyViewer width={graph.width} height={graph.height}>
              {dragging => <Board graph={graph} command={command} now={now} dragging={dragging} />}
            </TaskTopologyViewer>}
            <button type="button" aria-pressed={!list} onClick={() => setList(false)}><Workflow aria-hidden size={14} />{t('topology')}</button>
            <button type="button" aria-pressed={list} onClick={() => setList(true)}><List aria-hidden size={14} />{t('taskList')}</button>
          </div>
        )}
      </div>
      <div className="roz-cards" ref={cards}>
        {shown && <div className="roz-flow"><Board graph={graph} command={command} now={now} /></div>}
        {(shown ? graph.rest : rows).map(({ task, preview }) => (
          <TaskListRow key={task.id} task={task} now={now} group="active" preview={preview} command={command} />
        ))}
      </div>
    </section>
  );
}
