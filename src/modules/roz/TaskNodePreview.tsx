import { ArrowUpRight, MessageSquare, MessagesSquare } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { ExecutionMeta, TaskStateLabel, UpdatedTime } from '@/modules/roz/TaskListRow';
import { TaskReviewStatus } from '@/modules/roz/TaskStatus';
import { rozSessionLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTaskListItem } from '@shared/roz';

const MARGIN = 12;
const GAP = 8;

function place(panel: HTMLElement) {
  const node = panel.parentElement!;
  const rect = node.getBoundingClientRect();
  const viewport = node.closest('.roz-flow, .roz-canvas')!.getBoundingClientRect();
  const left = Math.max(rect.left, viewport.left, 0);
  const right = Math.min(rect.right, viewport.right, window.innerWidth);
  const top = Math.max(rect.top, viewport.top, 0);
  const bottom = Math.min(rect.bottom, viewport.bottom, window.innerHeight);
  panel.style.visibility = right < left || bottom < top ? 'hidden' : 'visible';

  const width = panel.offsetWidth;
  const height = Math.min(panel.scrollHeight + 2, window.innerHeight - 2 * MARGIN);
  const maxX = window.innerWidth - width - MARGIN;
  const above = top - GAP - MARGIN;
  const below = window.innerHeight - MARGIN - bottom - GAP;
  const middleX = (left + right - width) / 2;
  const middleY = (top + bottom - height) / 2;
  const clamp = (value: number, max: number) => Math.max(MARGIN, Math.min(max, value));
  // Prefer the outside of the board. Score viable alternatives by how much of the
  // other nodes they'd hide, so moving down a column doesn't hit a wall of popovers.
  const board = node.parentElement!;
  const neighbours = Array.from(board.querySelectorAll('.roz-node')).filter(el => el !== node)
    .map(el => el.getBoundingClientRect());
  const candidates = [
    { x: middleX, y: bottom + GAP, space: below },
    { x: middleX, y: top - GAP - height, space: above },
    { x: right + GAP, y: middleY, space: right + GAP <= maxX ? height : 0 },
    { x: left - GAP - width, y: middleY, space: left - GAP - width >= MARGIN ? height : 0 },
  ];
  const [best] = candidates.map(({ x, y, space }) => {
    const h = Math.min(height, Math.max(0, space));
    const px = clamp(x, maxX);
    const py = clamp(y, window.innerHeight - MARGIN - h);
    const overlap = neighbours.reduce((area, other) => area +
      Math.max(0, Math.min(px + width, other.right) - Math.max(px, other.left)) *
      Math.max(0, Math.min(py + h, other.bottom) - Math.max(py, other.top)), 0);
    return { px, py, h, cost: overlap + (height - h) * width * 2 };
  }).sort((a, b) => a.cost - b.cost);
  panel.style.maxHeight = Math.max(100, best.h) + 'px';
  panel.style.left = best.px + 'px';
  panel.style.top = clamp(best.py, window.innerHeight - MARGIN - Math.max(100, best.h)) + 'px';
}

/** ActiveTaskGroup keeps the preview in node tab order but outside the clipped, transformed canvas. */
export function TaskNodePreview({ task, now, preview }: { task: RozTaskListItem; now: number; preview: string }) {
  const { t } = useTranslation('roz');
  const panel = useRef<HTMLDivElement>(null);
  const { color, icon: Icon } = ROZ_TASK_STATES[taskDisplayStatus(task)];
  useLayoutEffect(() => {
    const element = panel.current!;
    // Manual popovers use the browser top layer without moving focus or reparenting links.
    element.setAttribute('popover', 'manual');
    element.showPopover?.();
    const update = () => place(element);
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    resize?.observe(element);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      resize?.disconnect();
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      element.hidePopover?.();
    };
  }, []);
  // Also follow transforms and layout changes that don't resize the preview itself.
  useLayoutEffect(() => place(panel.current!));

  return (
    <div ref={panel} className="roz-preview" role="group" aria-label={task.title}>
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <span className={`inline-flex items-center gap-1.5 font-medium ${color}`}><Icon size={15} aria-hidden /><TaskStateLabel task={task} /></span>
        <TaskReviewStatus policy={task.reviewPolicy} />
        <UpdatedTime updated={task.updated} now={now} />
      </div>
      <h3 className="mt-2 text-[14.5px] font-semibold leading-[22px]" dir="auto">{task.title}</h3>
      {preview && <p className="mt-1 text-foreground/85" dir="auto">{preview}</p>}
      <div className="mt-2 text-xs leading-[18px] text-muted-foreground"><ExecutionMeta task={task} mode="preview" /></div>
      <TaskDependencies compact task={task} className="mt-2" />
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t pt-2 text-xs">
        {task.latestSessionId && <Link to={rozSessionLink(task.latestSessionId)}><MessageSquare aria-hidden size={14} />{t('openSession')}</Link>}
        {task.latestReviewSessionId && <Link to={rozSessionLink(task.latestReviewSessionId)}><MessagesSquare aria-hidden size={14} />{t('viewReviewSession')}</Link>}
        <Link className="ms-auto font-medium text-primary" to={rozTaskLink(task.id)}>{t('taskDetails')}<ArrowUpRight aria-hidden size={14} /></Link>
      </div>
    </div>
  );
}
