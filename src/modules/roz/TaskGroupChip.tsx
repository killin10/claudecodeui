import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Columns2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { TaskProviderIcon } from '@/modules/roz/TaskSessionControls';
import { TaskStatus } from '@/modules/roz/TaskStatus';
import { rozReplyLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTask } from '@shared/roz';

type ChipProps = {
  tasks: RozTask[];
  label: string;
  tone: string;
  onReply?: () => void;
};

const action = 'rounded border px-2 py-1 text-xs hover:bg-accent focus-visible:ring-2';

function TaskRow({ task, close, onReply }: Pick<ChipProps, 'onReply'> & { task: RozTask; close: () => void }) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const titleId = useId();
  const workspace = useRozWorkspace();
  const target = workspace?.observation?.target(task.id);
  return <li className="space-y-2 p-3">
    <div className="flex items-center gap-2">
      <TaskProviderIcon {...task} />
      <strong id={titleId} className="min-w-0 flex-1 truncate text-sm" title={task.title}>{task.title}</strong>
      <TaskStatus status={status} />
    </div>
    <TaskExecutionLabel provider={task.provider} model={task.model} />
    <div className="flex flex-wrap gap-1.5">
      <Link className={action} to={rozTaskLink(task.id)} onClick={close}>{t('taskDetails')}</Link>
      {workspace?.observation?.enabled ? (
        <button
          type="button"
          aria-describedby={titleId}
          aria-pressed={Boolean(target?.selected)}
          disabled={!target?.open}
          title={!target?.open ? t('emptyProcess') : undefined}
          className={`${action} inline-flex items-center gap-1 disabled:opacity-50 aria-pressed:border-teal-600/40 aria-pressed:bg-teal-600/10 aria-pressed:text-teal-700 dark:aria-pressed:text-teal-300`}
          onClick={event => {
            event.stopPropagation();
            close();
            if (target?.selected) workspace.close();
            else target?.open?.();
          }}
        >
          <Columns2 aria-hidden="true" size={13} />
          {t(target?.selected ? 'closeRightPane' : 'inspectOnRight')}
        </button>
      ) : target && <Link className={action} to={target.href} onClick={close}>{t('openSession')}</Link>}
      {status === 'waiting' && <Link className={action} to={task.questionEvent ? rozReplyLink(task.questionEvent, task.originUrl) : task.originUrl ?? '/roz'}
        state={task.questionEvent ? undefined : { replyTask: { id: task.id, title: task.title } }}
        onClick={() => { close(); onReply?.(); }}>{t('replyInChat')}</Link>}
    </div>
  </li>;
}

/** In-place task group; portal positioning keeps it out of the workspace overflow and backdrop filters. */
export function TaskGroupChip({ tasks, label, tone, onReply }: ChipProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  function dismiss() {
    setAnchor(null);
    trigger.current?.focus({ preventScroll: true });
  }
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
    // Streaming transcripts scroll independently without moving the chip's anchor.
    const closeOnAnchorScroll = ({ target, currentTarget }: Event) => {
      if (target === currentTarget || target === document || (target instanceof Node && target.contains(trigger.current))) {
        close();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', closeOnAnchorScroll, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', closeOnAnchorScroll, true);
    };
  }, [anchor]);

  return <>
    <button ref={trigger} type="button" onClick={toggle} aria-haspopup="dialog" aria-expanded={Boolean(anchor)} aria-controls={anchor ? id : undefined}
      className={`whitespace-nowrap rounded-full border px-2 py-1 text-[11px] font-medium leading-none hover:brightness-95 ${tone}`}>{label}</button>
    {anchor && createPortal(<div id={id} ref={panel} role="dialog" aria-label={label} data-escape-layer tabIndex={-1}
      className="fixed z-50 w-[min(22rem,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-xl border bg-card text-card-foreground shadow-lg"
      style={{ ...anchor, maxHeight: `min(24rem, calc(100dvh - ${anchor.top + 8}px))` }}>
      <div className="border-b px-3 py-2 text-xs font-semibold">{label}</div>
      <ul className="divide-y">{tasks.map(task => <TaskRow key={task.id} task={task} onReply={onReply} close={dismiss} />)}</ul>
    </div>, document.body)}
  </>;
}
