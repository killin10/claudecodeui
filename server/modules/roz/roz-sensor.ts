import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getConnection, rozDb } from '@/modules/database/index.js';
import { nextScheduleTime, type RozTask } from '@/shared/index.js';

import { validSensorConfig, type RozSensorCheck, type RozSensorConfig, type RozSensorDetail } from '../../../shared/roz.js';

import { recordTaskEvent } from './roz-events.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { runProbe, validSensorBatch } from './roz-sensor-probe.js';
import { afterCommit, queueSensorBatch, runCommittedTransaction } from './roz.service.js';
import { wakeRozWorker } from './roz-wake.js';

type Trigger = ReturnType<typeof rozDb.sensorTriggers>[number];
type State = {
  cursor: Record<string, unknown> | null;
  failures: number;
  alerted: boolean;
  lease: { id: string; until: string } | null;
  recent: RozSensorCheck[];
};
type Probe = Awaited<ReturnType<typeof runProbe>>;
type Claim = NonNullable<ReturnType<typeof claimSensor>>;
const MAX_PROBES = 2;
const active = new Map<string, { claim: Claim; controller: AbortController; done: Promise<void>; reschedule?: () => void }>();

/** Roz task rows and run_now can check occupied slots without reading each sensor's config and cursor. */
export function sensorActive(taskId: string) {
  for (const slot of active.values()) if (slot.claim.taskId === taskId) return true;
  return false;
}

function next(trigger: Trigger, now: number) {
  return Date.parse(nextScheduleTime({ cron: trigger.cron, timezone: trigger.timezone, runAt: null }, new Date(now))!);
}
function probing(trigger: Trigger, state?: State) {
  return active.has(trigger.id) || !!(state?.lease && Date.parse(state.lease.until) > Date.now());
}

/** Web detail also shows the retained history of a stopped subscription. */
export function sensorDetail(owner: number, task: RozTask): RozSensorDetail | undefined {
  const trigger = rozDb.sensorTriggers(owner, task.id, true).find(row => row.state);
  if (!trigger?.state) return;
  const state: State = JSON.parse(trigger.state);
  const { dailyRunLimit } = rozDb.getGovernance(owner);
  const day = new Date().toISOString().slice(0,10) + 'T00:00:00.000Z';
  return { config: JSON.parse(trigger.spec).sensor, failures: state.failures, alerted: state.alerted,
    recent: state.recent, probing: probing(trigger, state),
    budgetBlocked: dailyRunLimit > 0 && rozDb.countTaskRunsSince(owner, day) >= dailyRunLimit };
}

/** Used by task creation and revision-checked Web/Main MCP commands. Edits keep the cursor and history. */
export function configureSensor(owner: number, task: RozTask, value: unknown) {
  const trigger = rozDb.sensorTriggers(owner, task.id)[0];
  if (!trigger || task.originThreadId) throw new RozError('actionUnavailable', 409);
  const spec = JSON.parse(trigger.spec);
  let state: State | null = trigger.state && JSON.parse(trigger.state);
  if (value === null) {
    if (!state) throw new RozError('actionUnavailable', 409);
    delete spec.sensor;
    state = null;
    cancelAfterCommit(trigger.id);
  } else {
    if (!validSensorConfig(value)) throw new RozError('badSubmission');
    const cwd = value.cwd ?? task.cwd;
    if (!cwd || !path.isAbsolute(cwd)) throw new RozError('workspacePath');
    let directory = false;
    try { directory = statSync(cwd).isDirectory(); } catch { /* inaccessible or missing */ }
    if (!directory) throw new RozError('workspacePath');
    if (probing(trigger, state ?? undefined)) {
      // Only an in-process manual check can be superseded. Keep scheduled and recovered leases fenced.
      const claim = active.get(trigger.id)?.claim;
      if (!claim?.manual || claim.lease.id !== state?.lease?.id) throw new RozError('recurringBusy', 409);
      cancelAfterCommit(trigger.id);
    }
    spec.sensor = value;
    state ??= { cursor: null, failures: 0, alerted: false, lease: null, recent: [] };
    state.lease = null;
  }
  rozDb.saveSensor(trigger.id, JSON.stringify(spec), state && JSON.stringify(state), next(trigger, Date.now()));
}

function cancelAfterCommit(id: string) {
  const slot = active.get(id);
  if (slot) afterCommit(() => slot.controller.abort());
}

/** Control transactions revoke the old lease before cancellation; a rapid resume cannot revive it. */
export function invalidateSensors(owner: number, taskId: string | null, resetTime: boolean) {
  for (const row of rozDb.sensorTriggers(owner, taskId)) {
    if (!row.state) continue;
    const state: State = JSON.parse(row.state);
    state.lease = null;
    rozDb.saveSensor(row.id, row.spec, JSON.stringify(state), resetTime ? next(row, Date.now()) : row.fire);
    cancelAfterCommit(row.id);
  }
}

function claimSensor(id: string, fire: number, manual = false) {
  if (active.size >= MAX_PROBES) return;
  const now = Date.now();
  const row = rozDb.eligibleSensor(id, fire, now, manual);
  if (!row) return;
  const state: State = JSON.parse(row.state);
  if (probing(row, state)) return;
  const config: RozSensorConfig = JSON.parse(row.spec).sensor;
  const lease = { id: randomUUID(), until: new Date(now + ((config.timeoutSec ?? 30) + 15) * 1000).toISOString() };
  const claimed = JSON.stringify({ ...state, lease });
  if (!rozDb.leaseSensor(id, fire, row.state, claimed)) return;
  return { ...row, state: claimed, lease, config, cursor: state.cursor, manual,
    scheduledFor: new Date(manual ? now : fire).toISOString() };
}

function conflict(trigger: string, result: Probe['result']) {
  if (result.status === 'error') return false;
  for (const event of result.events) {
    const saved = rozDb.sensorEvent(trigger, event.eventKey);
    if (!saved) continue;
    try {
      const batch = saved.input && JSON.parse(saved.input).sensorBatch;
      if (!validSensorBatch(batch) ||
          !isDeepStrictEqual(batch.events.find(e => e.eventKey === event.eventKey), event)) return true;
    } catch { return true; }
  }
  return false;
}

/** The worker and restart handler must not guess a batch from a new scan when its snapshot is damaged. */
export function sensorSnapshotIntact(runId: string, raw: string) {
  const keys = rozDb.sensorKeys(runId);
  if (!keys.length) return true;
  try {
    const input = JSON.parse(raw);
    const batch = input.sensorBatch;
    return !!input.task && validSensorBatch(batch) && keys.length === batch.events.length &&
      keys.every(key => batch.events.some(event => event.eventKey === key));
  } catch { return false; }
}

function commit(claim: Claim, probe: Probe, cancelled: boolean, durationMs: number) {
  const now = Date.now();
  const row = rozDb.eligibleSensor(claim.id, claim.fire, now, claim.manual);
  if (cancelled || !row || !active.has(row.id) || Date.parse(claim.lease.until) <= now ||
      row.owner !== claim.owner || row.taskId !== claim.taskId || row.revision !== claim.revision ||
      row.state !== claim.state || row.cwd !== claim.cwd || row.spec !== claim.spec ||
      row.cron !== claim.cron || row.timezone !== claim.timezone) {
    rozDb.releaseSensor(claim.id, claim.lease.id);
    return;
  }
  const state: State = JSON.parse(row.state);
  const check: RozSensorCheck = { at: new Date(now).toISOString(), durationMs, status: 'noop', reason: probe.result.reason, newEvents: 0 };
  const result = probe.result;
  let batch: Parameters<typeof queueSensorBatch>[5] | undefined;
  if (result.status === 'error' || conflict(row.id, result)) {
    check.status = 'error';
    if (result.status !== 'error') check.reason = 'EVENT_KEY_CONFLICT';
    state.failures++;
    if (!state.alerted) {
      const task = rozDb.getTask(row.owner, row.taskId)!;
      recordTaskEvent({ id: '', owner: row.owner, task: row.taskId, model: task.model, provider: task.provider },
        'issue', rozStrings(row.owner).sensorIssue.replace('{{code}}', check.reason));
      state.alerted = true;
    }
  } else {
    const runId = randomUUID();
    const events = result.events.filter(event => rozDb.addSensorEvent(row.id, event.eventKey, runId, now));
    if (events.length) {
      rozDb.advanceSensorTask(row.taskId, row.revision, now);
      batch = { v: 1, events };
      check.status = 'queued';
      check.reason = 'new_events';
      check.newEvents = events.length;
      check.runId = runId;
    }
    state.cursor = result.cursor;
    state.failures = 0;
    state.alerted = false;
  }
  state.lease = null;
  state.recent = [check, ...state.recent].slice(0,20);
  const spec = JSON.parse(row.spec);
  const matched = !!(spec.waitOnce && batch);
  if (spec.waitOnce) spec.waitProbes = (spec.waitProbes ?? 0) + 1;
  if (matched) Object.assign(spec, { waitOutcome: 'matched', waitResolvedAt: now });
  // Manual misses preserve cron timing. Fence the lease once, before snapshotting the final run.
  const fire = matched ? 0 : claim.manual ? row.fire : next(row, now);
  rozDb.finishSensor(row.id, claim.lease.id, JSON.stringify(state), fire, !claim.manual && check.runId ? now : null,
    { disable: matched, spec: spec.waitOnce ? JSON.stringify(spec) : undefined });
  if (matched) rozDb.disableTaskTriggersByKind(row.owner, row.taskId, ['deadline']);
  if (batch && check.runId) queueSensorBatch(row.owner, row.taskId, row.id, claim.scheduledFor, check.runId, batch);
  return { ...check, failures: state.failures, alerted: state.alerted, nextFireAt: fire ? new Date(fire).toISOString() : null };
}

async function execute(claim: Claim, signal: AbortSignal) {
  const start = Date.now();
  const probe = await runProbe(claim.config, claim.config.cwd ?? claim.cwd, claim.scheduledFor, claim.cursor, signal);
  const durationMs = Math.max(0, Date.now() - start);
  let summary: ReturnType<typeof commit>;
  let failed = false;
  try {
    summary = runCommittedTransaction(() => commit(claim, probe, signal.aborted, durationMs), true);
  } catch {
    // Let the prior lease expire rather than hot-loop on persistent database failure.
    failed = true;
  }
  const status = failed ? 'commit_error' : 'discarded';
  console.info(JSON.stringify({ event: 'sensor.finished', taskId: claim.taskId, triggerId: claim.id,
    leaseId: claim.lease.id, scheduledFor: claim.scheduledFor, exitCode: probe.exitCode, signal: probe.signal,
    runId: null, ...(summary ?? { status, reason: status, at: new Date().toISOString(), durationMs,
      newEvents: 0, failures: null, alerted: null, nextFireAt: null }) }));
  if (summary?.runId) wakeRozWorker();
}

function candidates() {
  return active.size >= MAX_PROBES ? [] : rozDb.sensorCandidates(Date.now(), [...active.keys()], MAX_PROBES - active.size);
}

/** Roz worker ignores blocked/occupied probes when computing its next timer. */
export function nextSensorTime() {
  return candidates()[0]?.ready;
}

function startProbe(claim: Claim, reschedule?: () => void, onFinish?: () => void) {
  const slot = { claim, controller: new AbortController(), done: Promise.resolve(), reschedule };
  active.set(claim.id, slot);
  slot.done = execute(claim, slot.controller.signal).finally(() => {
    active.delete(claim.id);
    slot.reschedule?.();
    onFinish?.();
  }).catch(() => console.error('[Roz] Sensor completion failed', claim.id));
}

/** run_now reserves the lease in the receipt transaction. Never spawn on a rollback or replay. */
export function probeSensorNow(id: string, fire: number, onFinish: () => void) {
  const claim = claimSensor(id, fire, true);
  if (!claim) throw new RozError('recurringBusy', 409);
  afterCommit(() => startProbe(claim, undefined, onFinish));
}

/** Start at most two probes without awaiting a script or taking a model slot. */
export function launchSensors(reschedule?: () => void) {
  // A worker tick can skip a due trigger while a manual probe holds its slot.
  for (const slot of active.values()) slot.reschedule ??= reschedule;
  for (const { id, fire, ready } of candidates()) {
    if (ready > Date.now()) break;
    const claim = getConnection().transaction(() => claimSensor(id, fire)).immediate();
    if (claim) startProbe(claim, reschedule);
  }
}

/** Worker shutdown cancels probes before draining their process groups. */
export function cancelSensors() {
  for (const slot of active.values()) slot.controller.abort();
}

/** Worker shutdown waits for outstanding probes, including their final lease checks. */
export async function drainSensors() {
  await Promise.allSettled([...active.values()].map(slot => slot.done));
}
