import fs from 'node:fs';

import Database from 'better-sqlite3';

import { getOpenCodeDatabasePath } from '@/shared/utils.js';

/**
 * Opens OpenCode's shared SQLite store in read-only mode, returning `null` when
 * the database file does not exist yet. Callers must close the returned handle in
 * a `finally` block. Used by async OpenCode readers (`opencode-search.provider`,
 * `provider-token-usage.service`).
 */
export function openOpenCodeDbReadonly(databasePath = getOpenCodeDatabasePath()): Database.Database | null {
  if (!fs.existsSync(databasePath)) return null;
  return new Database(databasePath, { readonly: true, fileMustExist: true });
}

/**
 * Opens OpenCode's shared SQLite store in read-only mode, runs `read`, and guarantees
 * handle closure. Returns `undefined` when the database file does not exist yet.
 * Used by OpenCode models, agent, catalog, sessions, and synchronizer providers.
 */
export function withOpenCodeDb<T>(
  read: (db: Database.Database) => T,
  databasePath = getOpenCodeDatabasePath(),
): T | undefined {
  const db = openOpenCodeDbReadonly(databasePath);
  if (!db) return undefined;
  try {
    return read(db);
  } finally {
    db.close();
  }
}
