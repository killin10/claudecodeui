import fs from 'node:fs';

import Database from 'better-sqlite3';

import { getOpenCodeDatabasePath } from '@/shared/utils.js';

/**
 * Opens OpenCode's shared SQLite store in read-only mode, runs `read`, and guarantees
 * handle closure. Returns `undefined` when the database file does not exist yet.
 */
export function withOpenCodeDb<T>(
  read: (db: Database.Database) => T,
  databasePath = getOpenCodeDatabasePath(),
): T | undefined {
  if (!fs.existsSync(databasePath)) return undefined;
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
