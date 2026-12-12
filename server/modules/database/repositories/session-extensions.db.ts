import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

const SESSION_EXTENSIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_extensions (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  digest_excluded INTEGER CHECK(digest_excluded IN (0, 1)),
  context_used INTEGER,
  context_window INTEGER,
  context_window_meta TEXT,
  previous_agent TEXT,
  terminal_native_id TEXT,
  terminal_event_count INTEGER,
  terminal_digest TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
`;

const CLAUDE_WINDOW_KEY_PREFIX = 'claude-window:';
const ACP_COST_USD_META_KEY = '__acp_cost_usd';

type SessionExtensionRow = {
  session_id: string;
  digest_excluded: number | null;
  context_used: number | null;
  context_window: number | null;
  context_window_meta: string | null;
  previous_agent: string | null;
  terminal_native_id: string | null;
  terminal_event_count: number | null;
  terminal_digest: string | null;
};

type ResolveSessionOptions = {
  provider?: string;
  appSessionId?: string | null;
};

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function parseWindowMap(raw: string | null | undefined): Record<string, number> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const entries: Record<string, number> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key === ACP_COST_USD_META_KEY) continue;
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        entries[key] = value;
        count += 1;
      }
    }
    return count > 0 ? entries : undefined;
  } catch {
    return undefined;
  }
}

function parseCostUsdFromMeta(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>)[ACP_COST_USD_META_KEY];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeWindowMap(windows: Record<string, number>): Record<string, number> {
  const sanitized: Record<string, number> = {};
  for (const [key, value] of Object.entries(windows)) {
    if (key === ACP_COST_USD_META_KEY) continue;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function resolveSessionIdOnDb(
  db: Database,
  sessionIdOrProviderId: string | null | undefined,
  options: ResolveSessionOptions = {},
): string | null {
  const appCandidate = options.appSessionId?.trim() || null;
  if (appCandidate) {
    const appRow = db
      .prepare('SELECT session_id FROM sessions WHERE session_id = ? LIMIT 1')
      .get(appCandidate) as { session_id: string } | undefined;
    if (appRow) return appRow.session_id;
  }

  const candidate = sessionIdOrProviderId?.trim() || null;
  if (!candidate) return null;

  const direct = db
    .prepare('SELECT session_id FROM sessions WHERE session_id = ? LIMIT 1')
    .get(candidate) as { session_id: string } | undefined;
  if (direct) return direct.session_id;

  if (options.provider) {
    const byProvider = db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE provider = ? AND provider_session_id = ?
         ORDER BY julianday(updated_at) DESC, rowid DESC
         LIMIT 1`,
      )
      .get(options.provider, candidate) as { session_id: string } | undefined;
    return byProvider?.session_id ?? null;
  }

  const byNative = db
    .prepare(
      `SELECT session_id FROM sessions
       WHERE provider_session_id = ?
       ORDER BY julianday(updated_at) DESC, rowid DESC
       LIMIT 1`,
    )
    .get(candidate) as { session_id: string } | undefined;
  return byNative?.session_id ?? null;
}

function pruneIfEmpty(db: Database, sessionId: string): void {
  db.prepare(
    `DELETE FROM session_extensions
     WHERE session_id = ?
       AND digest_excluded IS NULL
       AND context_used IS NULL
       AND context_window IS NULL
       AND context_window_meta IS NULL
       AND previous_agent IS NULL
       AND terminal_native_id IS NULL
       AND terminal_event_count IS NULL
       AND terminal_digest IS NULL`,
  ).run(sessionId);
}

function migrateLegacyAppConfigWindows(db: Database): void {
  if (!tableExists(db, 'app_config')) return;

  const claudeRows = db
    .prepare("SELECT key, value FROM app_config WHERE key LIKE 'claude-window:%' ORDER BY rowid ASC")
    .all() as Array<{ key: string; value: string }>;
  for (const row of claudeRows) {
    const providerSessionId = row.key.slice(CLAUDE_WINDOW_KEY_PREFIX.length);
    const window = Number(row.value);
    if (!providerSessionId || !Number.isFinite(window) || window <= 0) continue;
    const sessionId = resolveSessionIdOnDb(db, providerSessionId, { provider: 'claude' });
    if (!sessionId) continue;
    db.prepare(
      `INSERT INTO session_extensions (session_id, context_window)
       VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         context_window = COALESCE(session_extensions.context_window, excluded.context_window),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).run(sessionId, window);
  }
  if (claudeRows.length > 0) {
    db.prepare("DELETE FROM app_config WHERE key LIKE 'claude-window:%'").run();
  }

  const codexRows = db
    .prepare("SELECT key, value FROM app_config WHERE key LIKE '[\"codex-window\",%' ORDER BY rowid ASC")
    .all() as Array<{ key: string; value: string }>;
  const codexBySession = new Map<string, { meta: Record<string, number>; latestWindow: number }>();
  for (const row of codexRows) {
    const window = Number(row.value);
    if (!Number.isFinite(window) || window <= 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.key);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || parsed.length < 4 || parsed[0] !== 'codex-window') continue;
    const [, thread, model, eventWindow] = parsed;
    if (typeof thread !== 'string' || !thread || typeof model !== 'string' || !model) continue;
    const sessionId = resolveSessionIdOnDb(db, thread, { provider: 'codex' });
    if (!sessionId) continue;
    const field = JSON.stringify([model, eventWindow ?? null]);
    const entry = codexBySession.get(sessionId) ?? { meta: {}, latestWindow: window };
    entry.meta[field] = window;
    entry.latestWindow = window;
    codexBySession.set(sessionId, entry);
  }
  for (const [sessionId, entry] of codexBySession) {
    const existing = db
      .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
      .get(sessionId) as { context_window_meta: string | null } | undefined;
    const existingCost = parseCostUsdFromMeta(existing?.context_window_meta);
    const merged: Record<string, number> = { ...entry.meta, ...(parseWindowMap(existing?.context_window_meta) ?? {}) };
    if (existingCost !== undefined) {
      merged[ACP_COST_USD_META_KEY] = existingCost;
    }
    db.prepare(
      `INSERT INTO session_extensions (session_id, context_window, context_window_meta)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         context_window = COALESCE(session_extensions.context_window, excluded.context_window),
         context_window_meta = excluded.context_window_meta,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).run(sessionId, entry.latestWindow, JSON.stringify(merged));
  }
  if (codexRows.length > 0) {
    db.prepare("DELETE FROM app_config WHERE key LIKE '[\"codex-window\",%'").run();
  }
}

/**
 * Creates `session_extensions` and atomically migrates legacy `acp_context_usage`,
 * `acp_terminal_checkpoints`, and `app_config` context-window cache rows into it.
 * Consumed by `init-db.ts`.
 */
export function initializeSessionExtensionsSchema(db: Database): void {
  db.transaction(() => {
    db.exec(SESSION_EXTENSIONS_SCHEMA_SQL);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('session_extensions') WHERE name='digest_excluded'").get()) {
      db.exec('ALTER TABLE session_extensions ADD COLUMN digest_excluded INTEGER CHECK(digest_excluded IN (0, 1))');
    }

    if (tableExists(db, 'acp_context_usage')) {
      db.exec(`
        INSERT INTO session_extensions (session_id, context_used, context_window)
        SELECT u.session_id, u.used, u.total
        FROM acp_context_usage u
        JOIN sessions s ON s.session_id = u.session_id
        ON CONFLICT(session_id) DO UPDATE SET
          context_used = COALESCE(session_extensions.context_used, excluded.context_used),
          context_window = COALESCE(session_extensions.context_window, excluded.context_window),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
        DROP TABLE acp_context_usage;
      `);
    }

    if (tableExists(db, 'acp_terminal_checkpoints')) {
      db.exec(`
        INSERT INTO session_extensions (session_id, terminal_native_id, terminal_event_count, terminal_digest)
        SELECT c.session_id, c.native_id, c.event_count, c.digest
        FROM acp_terminal_checkpoints c
        JOIN sessions s ON s.session_id = c.session_id
        ON CONFLICT(session_id) DO UPDATE SET
          terminal_native_id = COALESCE(session_extensions.terminal_native_id, excluded.terminal_native_id),
          terminal_event_count = COALESCE(session_extensions.terminal_event_count, excluded.terminal_event_count),
          terminal_digest = COALESCE(session_extensions.terminal_digest, excluded.terminal_digest),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
        DROP TABLE acp_terminal_checkpoints;
      `);
    }

    migrateLegacyAppConfigWindows(db);
  })();
}

/**
 * Unified 1:1 session extension store for provider context usage/window budgets,
 * OpenCode plan-mode recovery agent, and Antigravity terminal handoff checkpoints.
 * Consumed by `session-messages.db.ts`, `sessions.db.ts`, and `providers` runtime/usage adapters.
 */
export const sessionExtensionsDb = {
  getDigestExcluded(sessionId: string): boolean | null {
    const value = getConnection().prepare('SELECT digest_excluded FROM session_extensions WHERE session_id=?').pluck().get(sessionId);
    return value == null ? null : value === 1;
  },
  setDigestExcluded(sessionId: string, value: boolean | null) {
    getConnection().prepare(`INSERT INTO session_extensions(session_id,digest_excluded) VALUES(?,?)
      ON CONFLICT(session_id) DO UPDATE SET digest_excluded=excluded.digest_excluded,
      updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(sessionId,value === null ? null : Number(value));
  },
  /** Returns persisted `{ used, total }` token usage for a session (used by ACP/Antigravity). */
  readUsage(sessionId: string): { used: number; total: number } | undefined {
    const row = getConnection()
      .prepare('SELECT context_used, context_window FROM session_extensions WHERE session_id = ?')
      .get(sessionId) as { context_used: number | null; context_window: number | null } | undefined;
    if (row?.context_used == null || row.context_window == null) return undefined;
    return { used: row.context_used, total: row.context_window };
  },

  /** Persists `{ used, total }` token usage for a session (used by ACP/Antigravity). */
  saveUsage(sessionId: string, used: number, total: number): void {
    getConnection()
      .prepare(
        `INSERT INTO session_extensions (session_id, context_used, context_window)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           context_used = excluded.context_used,
           context_window = excluded.context_window,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .run(sessionId, used, total);
  },

  /** Reads the persisted context window capacity for a session or native provider session ID. */
  getContextWindow(sessionIdOrProviderId: string, options: ResolveSessionOptions = {}): number | undefined {
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return undefined;
      const row = db
        .prepare('SELECT context_window FROM session_extensions WHERE session_id = ?')
        .get(sessionId) as { context_window: number | null } | undefined;
      return typeof row?.context_window === 'number' && row.context_window > 0 ? row.context_window : undefined;
    } catch {
      return undefined;
    }
  },

  /** Persists the observed context window capacity when the session exists in `sessions`. */
  setContextWindow(
    sessionIdOrProviderId: string,
    contextWindow: number,
    options: ResolveSessionOptions = {},
  ): boolean {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false;
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return false;
      db.prepare(
        `INSERT INTO session_extensions (session_id, context_window)
         VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           context_window = excluded.context_window,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(sessionId, contextWindow);
      return true;
    } catch {
      return false;
    }
  },

  /** Reads the persisted per-model/snapshot context-window map for Codex or OpenCode. */
  getContextWindowMeta(
    sessionIdOrProviderId: string,
    options: ResolveSessionOptions = {},
  ): Record<string, number> | undefined {
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return undefined;
      const row = db
        .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
        .get(sessionId) as { context_window_meta: string | null } | undefined;
      return parseWindowMap(row?.context_window_meta);
    } catch {
      return undefined;
    }
  },

  /** Writes or merges the per-model/snapshot context-window map for Codex or OpenCode. */
  setContextWindowMeta(
    sessionIdOrProviderId: string,
    windows: Record<string, number>,
    options: ResolveSessionOptions & { merge?: boolean; latestWindow?: number } = {},
  ): boolean {
    const sanitized = sanitizeWindowMap(windows);
    if (Object.keys(sanitized).length === 0) return false;
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return false;
      const latestWindow =
        typeof options.latestWindow === 'number' && Number.isFinite(options.latestWindow) && options.latestWindow > 0
          ? options.latestWindow
          : null;
      db.transaction(() => {
        const existing = db
          .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
          .get(sessionId) as { context_window_meta: string | null } | undefined;
        const existingCost = parseCostUsdFromMeta(existing?.context_window_meta);
        const next: Record<string, number> = options.merge
          ? { ...(parseWindowMap(existing?.context_window_meta) ?? {}), ...sanitized }
          : { ...sanitized };
        if (existingCost !== undefined) {
          next[ACP_COST_USD_META_KEY] = existingCost;
        }
        db.prepare(
          `INSERT INTO session_extensions (session_id, context_window, context_window_meta)
           VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             context_window = COALESCE(excluded.context_window, session_extensions.context_window),
             context_window_meta = excluded.context_window_meta,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        ).run(sessionId, latestWindow, JSON.stringify(next));
      })();
      return true;
    } catch {
      return false;
    }
  },

  /** Returns the persisted ACP USD cost for a session, if any. Used by `acp-runtime.ts`. */
  readCostUsd(sessionId: string): number | undefined {
    try {
      const db = getConnection();
      const resolvedId = resolveSessionIdOnDb(db, sessionId);
      if (!resolvedId) return undefined;
      const row = db
        .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
        .get(resolvedId) as { context_window_meta: string | null } | undefined;
      return parseCostUsdFromMeta(row?.context_window_meta);
    } catch {
      return undefined;
    }
  },

  /** Persists the latest ACP USD cost inside `context_window_meta` when the session exists in `sessions`. Used by `acp-runtime.ts`. */
  saveCostUsd(sessionId: string, costUsd: number): boolean {
    if (!Number.isFinite(costUsd) || costUsd < 0) return false;
    try {
      const db = getConnection();
      const resolvedId = resolveSessionIdOnDb(db, sessionId);
      if (!resolvedId) return false;
      db.transaction(() => {
        const existing = db
          .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
          .get(resolvedId) as { context_window_meta: string | null } | undefined;
        const next: Record<string, number> = {
          ...(parseWindowMap(existing?.context_window_meta) ?? {}),
          [ACP_COST_USD_META_KEY]: costUsd,
        };
        db.prepare(
          `INSERT INTO session_extensions (session_id, context_window_meta)
           VALUES (?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             context_window_meta = excluded.context_window_meta,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        ).run(resolvedId, JSON.stringify(next));
      })();
      return true;
    } catch {
      return false;
    }
  },

  /** Removes any persisted ACP USD cost from `context_window_meta` without disturbing window entries. Used by `acp-runtime.ts`. */
  clearCostUsd(sessionId: string): void {
    try {
      const db = getConnection();
      const resolvedId = resolveSessionIdOnDb(db, sessionId);
      if (!resolvedId) return;
      db.transaction(() => {
        const existing = db
          .prepare('SELECT context_window_meta FROM session_extensions WHERE session_id = ?')
          .get(resolvedId) as { context_window_meta: string | null } | undefined;
        if (!existing?.context_window_meta || parseCostUsdFromMeta(existing.context_window_meta) === undefined) {
          return;
        }
        const remainingWindows = parseWindowMap(existing.context_window_meta);
        db.prepare(
          `UPDATE session_extensions
           SET context_window_meta = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE session_id = ?`,
        ).run(remainingWindows ? JSON.stringify(remainingWindows) : null, resolvedId);
        pruneIfEmpty(db, resolvedId);
      })();
    } catch {
      // Ignore when database is unavailable in isolated unit tests.
    }
  },

  /** Reads the saved non-plan OpenCode agent to restore when exiting plan mode. */
  getPreviousAgent(sessionIdOrProviderId: string | null | undefined, options: ResolveSessionOptions = {}): string | null {
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return null;
      const row = db
        .prepare('SELECT previous_agent FROM session_extensions WHERE session_id = ?')
        .get(sessionId) as { previous_agent: string | null } | undefined;
      return row?.previous_agent || null;
    } catch {
      return null;
    }
  },

  /** Sets or clears the saved non-plan OpenCode agent for a session. */
  setPreviousAgent(
    sessionIdOrProviderId: string | null | undefined,
    agent: string | null,
    options: ResolveSessionOptions = {},
  ): boolean {
    try {
      const db = getConnection();
      const sessionId = resolveSessionIdOnDb(db, sessionIdOrProviderId, options);
      if (!sessionId) return false;
      if (agent === null) {
        db.transaction(() => {
          db.prepare(
            `UPDATE session_extensions
             SET previous_agent = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE session_id = ?`,
          ).run(sessionId);
          pruneIfEmpty(db, sessionId);
        })();
        return true;
      }
      db.prepare(
        `INSERT INTO session_extensions (session_id, previous_agent)
         VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           previous_agent = excluded.previous_agent,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(sessionId, agent);
      return true;
    } catch {
      return false;
    }
  },

  /** Reads the active Antigravity terminal handoff checkpoint, if any. */
  getTerminalCheckpoint(
    sessionId: string,
  ): { native_id: string; event_count: number; digest: string } | undefined {
    const row = getConnection()
      .prepare(
        `SELECT terminal_native_id AS native_id, terminal_event_count AS event_count, terminal_digest AS digest
         FROM session_extensions
         WHERE session_id = ? AND terminal_native_id IS NOT NULL`,
      )
      .get(sessionId) as { native_id: string; event_count: number; digest: string } | undefined;
    if (!row || row.event_count == null || !row.digest) return undefined;
    return row;
  },

  /** Records an Antigravity terminal handoff checkpoint, rejecting if one is already active. */
  startTerminalCheckpoint(sessionId: string, nativeId: string, eventCount: number, digest: string): void {
    const db = getConnection();
    db.transaction(() => {
      const existing = db
        .prepare('SELECT terminal_native_id FROM session_extensions WHERE session_id = ?')
        .get(sessionId) as { terminal_native_id: string | null } | undefined;
      if (existing?.terminal_native_id) {
        throw new Error('An Antigravity terminal checkpoint is already active for this session.');
      }
      db.prepare(
        `INSERT INTO session_extensions (session_id, terminal_native_id, terminal_event_count, terminal_digest)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           terminal_native_id = excluded.terminal_native_id,
           terminal_event_count = excluded.terminal_event_count,
           terminal_digest = excluded.terminal_digest,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(sessionId, nativeId, eventCount, digest);
    })();
  },

  /** Clears a matching Antigravity terminal handoff checkpoint and reports whether one matched. */
  clearTerminalCheckpoint(sessionId: string, nativeId: string): boolean {
    const db = getConnection();
    const result = db
      .prepare(
        `UPDATE session_extensions
         SET terminal_native_id = NULL,
             terminal_event_count = NULL,
             terminal_digest = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE session_id = ? AND terminal_native_id = ?`,
      )
      .run(sessionId, nativeId);
    if (result.changes === 0) return false;
    pruneIfEmpty(db, sessionId);
    return true;
  },

  /** Clears per-context usage, window cache, and previous-agent recovery state (used on `/clear`). */
  clearContextState(sessionId: string): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare(
        `UPDATE session_extensions
         SET context_used = NULL,
             context_window = NULL,
             context_window_meta = NULL,
             previous_agent = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE session_id = ?`,
      ).run(sessionId);
      pruneIfEmpty(db, sessionId);
    })();
  },

  /** Copies context usage/window/agent extension state onto a forked session (never copying terminal checkpoints). */
  copyContextState(sourceSessionId: string, targetSessionId: string): void {
    const db = getConnection();
    db.prepare(
      `INSERT INTO session_extensions (session_id, context_used, context_window, context_window_meta, previous_agent)
       SELECT ?, context_used, context_window, context_window_meta, previous_agent
       FROM session_extensions
       WHERE session_id = ?
         AND (context_used IS NOT NULL OR context_window IS NOT NULL OR context_window_meta IS NOT NULL OR previous_agent IS NOT NULL)
       ON CONFLICT(session_id) DO UPDATE SET
         context_used = COALESCE(session_extensions.context_used, excluded.context_used),
         context_window = COALESCE(session_extensions.context_window, excluded.context_window),
         context_window_meta = COALESCE(session_extensions.context_window_meta, excluded.context_window_meta),
         previous_agent = COALESCE(session_extensions.previous_agent, excluded.previous_agent),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).run(targetSessionId, sourceSessionId);
  },

  /** Captures a session's extension row before a duplicate watcher row is replaced. Used by `sessions.db.ts`. */
  captureForReplacement(sourceSessionId: string): SessionExtensionRow | undefined {
    return getConnection()
      .prepare(
        `SELECT session_id, context_used, context_window, context_window_meta, previous_agent,
                digest_excluded, terminal_native_id, terminal_event_count, terminal_digest
         FROM session_extensions WHERE session_id = ?`,
      )
      .get(sourceSessionId) as SessionExtensionRow | undefined;
  },

  /** Merges previously captured extension fields into the canonical target session without overwriting non-null values. */
  restoreAfterReplacement(targetSessionId: string, captured: SessionExtensionRow | undefined): void {
    if (!captured) return;
    getConnection()
      .prepare(
        `INSERT INTO session_extensions (
           session_id, context_used, context_window, context_window_meta, previous_agent,
           digest_excluded, terminal_native_id, terminal_event_count, terminal_digest
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           context_used = COALESCE(session_extensions.context_used, excluded.context_used),
           context_window = COALESCE(session_extensions.context_window, excluded.context_window),
           context_window_meta = COALESCE(session_extensions.context_window_meta, excluded.context_window_meta),
           previous_agent = COALESCE(session_extensions.previous_agent, excluded.previous_agent),
           terminal_native_id = COALESCE(session_extensions.terminal_native_id, excluded.terminal_native_id),
           terminal_event_count = COALESCE(session_extensions.terminal_event_count, excluded.terminal_event_count),
           digest_excluded = COALESCE(session_extensions.digest_excluded, excluded.digest_excluded),
           terminal_digest = COALESCE(session_extensions.terminal_digest, excluded.terminal_digest),
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .run(
        targetSessionId,
        captured.context_used,
        captured.context_window,
        captured.context_window_meta,
        captured.previous_agent,
        captured.digest_excluded,
        captured.terminal_native_id,
        captured.terminal_event_count,
        captured.terminal_digest,
      );
  },
};
