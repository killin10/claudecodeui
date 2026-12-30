import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ClockPlus, Ellipsis, FileText, Info, MessageSquare, MessagesSquare, Pause, Play, Radar, RefreshCw, Square, Trash2 } from 'lucide-react';

import type { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
import { useThreadReadOnly } from '@/modules/roz/context/RozPresenceContext';
import { createRozOutputLocationState, ROZ_CONVERSATION_PATH, rozSessionLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import { ActionMenu } from '@/shared/ui/ActionMenu';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { taskDisplayStatus } from '@shared/roz';
import type { RozDetail, RozTaskListItem } from '@shared/roz';

type Confirmation = 'stop' | 'delete' | 'rotate_session' | 'run_now';
type MenuProps = { task: RozTaskListItem; command: ReturnType<typeof useTaskListCommand> };

const LABELS = { stop: 'stopTask', delete: 'deleteTask', run_now: 'runNow', rotate_session: 'rotateSession' };
const PROMPTS = { stop: 'confirmStopTask', delete: 'deleteConfirm', run_now: 'confirmRunNow', rotate_session: 'confirmRotateSession' };

function canManageSchedule(task: RozTaskListItem) {
  return !!task.trackingCron && !task.worktree && !task.deletion && !task.questionId && !task.question &&
    ['running', 'paused'].includes(task.status) && !task.activeSessionRole &&
    !['active', 'queued'].includes(task.latestSessionRunState ?? '') &&
    (!task.displayStatus || ['scheduled', 'paused', 'awaitingResult'].includes(task.displayStatus));
}

function ConfirmAction({ task, command, action, revision, close }: MenuProps & {
  action: Confirmation; revision: number; close: () => void;
}) {
  const { t } = useTranslation('roz');
  const recurring = action === 'run_now' || action === 'rotate_session';
  const probe = action === 'run_now' && task.sensorBound;
  const waitCheck = task.waitOnce && action === 'run_now';
  const cancelWait = task.waitOnce && !task.waitOutcome && action === 'stop';
  // Only a detail snapshot knows about global pause and open runs outside the latest session.
  const [check, setCheck] = useState<string | null>(recurring ? null : '');
  // Reset the optional archive choice each time the confirmation opens.
  const [archive, setArchive] = useState(true);
  useEffect(() => {
    if (!recurring) return;
    const controller = new AbortController();
    async function checkSchedule() {
      try {
        const detail = await readApiJson<RozDetail>(await api.roz.taskDetail(task.id, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        const open = detail.hasOpenRun ?? detail.runs.some(run => run.state === 'queued' || run.state === 'active');
        if (detail.task.revision !== revision) setCheck(t('taskChanged'));
        else if (!canManageSchedule(detail.task) || open) setCheck(t('recurringBusy'));
        else if (action === 'run_now' && detail.sensor?.probing) setCheck(t('sensorProbing'));
        else if (action === 'run_now' && (detail.schedulingPaused || detail.task.status === 'paused')) setCheck(t('recurringPaused'));
        else setCheck('');
      } catch (err) {
        if (!controller.signal.aborted) setCheck((err as Error).message || t('actionUnavailable'));
      }
    }
    void checkSchedule();
    return () => controller.abort();
  }, [action, recurring, revision, task.id, t]);

  const stale = task.revision !== revision || task.deletion || task.worktree?.state === 'removing' ||
    (recurring && !canManageSchedule(task));
  const problem = stale ? t('taskChanged') : probe && task.sensorProbing ? t('sensorProbing') : check;
  const destructive = action === 'delete' || action === 'stop';
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent aria-label={t(probe ? 'probeNow' : waitCheck ? 'waitCheck' : cancelWait ? 'waitCancel' : LABELS[action])} className="w-[calc(100%-2rem)] max-w-sm space-y-4 p-4 text-sm [overflow-wrap:anywhere]">
        {recurring && <p className="font-semibold">{task.title}</p>}
        <p>{t(waitCheck ? probe ? 'waitConfirmProbe' : 'waitConfirmCheck'
          : cancelWait ? 'waitConfirmCancel' : probe ? 'confirmProbeNow' : PROMPTS[action], { title: task.title })}</p>
        {action === 'rotate_session' && <label className="flex items-center gap-2">
          <input type="checkbox" checked={archive} onChange={event => setArchive(event.target.checked)} />
          {t('archivePrevious')}
        </label>}
        {problem === null && <p role="status">{t('common:status.loading')}</p>}
        {problem && <p role="alert" className="text-destructive">{problem}</p>}
        <div className="flex justify-end gap-2 text-xs">
          <button type="button" className="rounded-lg border px-3 py-2 hover:bg-muted" onClick={close}>{t('common:buttons.cancel')}</button>
          <button type="button" disabled={command.busy || problem !== ''}
            className={`rounded-lg px-3 py-2 disabled:opacity-50 ${destructive ? 'bg-red-700 text-white' : 'bg-primary text-primary-foreground'}`}
            onClick={() => { close(); void command.send(task, action, archive); }}>
            {t(action === 'delete' ? 'confirmTopicDelete' : 'common:buttons.confirm')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** TaskListRow and topology nodes keep secondary navigation and state-changing commands off the row surface. */
export function TaskRowMenu({ task, command }: MenuProps) {
  const { t } = useTranslation('roz');
  const navigate = useNavigate();
  // Confirm destructive and recurring commands against the revision inspected at selection.
  const [draft, setDraft] = useState<{ action: Confirmation; revision: number }>();
  const root = useRef<HTMLDivElement>(null);
  function close() {
    setDraft(undefined);
    root.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus({ preventScroll: true });
  }
  const confirm = (action: Confirmation) => () => setDraft({ action, revision: task.revision });
  const items: ActionMenuItem[] = [];
  const closed = task.status === 'completed' || task.status === 'stopped';
  const readOnly = useThreadReadOnly(task.originThreadId);
  const mutable = !readOnly && !task.deletion && task.worktree?.state !== 'removing' && task.status !== 'stopping';
  const paused = task.status === 'paused';
  const schedule = task.trackingCron || taskDisplayStatus(task) === 'scheduled' || task.nextCheck;
  const idle = canManageSchedule(task);

  if (mutable && !closed && (schedule || paused)) {
    if (task.sensorBound || (idle && !paused)) items.push({
      key: 'run', label: t(task.sensorBound ? 'probeNow' : task.waitOnce ? 'waitCheck' : 'runNow'), icon: task.sensorBound ? Radar : Play,
      disabled: !idle || paused || task.sensorProbing, onSelect: confirm('run_now'),
    });
    if (task.waitOnce && task.deadline && idle) items.push({
      key: 'extend', label: t('waitExtend'), icon: ClockPlus, onSelect: () => void command.send(task, 'reschedule'),
    });
    if (paused || ['running', 'queued', 'waiting'].includes(task.status)) {
      const action = paused ? 'resume' : 'pause';
      items.push({ key: action, label: t(action), icon: paused ? Play : Pause, onSelect: () => void command.send(task, action) });
    }
    if (idle) items.push({ key: 'rotate', label: t('rotateSession'), icon: RefreshCw, onSelect: confirm('rotate_session') });
  }
  if (closed && (task.latestArtifact || task.latestFile)) {
    items.push({ key: 'outputs', label: t('viewOutputs'), icon: FileText, onSelect: () => {
      if (task.latestArtifact) navigate(rozTaskLink(task.id, task.latestArtifact));
      else if (task.latestFile) navigate(task.originUrl ?? ROZ_CONVERSATION_PATH, { state: createRozOutputLocationState(task.latestFile) });
    } });
  }
  const session = task.latestSessionId;
  const review = task.latestReviewSessionId;
  if (session) items.push({ key: 'session', label: t('openSession'), icon: MessageSquare,
    showDividerBefore: !!schedule && !!items.length, onSelect: () => navigate(rozSessionLink(session)) });
  if (review) items.push({ key: 'review', label: t('viewReviewSession'), icon: MessagesSquare,
    onSelect: () => navigate(rozSessionLink(review)) });
  if (!items.length) items.push({ key: 'detail', label: t('taskDetails'), icon: Info, onSelect: () => navigate(rozTaskLink(task.id)) });
  if (mutable && (task.waitOnce || closed || !schedule || taskDisplayStatus(task) !== 'scheduled' && !paused)) {
    const action = closed ? 'delete' : 'stop';
    items.push({ key: action, label: t(!closed && task.waitOnce && !task.waitOutcome ? 'waitCancel' : LABELS[action]), icon: closed ? Trash2 : Square, isDanger: true,
      showDividerBefore: true, onSelect: confirm(action) });
  }

  return (
    <div ref={root} className="roz-more" onClick={event => event.stopPropagation()}>
      <ActionMenu portal focusOnPointerOpen iconOnly icon={Ellipsis} variant="ghost" size="icon" disabled={command.busy}
        label={t('taskActions', { title: task.title })} items={items} portalWidth={196}
        triggerClassName="rounded-lg text-muted-foreground hover:text-foreground aria-expanded:bg-muted [&_svg]:size-[18px]"
        menuClassName="min-w-0 max-h-[calc(100dvh-16px)] overflow-y-auto rounded-xl [&_button]:text-[13px]" />
      {mutable && draft && <ConfirmAction task={task} command={command} {...draft} close={close} />}
    </div>
  );
}
