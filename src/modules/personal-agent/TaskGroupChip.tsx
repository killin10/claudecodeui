import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskExecutionLabel } from '@/modules/personal-agent/TaskExecutionLabel';
import { TaskProviderIcon } from '@/modules/personal-agent/TaskSessionControls';
import { TaskStatus } from '@/modules/personal-agent/TaskStatus';
import { assistantReplyLink, assistantSessionLink, assistantTaskLink } from '@/modules/personal-agent/utils/assistantNavigation';
import { taskDisplayStatus } from '@shared/personal-agent';
import type { AgentTask } from '@shared/personal-agent';

type ChipProps = {
  tasks: AgentTask[];
  label: string;
  tone: string;
  observe?: (id: string) => void;
  onReply?: () => void;
};

const action = 'rounded border px-2 py-1 text-xs hover:bg-accent focus-visible:ring-2';

function TaskRow({ task, observe, close, onReply }: Pick<ChipProps, 'observe' | 'onReply'> & { task: AgentTask; close: () => void }) {
  const { t } = useTranslation('assistant');
  const status = taskDisplayStatus(task);
  const session = task.latestSessionId;
  return <li className="space-y-2 p-3">
    <div className="flex items-center gap-2">
      <TaskProviderIcon {...task} />
      <strong className="min-w-0 flex-1 truncate text-sm" title={task.title}>{task.title}</strong>
      <TaskStatus status={status} />
    </div>
    <TaskExecutionLabel provider={task.provider} model={task.model} />
    <div className="flex flex-wrap gap-1.5">
      {session && (observe
        ? <button className={action} type="button" onClick={() => { close(); observe(session); }}>{t('observe')}</button>
        : <Link className={action} to={assistantSessionLink(session)} onClick={close}>{t('viewSession')}</Link>)}
      <Link className={action} to={assistantTaskLink(task.id)} onClick={close}>{t('taskDetails')}</Link>
      {status === 'waiting' && <Link className={action} to={task.questionEvent ? assistantReplyLink(task.questionEvent) : '/assistant'}
        state={task.questionEvent ? undefined : { replyTask: { id: task.id, title: task.title } }}
        onClick={() => { close(); onReply?.(); }}>{t('replyInChat')}</Link>}
    </div>
  </li>;
}

/** In-place task group; portal positioning keeps it out of the workspace overflow and backdrop filters. */
export function TaskGroupChip({ tasks, label, tone, observe, onReply }: ChipProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  function toggle() {
    if (!trigger.current || anchor) { setAnchor(null); return; }
    const rect = trigger.current.getBoundingClientRect();
    const width = Math.min(352, window.innerWidth - 16);
    const start = getComputedStyle(trigger.current).direction === 'rtl' ? rect.right - width : rect.left;
    setAnchor({ left: Math.max(8, Math.min(start, window.innerWidth - width - 8)), top: rect.bottom + 6 });
  }
  useEffect(() => {
    if (!anchor) return;
    panel.current?.focus();
    const close = () => setAnchor(null);
    const outside = (event: Event) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', outside, true);
    };
  }, [anchor]);

  return <>
    <button ref={trigger} type="button" onClick={toggle} aria-haspopup="dialog" aria-expanded={Boolean(anchor)} aria-controls={anchor ? id : undefined}
      className={`whitespace-nowrap rounded-full border px-2 py-1 text-[11px] font-medium leading-none hover:brightness-95 ${tone}`}>{label}</button>
    {anchor && createPortal(<div id={id} ref={panel} role="dialog" aria-label={label} data-escape-layer tabIndex={-1}
      className="fixed z-50 w-[min(22rem,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-xl border bg-card text-card-foreground shadow-lg"
      style={{ ...anchor, maxHeight: `min(24rem, calc(100dvh - ${anchor.top + 8}px))` }}>
      <div className="border-b px-3 py-2 text-xs font-semibold">{label}</div>
      <ul className="divide-y">{tasks.map(task => <TaskRow key={task.id} task={task} observe={observe} onReply={onReply} close={() => setAnchor(null)} />)}</ul>
    </div>, document.body)}
  </>;
}
