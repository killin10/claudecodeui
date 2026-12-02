import fsSync from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import {
  getOpenCodeDatabasePath,
  normalizeProviderTimestamp,
  normalizeSessionName,
  readJsonRecord,
  readOptionalString,
  unwrapJsonStringLiteral,
} from '@/shared/utils.js';

type OpenCodeSessionRow = {
  id: string;
  directory: string | null;
  title: string | null;
  time_created: number | null;
  time_updated: number | null;
  worktree: string | null;
  metadata: string | null;
  message_count: number;
  message_updated: number | null;
};

type SynchronizeRowsResult = {
  processed: number;
  sessionIds: string[];
};

type OpenCodeChildSessionRow = {
  id: string;
};

/**
 * Session indexer for OpenCode's SQLite-backed session store.
 */
export class OpenCodeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'opencode' as const;
  private childSessionsReconciled = false;
  // Only startup and watcher scans advance this baseline. An API-triggered
  // index refresh must not consume changes before the watcher broadcasts them.
  private fingerprints = new Map<string, string>();
  private baselineReady = false;

  /**
   * Scans OpenCode's shared opencode.db and upserts active sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    // The first provider-wide scan also reconciles child rows indexed by older versions.
    const result = this.synchronizeRows(
      this.baselineReady ? since : undefined,
      !this.childSessionsReconciled,
      !this.baselineReady,
    );
    return result.processed;
  }

  /**
   * Handles watcher changes for opencode.db.
   */
  async synchronizeFile(filePath: string): Promise<string[]> {
    if (!/^opencode\.db(?:-wal)?$/.test(path.basename(filePath))) {
      return [];
    }

    return this.synchronizeRows(undefined, false, true).sessionIds;
  }

  private readRows(db: Database.Database, since?: Date): OpenCodeSessionRow[] {
    const sinceMillis = since?.getTime() ?? null;
    return db.prepare(`
      SELECT s.id, s.directory, s.title, s.time_created, s.time_updated,
        s.metadata, p.worktree,
        (SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id) AS message_count,
        (SELECT MAX(m.time_updated) FROM session_message m WHERE m.session_id = s.id) AS message_updated
      FROM session_v2 s
      LEFT JOIN project p ON p.id = s.project_id
      WHERE s.time_archived IS NULL AND s.parent_id IS NULL
        AND (? IS NULL OR COALESCE(s.time_updated, s.time_created, 0) >= ?)
      ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC, s.id DESC
    `).all(sinceMillis, sinceMillis) as OpenCodeSessionRow[];
  }

  private synchronizeRows(
    since?: Date,
    pruneChildSessions = false,
    trackChanges = false,
  ): SynchronizeRowsResult {
    const dbPath = getOpenCodeDatabasePath();
    if (!fsSync.existsSync(dbPath)) {
      return { processed: 0, sessionIds: [] };
    }

    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      if (pruneChildSessions) {
        this.pruneChildSessions(db);
        this.childSessionsReconciled = true;
      }
      return this.indexRows(db, this.readRows(db, since), trackChanges);
    } finally {
      db.close();
    }
  }

  private indexRows(db: Database.Database, rows: OpenCodeSessionRow[], trackChanges: boolean): SynchronizeRowsResult {
    const nextFingerprints = new Map<string, string>();
    const sessionIds: string[] = [];
    for (const row of rows) {
      // SQLite file/WAL changes alone are not session activity. Include message
      // revisions because native shell/tool updates may leave s.time_updated unchanged.
      const fingerprint = JSON.stringify(row);
      nextFingerprints.set(row.id, fingerprint);
      if (trackChanges && this.fingerprints.get(row.id) === fingerprint) continue;
      const sessionId = this.upsertSession(db, row);
      if (sessionId) sessionIds.push(sessionId);
    }
    if (trackChanges) {
      // Replace only after a successful full scan; also evicts deleted/archived rows.
      this.fingerprints = nextFingerprints;
      this.baselineReady = true;
    }
    return { processed: sessionIds.length, sessionIds };
  }

  private pruneChildSessions(db: Database.Database): void {
    const childSessions = db.prepare(`
      SELECT id
      FROM session_v2
      WHERE parent_id IS NOT NULL
    `).all() as OpenCodeChildSessionRow[];

    for (const childSession of childSessions) {
      sessionsDb.deleteSessionByProviderSessionId(childSession.id, this.provider);
    }
  }

  private upsertSession(db: Database.Database, row: OpenCodeSessionRow): string | null {
    const sessionId = readOptionalString(row.id);
    const projectPath = readOptionalString(row.directory) ?? readOptionalString(row.worktree);
    if (!sessionId || !projectPath || sessionsDb.isProviderSessionSuperseded(sessionId, this.provider)) {
      return null;
    }

    const fallbackTitle = 'Untitled OpenCode Session';
    const metadata = readJsonRecord(row.metadata);
    if (metadata?.cloudcliCommitDraft === true) return null;
    const appSessionId = readOptionalString(metadata?.cloudcliSessionId);
    const pendingAppSession = appSessionId ? sessionsDb.getSessionById(appSessionId) : null;
    if (pendingAppSession?.provider === this.provider
      && pendingAppSession.project_path === projectPath
      && (!pendingAppSession.provider_session_id || pendingAppSession.provider_session_id === appSessionId)) {
      // Slow networks can let the sqlite watcher index opencode.db before the
      // runtime reports its provider id back through the websocket mapping.
      // Only bind an explicit marker from our runtime. Matching by directory
      // could adopt an unrelated CLI session during a first V2 history scan.
      sessionsDb.assignProviderSessionId(pendingAppSession.session_id, sessionId);
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId);
    const existingName = existingSession?.custom_name;

    let nextName: string | undefined;
    if (existingName && existingName !== fallbackTitle) {
      nextName = existingName;
    } else {
      nextName = readOptionalString(row.title) ?? this.readFirstUserText(db, sessionId);
    }

    // OpenCode stores every session in one shared sqlite database, so jsonl_path
    // must stay null to avoid deleting opencode.db when one app session is removed.
    // Return the canonical stored row id so watcher-triggered sidebar updates
    // stay on the app session once provider_session_id has already been mapped.
    return sessionsDb.createSession(
      sessionId,
      this.provider,
      projectPath,
      normalizeSessionName(nextName, fallbackTitle),
      normalizeProviderTimestamp(row.time_created),
      normalizeProviderTimestamp(row.time_updated ?? row.time_created),
      null,
    );
  }

  private readFirstUserText(db: Database.Database, sessionId: string): string | undefined {
    try {
      const row = db.prepare(
        "SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq LIMIT 1",
      ).get(sessionId) as { data: string | null } | undefined;

      const data = readJsonRecord(row?.data);
      const text = readOptionalString(data?.text);
      // OpenCode persists the first prompt as a JSON string literal (e.g.
      // `"hello"`), so decode it to avoid titling the session with quotes.
      return text === undefined ? undefined : unwrapJsonStringLiteral(text);
    } catch {
      return undefined;
    }
  }
}
