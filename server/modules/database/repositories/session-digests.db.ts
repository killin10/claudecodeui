import path from 'node:path';

import type { Database } from 'better-sqlite3';

import { redactSessionText } from '@/shared/index.js';

import { getConnection } from '../connection.js';

import { digestReason, digestRuleJoins } from './digest-exclusion.js';
import { ownerVisibilityFilter } from './session-visibility.js';

const timestamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const schema = `
CREATE TABLE IF NOT EXISTS session_digests (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT, project_path TEXT, title TEXT, source_updated_at TEXT,
  last_cursor_kind TEXT NOT NULL DEFAULT 'none' CHECK(last_cursor_kind IN ('none','message_id','message_index','byte_offset')),
  last_cursor_value TEXT, source_msg_count INTEGER NOT NULL DEFAULT 0, digest_version INTEGER NOT NULL DEFAULT 0,
  source_user_count INTEGER NOT NULL DEFAULT 0, source_text_chars INTEGER NOT NULL DEFAULT 0, source_has_changes INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '', topics_json TEXT NOT NULL DEFAULT '[]', decisions_json TEXT NOT NULL DEFAULT '[]',
  artifacts_json TEXT NOT NULL DEFAULT '[]', open_items_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','ready','skipped','failed')),
  skip_reason TEXT, model_used TEXT, retry_count INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_error TEXT,
  last_activity_at TEXT, updated_at TEXT NOT NULL DEFAULT (${timestamp})
);`;
const activityIndex = `CREATE INDEX IF NOT EXISTS idx_session_digests_owner_activity ON session_digests(owner, last_activity_at DESC)
  WHERE status='ready' AND digest_version>0;
`;

/** Database initialization calls this after Roz migrations, for both new and existing databases. */
export function initializeSessionDigests(db: Database) {
  // SQLite LOWER only folds ASCII. Normalize searchable fields like the bound LIKE patterns;
  // don't override LOWER for unrelated queries on this connection.
  db.function('digest_project_contains', { deterministic: true }, (root, project) => {
    if (typeof root !== 'string' || typeof project !== 'string' || !path.isAbsolute(project) || !path.isAbsolute(root)) return 0;
    const relative = path.relative(root, project);
    return Number(relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  });
  db.function('digest_search_text', { deterministic: true, varargs: true },
    (...fields: (string | null)[]) => fields.map(field => field && redactSessionText(field)).join(' ').toLowerCase());
  db.transaction(() => {
    db.exec(schema);
    // Profile migration has finished. Remove the obsolete setting without creating session overrides.
    db.exec(`UPDATE roz_profiles SET settings=json_remove(settings, '$.digest.excludeScheduledSessions')
      WHERE json_valid(settings) AND json_type(settings, '$.digest.excludeScheduledSessions') IS NOT NULL`);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='digest_INSERT'").get()) {
      // The old version was a write counter, not a format version. Its unfinished slices were marked ready.
      db.exec(`UPDATE session_digests SET digest_version=1,
        status=CASE WHEN status='ready' AND source_updated_at IS NULL THEN 'pending' ELSE status END
        WHERE digest_version>0`);
    }
    const triggers = [
      'activity_insert', 'activity_update', 'activity_delete', 'digest_delete',
      'digest_INSERT', 'digest_UPDATE', 'digest_v2_INSERT', 'digest_v2_UPDATE',
      'digest_agent_opt_INSERT', 'digest_agent_opt_UPDATE',
    ];
    for (const source of ['tasks', 'runs', 'triggers', 'artifacts', 'output_files', 'delivery']) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) triggers.push(`digest_agent_${source}_${event}`);
    }
    for (const name of triggers) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(`DROP INDEX IF EXISTS digest_hourly;
      DROP INDEX IF EXISTS activity_recent;
      DROP TABLE IF EXISTS activity_index_fts;
      DROP TABLE IF EXISTS activity_index;
      DROP TABLE IF EXISTS digest_sweeps;
      DROP TABLE IF EXISTS digest_attempts;`);
    const legacy = db.prepare("SELECT 1 FROM pragma_table_info('session_digests') WHERE name='excluded'").get();
    if (legacy) {
      db.exec(`INSERT INTO session_extensions(session_id,digest_excluded)
        SELECT session_id,1 FROM session_digests WHERE excluded=1
        ON CONFLICT(session_id) DO UPDATE SET digest_excluded=1;
        DELETE FROM session_digests WHERE excluded=1 AND digest_version=0 AND summary='' AND status='pending' AND last_error IS NULL;
        DROP INDEX IF EXISTS idx_session_digests_owner_activity;
        ALTER TABLE session_digests DROP COLUMN excluded;`);
    }
    db.exec(activityIndex);
    if (legacy && db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Foreign key violation during digest migration');
  })();
}

type Search = {
  query?: string;
  since?: string;
  until?: string;
  projectPath?: string;
  kind?: string;
  onlyOpenItems?: boolean;
  limit?: number;
};
type Activity = {
  id: string;
  kind: 'chat' | 'task';
  ref_id: string;
  session_id: string | null;
  title: string;
  summary: string;
  summary_fallback: number;
  topics_json: string;
  decisions_json: string;
  artifacts_json: string;
  open_items_json: string;
  provider: string;
  project_path: string;
  status: string;
  last_activity_at: string;
};

// Keep the same de-duplicated labels in search and in the (bounded) MCP list.
function taskLabels(taskId: string) {
  return `WITH RECURSIVE names(name) AS (
    SELECT replace(path,char(92),'/') FROM roz_output_files WHERE task_id=${taskId}
    UNION ALL SELECT substr(name,instr(name,'/')+1) FROM names WHERE instr(name,'/')>0
  ), ranked(label, priority) AS (
    SELECT title,0 FROM roz_artifacts WHERE task_id=${taskId}
    UNION ALL SELECT name,CASE
      WHEN lower(name) GLOB '*.log' OR lower(name) GLOB 'candidate*.json' OR lower(name) GLOB 'candidate*.txt'
        OR lower(name) IN ('receipt.txt','final-status.json','active-release.json','merge.txt','treefingerprint','treefingerprint.txt') THEN 3
      WHEN lower(substr(name,-3)) IN ('.ts','.js','.md','.py','.go','.rs')
        OR lower(substr(name,-4)) IN ('.tsx','.jsx','.pdf','.css','.sql','.yml','.cpp')
        OR lower(substr(name,-5)) IN ('.docx','.html','.java','.yaml','.json') THEN 1 ELSE 2 END
      FROM names WHERE name<>'' AND instr(name,'/')=0
  ) SELECT label,min(priority) AS priority FROM ranked GROUP BY label`;
}

const chatText = `digest_search_text(d.title,d.summary,d.topics_json,d.decisions_json,d.artifacts_json,d.open_items_json,
  d.project_path,d.provider,d.status)`;

function chatBranch(owner: number, searching: boolean, onlyOpenItems?: boolean) {
  const visible = ownerVisibilityFilter(owner, { alias: 's', excludeRozSessions: true });
  return {
    sql: `SELECT 'chat:'||d.session_id AS id, 'chat' AS kind, d.session_id AS ref_id, d.provider, d.project_path,
      d.title, d.status, d.summary, 0 AS summary_fallback, d.topics_json, d.decisions_json, d.artifacts_json, d.open_items_json, d.last_activity_at,
      ${searching ? chatText : 'NULL'} AS search_text
      FROM session_digests d JOIN sessions s ON s.session_id=d.session_id
      ${digestRuleJoins('d.owner')}
      WHERE d.owner=? AND (s.user_id IS NULL OR s.user_id=d.owner) AND d.status='ready' AND d.digest_version>0 AND ${digestReason} IS NULL AND s.isArchived=0
      ${visible.clause} ${onlyOpenItems ? "AND d.open_items_json<>'[]'" : ''}`,
    args: [owner, ...visible.params],
  };
}

const taskSummary = "COALESCE(NULLIF(t.digest,''),t.summary)";
const taskWhere = `WHERE t.owner=? AND NOT t.deletion
    AND NOT EXISTS (SELECT 1 FROM roz_sessions b JOIN sessions s ON s.session_id=b.session_id
      ${digestRuleJoins('b.owner')}
      WHERE b.owner=t.owner AND b.task_id=t.id AND ${digestReason} IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM roz_profiles cfg WHERE cfg.owner=t.owner AND json_extract(cfg.settings,'$.digest.includeTaskSessions')=0)
    AND (
      NOT EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='once')
      OR EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='cron')
      OR EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='once' AND json_extract(tr.spec_json,'$.reminderOnly')=0)
      OR EXISTS(SELECT 1 FROM roz_artifacts a WHERE a.task_id=t.id)
      OR EXISTS(SELECT 1 FROM roz_output_files f WHERE f.task_id=t.id))`;
const taskText = `digest_search_text(t.title,${taskSummary},t.summary,i.prompt,t.cwd,t.provider,t.status,
      (SELECT group_concat(label,' ') FROM (${taskLabels('t.id')})),
      (SELECT e.body FROM roz_timeline_entries e WHERE e.subject_task_id=t.id AND e.owner=t.owner
        AND e.entry_kind='task_event' AND e.role='delivery' ORDER BY e.id DESC LIMIT 1))`;

// A cron tick advances t.updated even on quiet success. The indexed event stream
// also covers old tasks. Include task-local progress (notably review handoffs)
// and use schedule creation before the first report, never a later check.
const taskActivityAt = `COALESCE((
  SELECT COALESCE((
    SELECT stamp FROM (
      SELECT id, CASE WHEN event_time>0 THEN strftime('%Y-%m-%dT%H:%M:%fZ',event_time/1000.0,'unixepoch')
        ELSE created_at END AS stamp
      FROM roz_timeline_entries WHERE owner=t.owner AND subject_task_id=t.id
        AND entry_kind='task_event' AND role IN ('progress','question','delivery','issue')
      UNION ALL
      SELECT id,created_at FROM roz_timeline_entries WHERE owner=t.owner AND stream_task_id=t.id
        AND entry_kind='message' AND role='system'
      ORDER BY id DESC LIMIT 1
    )
  ),tr.created_at) FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.owner=t.owner AND tr.kind='cron' AND tr.enabled=1
  ORDER BY tr.rowid DESC LIMIT 1
),strftime('%Y-%m-%dT%H:%M:%fZ',t.updated/1000.0,'unixepoch'))`;

function taskBranch(searching: boolean, onlyOpenItems?: boolean) {
  return `SELECT 'task:'||t.id AS id, 'task' AS kind, t.id AS ref_id, t.provider, t.cwd AS project_path,
    t.title, t.status, ${taskSummary} AS summary, t.digest='' AS summary_fallback, NULL AS topics_json, NULL AS decisions_json,
    NULL AS artifacts_json, CASE WHEN i.id IS NULL THEN '[]' ELSE json_array(i.prompt) END AS open_items_json,
    ${taskActivityAt} AS last_activity_at, ${searching ? taskText : 'NULL'} AS search_text
    FROM roz_tasks t LEFT JOIN roz_interactions i ON i.rowid=(
      SELECT q.rowid FROM roz_interactions q WHERE q.task_id=t.id AND q.owner=t.owner AND q.status='pending'
        AND t.status NOT IN ('completed','stopping','stopped','canceled','cancelled')
        AND trim(q.prompt,char(9,10,13,32))<>''
      ORDER BY q.rowid DESC LIMIT 1)
    ${taskWhere} ${onlyOpenItems ? 'AND i.id IS NOT NULL' : ''}
    AND (t.status NOT IN ('stopped','canceled','cancelled') OR trim(t.summary||t.digest,char(9,10,13,32))<>''
      OR EXISTS(SELECT 1 FROM roz_artifacts a WHERE a.task_id=t.id)
      OR EXISTS(SELECT 1 FROM roz_output_files f WHERE f.task_id=t.id))`;
}

function searchFilters(input: Search, terms: string[]) {
  const where: string[] = [];
  const args: string[] = [];
  for (const [value, clause] of [
    [input.since, 'julianday(last_activity_at)>=julianday(?)'],
    [input.until, 'julianday(last_activity_at)<=julianday(?)'],
    [input.projectPath, 'project_path=?'],
  ] as const) {
    if (value) {
      where.push(clause);
      args.push(value);
    }
  }
  if (terms.length) {
    // Every pattern must match. One bound array also avoids SQLite's expression-depth limit for long lists.
    where.push("NOT EXISTS (SELECT 1 FROM json_each(?) term WHERE LOWER(search_text) NOT LIKE term.value ESCAPE '\\')");
    args.push(JSON.stringify(terms.map(term => '%' + term.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%')));
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

/** Unified owner-scoped activity search for Roz. Recheck mutable session visibility at read time. */
export const sessionDigestsDb = {
  // Resolve main digest references independently of the search page, under the same visibility rules.
  completedTaskIds(owner: number, ids: string[]) {
    return getConnection().prepare(`SELECT t.id FROM roz_tasks t ${taskWhere}
      AND t.origin_thread_id IS NULL AND t.status='completed' AND t.id IN (SELECT value FROM json_each(?))`)
      .pluck().all(owner, JSON.stringify(ids)) as string[];
  },
  // Delivery projection only: never read task transcripts or re-summarize task events.
  taskIncrements(owner: number, since: number, afterId: string) {
    return getConnection().prepare(`
      SELECT t.id,t.updated,t.title,t.cwd,${taskSummary} AS summary FROM roz_tasks t ${taskWhere}
      AND t.origin_thread_id IS NULL AND t.status='completed' AND trim(${taskSummary})<>''
      AND (t.updated,t.id)>(?,?) ORDER BY t.updated,t.id LIMIT 50
    `).all(owner,since,afterId) as { id:string; updated:number; title:string; cwd:string; summary:string }[];
  },
  search(owner: number, input: Search, threadId?: string | null) {
    const terms = input.query?.trim().split(/\s+/).filter(Boolean) ?? [];
    const searching = terms.length > 0;
    const kind = input.kind || 'all';
    const branches = [];
    if (threadId === undefined && (kind === 'all' || kind === 'chat')) branches.push(chatBranch(owner, searching, input.onlyOpenItems));
    const withTasks = kind === 'all' || kind === 'task';
    if (withTasks) branches.push({ sql: taskBranch(searching, input.onlyOpenItems) + (threadId !== undefined ? ' AND t.origin_thread_id IS ?' : ''), args: threadId !== undefined ? [owner,threadId] : [owner] });
    if (!branches.length) return [] as Activity[];

    const filters = searchFilters(input, terms);
    // Only resolve the latest run and the bounded artifact list for tasks in the final page.
    const session = withTasks ? `CASE WHEN kind='task' THEN (SELECT r.session_id FROM roz_runs r
      WHERE r.task_id=p.ref_id AND r.owner=? AND r.session_id IS NOT NULL ORDER BY r.seq DESC LIMIT 1) ELSE ref_id END` : 'ref_id';
    const artifacts = withTasks ? `CASE WHEN kind='task' THEN (SELECT json_group_array(label)
      FROM (${taskLabels('p.ref_id')} ORDER BY priority,label LIMIT 12)) ELSE artifacts_json END` : 'artifacts_json';
    return getConnection().prepare(`
      WITH activity AS (${branches.map(branch => branch.sql).join(' UNION ALL ')}),
      page AS MATERIALIZED (SELECT id,kind,ref_id,provider,project_path,title,status,summary,summary_fallback,topics_json,decisions_json,
        artifacts_json,open_items_json,last_activity_at FROM activity ${filters.sql} ORDER BY last_activity_at DESC,id LIMIT ?)
      SELECT id,kind,ref_id,${session} AS session_id,provider,project_path,title,status,summary,summary_fallback,open_items_json,last_activity_at,
        topics_json,decisions_json,${artifacts} AS artifacts_json FROM page p ORDER BY last_activity_at DESC,id
    `).all(...branches.flatMap(branch => branch.args), ...filters.args,
      Math.min(100, Math.max(1, input.limit ?? 30)), ...(withTasks ? [owner] : [])) as Activity[];
  },
};
