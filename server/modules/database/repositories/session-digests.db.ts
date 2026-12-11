import type { Database } from 'better-sqlite3';

import { ensureTrigger, getConnection } from '../connection.js';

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
  excluded INTEGER NOT NULL DEFAULT 0, last_activity_at TEXT, updated_at TEXT NOT NULL DEFAULT (${timestamp})
);
CREATE TABLE IF NOT EXISTS digest_sweeps (
  owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_run_at TEXT NOT NULL, last_error TEXT
);
CREATE TABLE IF NOT EXISTS digest_attempts (
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS digest_hourly ON digest_attempts(owner,attempted_at);
CREATE TABLE IF NOT EXISTS activity_index (
  id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('chat','task')), ref_id TEXT NOT NULL, session_id TEXT,
  provider TEXT, project_path TEXT, title TEXT, status TEXT, summary TEXT, details_text TEXT,
  open_items_json TEXT NOT NULL DEFAULT '[]', last_activity_at TEXT, updated_at TEXT NOT NULL DEFAULT (${timestamp})
);
CREATE INDEX IF NOT EXISTS activity_recent ON activity_index(owner,last_activity_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS activity_index_fts USING fts5(title,summary,details_text,open_items_json,provider,project_path,status,tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS activity_insert AFTER INSERT ON activity_index BEGIN
  INSERT INTO activity_index_fts(rowid,title,summary,details_text,open_items_json,provider,project_path,status) VALUES(new.rowid,new.title,new.summary,new.details_text,new.open_items_json,new.provider,new.project_path,new.status);
END;
CREATE TRIGGER IF NOT EXISTS activity_delete AFTER DELETE ON activity_index BEGIN DELETE FROM activity_index_fts WHERE rowid=old.rowid; END;
CREATE TRIGGER IF NOT EXISTS activity_update AFTER UPDATE ON activity_index BEGIN
  UPDATE activity_index_fts SET title=new.title,summary=new.summary,details_text=new.details_text,open_items_json=new.open_items_json,provider=new.provider,project_path=new.project_path,status=new.status WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS digest_delete AFTER DELETE ON session_digests BEGIN DELETE FROM activity_index WHERE id='chat:'||old.session_id; END;
`;

// Keep the same de-duplicated labels in search and in the (bounded) MCP list.
function taskLabels(taskId: string) {
  return `WITH RECURSIVE names(name) AS (
    SELECT replace(path,char(92),'/') FROM agent_output_files WHERE task_id=${taskId}
    UNION ALL SELECT substr(name,instr(name,'/')+1) FROM names WHERE instr(name,'/')>0
  ) SELECT name AS label FROM names WHERE name<>'' AND instr(name,'/')=0
    UNION SELECT title FROM agent_artifacts WHERE task_id=${taskId}`;
}

// Both task and delivery writes refresh this search-only text. A delivery cannot change task eligibility.
const taskDetails = `t.summary||' '||COALESCE((SELECT group_concat(label,' ') FROM (${taskLabels('t.id')})),'')||' '||
      COALESCE((SELECT NULLIF(e.body,t.summary) FROM agent_timeline_entries e WHERE e.subject_task_id=t.id AND e.owner=t.owner
        AND e.entry_kind='task_event' AND e.role='delivery' ORDER BY e.id DESC LIMIT 1),'')`;

function taskProjection(id: string) {
  return `INSERT INTO activity_index(id,owner,kind,ref_id,session_id,provider,project_path,title,status,summary,details_text,last_activity_at)
    SELECT 'task:'||t.id,t.owner,'task',t.id,
      (SELECT r.session_id FROM agent_runs r WHERE r.task_id=t.id AND r.owner=t.owner AND r.session_id IS NOT NULL ORDER BY r.seq DESC LIMIT 1),
      t.provider,t.cwd,t.title,t.status,COALESCE(NULLIF(t.digest,''),t.summary),
      ${taskDetails},
      strftime('%Y-%m-%dT%H:%M:%fZ',t.updated/1000.0,'unixepoch')
    FROM agent_tasks t WHERE ${id} AND NOT t.deletion
    AND NOT EXISTS(SELECT 1 FROM agent_assistants cfg WHERE cfg.owner=t.owner AND json_extract(cfg.settings,'$.digest.includeTaskSessions')=0)
    AND (
      NOT EXISTS(SELECT 1 FROM agent_triggers tr WHERE tr.task_id=t.id AND tr.kind='once')
      OR EXISTS(SELECT 1 FROM agent_triggers tr WHERE tr.task_id=t.id AND tr.kind='cron')
      OR EXISTS(SELECT 1 FROM agent_triggers tr WHERE tr.task_id=t.id AND tr.kind='once' AND json_extract(tr.spec_json,'$.reminderOnly')=0)
      OR EXISTS(SELECT 1 FROM agent_artifacts a WHERE a.task_id=t.id)
      OR EXISTS(SELECT 1 FROM agent_output_files f WHERE f.task_id=t.id))
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, session_id=excluded.session_id, provider=excluded.provider,
      project_path=excluded.project_path,title=excluded.title,status=excluded.status,summary=excluded.summary,details_text=excluded.details_text,
      last_activity_at=excluded.last_activity_at,updated_at=${timestamp};`;
}

/** Install after Personal Agent migrations. Triggers run inside the original task/report transaction. */
export function initializeSessionDigests(db: Database) {
  db.transaction(() => {
    const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE name='digest_agent_output_files_UPDATE'").get();
    const legacyChats = db.prepare("SELECT 1 FROM sqlite_master WHERE name='digest_INSERT'").get();
    db.exec(schema);
    for (const [table, key, events] of [
      ['agent_tasks', 'id', ['INSERT', 'UPDATE', 'DELETE']],
      ['agent_runs', 'task_id', ['INSERT', 'UPDATE OF session_id', 'DELETE']],
      ['agent_triggers', 'task_id', ['INSERT', 'UPDATE OF kind,spec_json', 'DELETE']],
      ['agent_artifacts', 'task_id', ['INSERT', 'UPDATE OF title', 'DELETE']],
      ['agent_output_files', 'task_id', ['INSERT', 'UPDATE OF path', 'DELETE']],
    ] as const) {
      for (const event of events) {
        const record = event === 'DELETE' ? 'old' : 'new';
        const id = `${record}.${key}`;
        const name = `digest_${table}_${event.split(' ')[0]}`;
        ensureTrigger(db, name, `CREATE TRIGGER ${name} AFTER ${event} ON ${table}
          WHEN ${id} IS NOT NULL BEGIN DELETE FROM activity_index WHERE id='task:'||${id}; ${taskProjection(`t.id=${id}`)} END;`);
      }
    }
    // An opt-out removes stored task search documents too, not just their MCP results.
    for (const event of ['INSERT', 'UPDATE OF settings']) {
      const previous = event === 'INSERT' ? '1' : "coalesce(json_extract(old.settings,'$.digest.includeTaskSessions'),1)";
      const name = `digest_agent_opt_${event.split(' ')[0]}`;
      ensureTrigger(db, name, `CREATE TRIGGER ${name} AFTER ${event} ON agent_assistants
        WHEN coalesce(json_extract(new.settings,'$.digest.includeTaskSessions'),1) <> ${previous} BEGIN
        DELETE FROM activity_index WHERE owner=new.owner AND kind='task';
        ${taskProjection('t.owner=new.owner')}
      END;`);
    }
    for (const event of ['INSERT', 'UPDATE OF body', 'DELETE']) {
      const row = event === 'DELETE' ? 'old' : 'new';
      const name = `digest_agent_delivery_${event.split(' ')[0]}`;
      ensureTrigger(db, name, `CREATE TRIGGER ${name}
        AFTER ${event} ON agent_timeline_entries WHEN ${row}.role='delivery' BEGIN
        UPDATE activity_index SET details_text=(
          SELECT ${taskDetails} FROM agent_tasks t WHERE t.id=${row}.subject_task_id AND t.owner=${row}.owner
        ), updated_at=${timestamp} WHERE id='task:'||${row}.subject_task_id AND owner=${row}.owner;
      END;`);
    }
    if (legacyChats) db.exec('DROP TRIGGER digest_INSERT; DROP TRIGGER IF EXISTS digest_UPDATE');
    for (const event of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS digest_v2_${event} AFTER ${event} ON session_digests BEGIN
        DELETE FROM activity_index WHERE id='chat:'||${event === 'UPDATE' ? 'old' : 'new'}.session_id;
        INSERT INTO activity_index(id,owner,kind,ref_id,session_id,provider,project_path,title,status,summary,details_text,open_items_json,last_activity_at)
        SELECT 'chat:'||new.session_id,new.owner,'chat',new.session_id,new.session_id,new.provider,new.project_path,new.title,new.status,new.summary,
          new.topics_json||' '||new.decisions_json||' '||new.artifacts_json,new.open_items_json,new.last_activity_at WHERE new.status='ready' AND new.digest_version>0 AND new.excluded=0;
      END;`);
    }
    if (legacyChats) {
      // The old version was a write counter, not a format version. Its unfinished slices were marked ready.
      db.exec(`UPDATE session_digests SET digest_version=1,
        status=CASE WHEN status='ready' AND source_updated_at IS NULL THEN 'pending' ELSE status END
        WHERE digest_version>0`);
    }
    if (!installed) {
      db.exec("DELETE FROM activity_index WHERE kind='task'");
      db.exec(taskProjection('1=1'));
    }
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
  topics_json: string;
  decisions_json: string;
  artifacts_json: string;
  open_items_json: string;
  provider: string;
  project_path: string;
  status: string;
  last_activity_at: string;
};

/** Unified owner-scoped activity search for Personal Agent. Recheck mutable session visibility at read time. */
export const sessionDigestsDb = {
  search(owner: number, input: Search) {
    const visible = ownerVisibilityFilter(owner, { alias: 's', excludeAssistantSessions: true });
    const where = [
      'a.owner=?',
      `(a.kind='task' OR EXISTS(SELECT 1 FROM sessions s WHERE s.session_id=a.session_id AND s.isArchived=0 ${visible.clause}))`,
    ];
    const args: Array<string | number> = [owner, ...visible.params];
    for (const [value, clause] of [
      [input.since, 'julianday(a.last_activity_at)>=julianday(?)'],
      [input.until, 'julianday(a.last_activity_at)<=julianday(?)'],
      [input.projectPath, 'a.project_path=?'],
      [input.kind === 'all' ? undefined : input.kind, 'a.kind=?'],
    ] as const) {
      if (value) {
        where.push(clause);
        args.push(value);
      }
    }
    if (input.onlyOpenItems) where.push("a.open_items_json<>'[]'");
    const terms = input.query?.trim().split(/\s+/).filter(Boolean) ?? [];
    const long = terms.filter((term) => [...term].length >= 3);
    if (long.length) {
      where.push('a.rowid IN (SELECT rowid FROM activity_index_fts WHERE activity_index_fts MATCH ?)');
      args.push(long.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
    }
    for (const short of terms.filter((term) => [...term].length < 3)) {
      where.push(
        "(coalesce(a.title,'')||' '||coalesce(a.summary,'')||' '||coalesce(a.details_text,'')||' '||a.open_items_json||' '||coalesce(a.project_path,'')||' '||coalesce(a.provider,'')||' '||coalesce(a.status,'')) LIKE ? ESCAPE '\\'",
      );
      args.push('%' + short.replace(/[\\%_]/g, '\\$&') + '%');
    }
    return getConnection()
      .prepare(
        `SELECT a.id,a.kind,a.ref_id,a.session_id,a.provider,a.project_path,a.title,a.status,a.summary,a.open_items_json,a.last_activity_at,
          d.topics_json,d.decisions_json,CASE WHEN a.kind='chat' THEN d.artifacts_json ELSE
          (SELECT json_group_array(label) FROM (${taskLabels('a.ref_id')} ORDER BY label LIMIT 12)) END AS artifacts_json
        FROM activity_index a LEFT JOIN session_digests d ON a.kind='chat' AND d.session_id=a.session_id AND d.owner=a.owner
        WHERE ${where.join(' AND ')} ORDER BY a.last_activity_at DESC,a.id LIMIT ?`,
      )
      .all(...args, Math.min(100, Math.max(1, input.limit ?? 30))) as Activity[];
  },
};
