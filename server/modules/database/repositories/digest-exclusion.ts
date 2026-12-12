/** Queue, activity search and session discovery use these joins with the canonical session alias s. */
export function digestRuleJoins(owner: '@owner' | 'd.owner') {
  return `LEFT JOIN session_extensions e ON e.session_id=s.session_id
    LEFT JOIN roz_profiles cfg ON cfg.owner=${owner}`;
}

/** Effective exclusion, ordered by precedence. SQL NULL means the session participates. */
export const digestReason = `CASE WHEN e.digest_excluded=1 THEN 'manual' WHEN e.digest_excluded=0 THEN NULL
  WHEN EXISTS (SELECT 1 FROM json_each(cfg.settings,'$.digest.excludedProjects') p
    WHERE digest_project_contains(p.value,s.project_path)) THEN 'project'
  WHEN json_extract(cfg.settings,'$.digest.excludeScheduledSessions')=1
    AND EXISTS (SELECT 1 FROM schedules sc WHERE sc.session_id=s.session_id AND sc.deleted=0) THEN 'scheduled' END`;
