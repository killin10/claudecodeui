/** Queue, activity search and session discovery use these joins with the canonical session alias s. */
export function digestRuleJoins(owner: '@owner' | 'd.owner' | 'b.owner' | 'a.owner' | '?') {
  return `LEFT JOIN session_extensions e ON e.session_id=s.session_id
    LEFT JOIN roz_profiles cfg ON cfg.owner=${owner}`;
}

/** Effective exclusion, ordered by precedence. SQL NULL means the session participates. */
export const digestReason = `CASE WHEN e.digest_excluded=1 THEN 'manual' WHEN e.digest_excluded=0 THEN NULL
  WHEN EXISTS (SELECT 1 FROM json_each(cfg.settings,'$.digest.excludedProjects') p
    WHERE digest_project_contains(p.value,s.project_path)) THEN 'project' END`;

// A task can have a project even before its first native binding (or run in an isolated worktree).
const excludedTasks = `SELECT t.id FROM roz_tasks t JOIN roz_profiles cfg ON cfg.owner=t.owner
    JOIN json_each(cfg.settings,'$.digest.excludedProjects') p WHERE digest_project_contains(p.value,t.cwd)
      AND NOT EXISTS (SELECT 1 FROM roz_sessions b JOIN session_extensions e ON e.session_id=b.session_id
        WHERE b.owner=t.owner AND b.task_id=t.id AND e.digest_excluded=0)
  UNION SELECT b.task_id FROM roz_sessions b JOIN sessions s ON s.session_id=b.session_id
    ${digestRuleJoins('b.owner')} WHERE b.task_id IS NOT NULL AND ${digestReason} IS NOT NULL`;

/** Automatic daily, archive and task projections share this exclusion closure.
 * A frozen summary cannot subtract one generation. Follow explicit source anchors too,
 * including branches of other branches. UNION terminates even on legacy cycles. */
export const excludedThreadIds = `WITH RECURSIVE
  hiddenSessions AS MATERIALIZED (
    SELECT s.session_id,b.owner,b.id,b.thread_id FROM roz_sessions b JOIN sessions s ON s.session_id=b.session_id
      ${digestRuleJoins('b.owner')} WHERE ${digestReason} IS NOT NULL
  ),
  hiddenTasks AS MATERIALIZED (${excludedTasks}),
  anchors AS (
    SELECT h.id,h.owner,coalesce(f.anchor_kind,h.source_kind) AS kind,coalesce(f.anchor_ref,h.source_ref) AS ref
    FROM roz_threads h LEFT JOIN roz_followups f ON h.source_kind='followup' AND f.owner=h.owner AND f.id=h.source_ref
    WHERE h.source_kind IS NOT NULL
  ),
  sources AS MATERIALIZED (
    SELECT a.id,a.owner,m.run_id,m.id AS entry,t.id AS task,coalesce(m.thread_id,t.origin_thread_id,b.thread_id) AS parent,
      CASE WHEN a.kind='session' THEN a.ref END AS session
    FROM anchors a LEFT JOIN roz_timeline_entries m ON m.owner=a.owner AND a.kind IN ('main_message','task_delivery') AND m.id=a.ref
      LEFT JOIN roz_sessions b ON b.owner=a.owner AND a.kind='session' AND b.session_id=a.ref
      LEFT JOIN roz_tasks t ON t.owner=a.owner AND t.id=coalesce(m.subject_task_id,b.task_id,CASE WHEN a.kind='task' THEN a.ref END)
  ),
  hidden(id) AS (
    SELECT thread_id FROM hiddenSessions WHERE thread_id IS NOT NULL
    UNION SELECT origin_thread_id FROM roz_tasks WHERE origin_thread_id IS NOT NULL AND id IN hiddenTasks
    UNION SELECT a.id FROM sources a
      WHERE a.task IN hiddenTasks OR EXISTS (
        SELECT 1 FROM roz_profiles cfg WHERE cfg.owner=a.owner AND a.task IS NOT NULL AND json_extract(cfg.settings,'$.digest.includeTaskSessions')=0)
      OR EXISTS (SELECT 1 FROM hiddenSessions b JOIN roz_runs r ON r.owner=b.owner AND r.roz_session_id=b.id
        WHERE a.owner=b.owner AND r.kind='main' AND (r.id=a.run_id OR r.revision=a.entry))
      OR EXISTS (SELECT 1 FROM sessions s ${digestRuleJoins('a.owner')} WHERE s.session_id=a.session AND ${digestReason} IS NOT NULL)
    UNION SELECT a.id FROM sources a JOIN hidden ON hidden.id=a.parent
  ) SELECT id FROM hidden`;

/** Activity, open-item resolution and archive delivery queries use the same task policy (alias t). */
export const digestTaskEligible = `NOT t.deletion AND t.id NOT IN (${excludedTasks})
    AND (t.origin_thread_id IS NULL OR t.origin_thread_id NOT IN (${excludedThreadIds}))
    AND NOT EXISTS(SELECT 1 FROM roz_profiles cfg WHERE cfg.owner=t.owner AND json_extract(cfg.settings,'$.digest.includeTaskSessions')=0)
    AND (
      NOT EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='once')
      OR EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='cron')
      OR EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='once' AND json_extract(tr.spec_json,'$.reminderOnly')=0)
      OR EXISTS(SELECT 1 FROM roz_artifacts a WHERE a.task_id=t.id)
      OR EXISTS(SELECT 1 FROM roz_output_files f WHERE f.task_id=t.id))`;
