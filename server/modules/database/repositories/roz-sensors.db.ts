import { getConnection } from '@/modules/database/connection.js';

// The same admission predicate drives the wake timer, claim and final write transaction.
// The last budget slot isn't reserved by a probe. Recount it under the writer lock.
const eligible = `FROM roz_triggers tr
  JOIN roz_tasks t ON t.id=tr.task_id AND t.owner=tr.owner
  LEFT JOIN roz_profiles p ON p.owner=tr.owner
  WHERE tr.kind='cron' AND tr.enabled=1 AND tr.next_fire_at>0 AND tr.sensor_state IS NOT NULL
    AND t.origin_thread_id IS NULL AND t.deletion=0 AND t.status='running'
    AND COALESCE(p.paused,0)=0
    AND NOT EXISTS (SELECT 1 FROM roz_interactions WHERE task_id=t.id AND status='pending')
    AND NOT EXISTS (SELECT 1 FROM roz_runs WHERE task_id=t.id AND state IN ('queued','active'))`;
const overBudget = `COALESCE(p.daily_run_limit,0)>0 AND
  (SELECT count(*) FROM roz_runs WHERE owner=tr.owner AND task_id IS NOT NULL AND state<>'cancelled'
    AND COALESCE(started_at,created_at)>=@day) >= p.daily_run_limit`;
const projection = `tr.id, tr.owner, tr.task_id AS taskId, tr.cron, tr.timezone,
  tr.next_fire_at AS fire, tr.spec_json AS spec, tr.sensor_state AS state`;
type Trigger = {
  id: string; owner: number; taskId: string; cron: string; timezone: string;
  fire: number; spec: string; state: string | null;
};

/** Roz Sensor scheduler and Web controls use the caller's SQLite transaction, never a process-local cursor. */
export const rozSensorsDb = {
  // Diagnostics need retained checks, not the command, cursor, lease or external payload.
  readSensorHistory(owner: number, taskId: string) {
    return getConnection().prepare(`SELECT id, json_extract(sensor_state,'$.failures') AS failures,
      json_extract(sensor_state,'$.alerted') AS alerted,
      CASE WHEN json_type(sensor_state,'$.recent')='array'
        THEN json_extract(sensor_state,'$.recent') ELSE '[]' END AS recent
      FROM roz_triggers WHERE owner=? AND task_id=? AND kind='cron' AND json_valid(sensor_state)
      ORDER BY enabled DESC, rowid DESC`).all(owner, taskId) as Array<{
        id: string; failures: number; alerted: number; recent: string;
      }>;
  },

  sensorTriggers(owner: number, taskId: string | null, includeStopped = false) {
    return getConnection().prepare(`SELECT ${projection} FROM roz_triggers tr
      WHERE tr.owner=? AND (? IS NULL OR tr.task_id=?) AND tr.kind='cron' AND (tr.enabled=1 OR ?)
      ORDER BY tr.enabled DESC, tr.rowid DESC`).all(owner, taskId, taskId, Number(includeStopped)) as Trigger[];
  },

  saveSensor(id: string, spec: string, state: string | null, fire: number) {
    const result = getConnection().prepare(`UPDATE roz_triggers SET spec_json=?,sensor_state=?,next_fire_at=?,
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND enabled=1 AND kind='cron'`)
      .run(spec, state, fire, id);
    if (result.changes !== 1) throw new Error('Sensor binding changed');
  },

  sensorCandidates(now: number, busy: string[], limit: number) {
    const day = new Date(now).toISOString().slice(0,10) + 'T00:00:00.000Z';
    return getConnection().prepare(`SELECT tr.id, tr.next_fire_at AS fire,
      max(tr.next_fire_at, CASE WHEN ${overBudget} THEN @tomorrow ELSE 0 END,
        COALESCE(CAST(round(unixepoch(json_extract(tr.sensor_state,'$.lease.until'),'subsec')*1000) AS INTEGER),0)) AS ready
      ${eligible} AND tr.id NOT IN (SELECT value FROM json_each(@busy))
      ORDER BY ready, tr.next_fire_at, tr.id LIMIT @limit`)
      .all({ day, tomorrow: Date.parse(day)+86400000, busy: JSON.stringify(busy), limit }) as
      Array<{ id: string; fire: number; ready: number }>;
  },

  eligibleSensor(id: string, fire: number, now: number, manual: boolean) {
    const day = new Date(now).toISOString().slice(0,10) + 'T00:00:00.000Z';
    return getConnection().prepare(`SELECT ${projection}, t.revision, t.cwd ${eligible}
      AND tr.id=@id AND tr.next_fire_at=@fire AND (@manual OR tr.next_fire_at<=@now) AND NOT (${overBudget})
      -- A probe can finish between the wall-clock deadline and the next scheduler tick.
      AND (json_extract(tr.spec_json,'$.waitOnce') IS NOT 1 OR NOT EXISTS (
        SELECT 1 FROM roz_triggers d WHERE d.task_id=t.id AND d.kind='deadline'
          AND d.enabled=1 AND d.next_fire_at>0 AND d.next_fire_at<=@now))`)
      .get({ id, fire, now, day, manual: Number(manual) }) as (Trigger & { revision: number; cwd: string; state: string }) | undefined;
  },

  leaseSensor(id: string, fire: number, previous: string, next: string) {
    return getConnection().prepare(`UPDATE roz_triggers SET sensor_state=?
      WHERE id=? AND enabled=1 AND next_fire_at=? AND sensor_state=?`).run(next, id, fire, previous).changes === 1;
  },

  releaseSensor(id: string, leaseId: string) {
    getConnection().prepare(`UPDATE roz_triggers SET sensor_state=json_set(sensor_state,'$.lease',NULL)
      WHERE id=? AND json_extract(sensor_state,'$.lease.id')=?`).run(id, leaseId);
  },

  sensorEvent(trigger: string, key: string) {
    return getConnection().prepare(`SELECT r.input FROM roz_sensor_events e LEFT JOIN roz_runs r
      ON r.id=e.run_id AND r.trigger_id=e.trigger_id WHERE e.trigger_id=? AND e.event_key=?`)
      .get(trigger, key) as { input: string | null } | undefined;
  },

  sensorKeys(runId: string) {
    return getConnection().prepare('SELECT event_key FROM roz_sensor_events WHERE run_id=?').pluck().all(runId) as string[];
  },

  addSensorEvent(trigger: string, key: string, runId: string, now: number) {
    return getConnection().prepare(`INSERT INTO roz_sensor_events(trigger_id,event_key,run_id,created_at)
      VALUES (?,?,?,?) ON CONFLICT(trigger_id,event_key) DO NOTHING`).run(trigger, key, runId, now).changes === 1;
  },

  advanceSensorTask(task: string, revision: number, now: number) {
    if (getConnection().prepare(`UPDATE roz_tasks SET revision=revision+1,updated=? WHERE id=? AND revision=?`)
      .run(now, task, revision).changes !== 1) throw new Error('Sensor revision changed');
  },

  finishSensor(id: string, leaseId: string, state: string, fire: number, firedAt: number | null,
    options: { disable?: boolean; spec?: string } = {}) {
    if (getConnection().prepare(`UPDATE roz_triggers SET sensor_state=?,next_fire_at=CASE WHEN @disable THEN 0 ELSE ? END,
        enabled=CASE WHEN @disable THEN 0 ELSE enabled END, spec_json=COALESCE(@spec,spec_json),
        last_fired_at=COALESCE(?,last_fired_at),updated_at=@now
        WHERE id=? AND enabled=1 AND json_extract(sensor_state,'$.lease.id')=?
          AND json_extract(sensor_state,'$.lease.until')>@now`)
      .run(state, fire, firedAt, id, leaseId, { now: new Date().toISOString(), disable: Number(!!options.disable), spec: options.spec ?? null }).changes !== 1)
      throw new Error('Sensor lease lost');
  },
};
