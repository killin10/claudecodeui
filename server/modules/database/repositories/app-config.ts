/**
 * App config repository.
 *
 * Key-value store for application-level configuration that persists
 * across restarts (JWT secret, feature flags, etc.). Values are always
 * stored as strings; callers handle parsing.
 */

import crypto from 'crypto';

import { getConnection } from '@/modules/database/connection.js';

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, '\\$&');
}

export const appConfigDb = {
  /** Returns the stored value for a config key, or null if missing. */
  get(key: string): string | null {
    try {
      const db = getConnection();
      const row = db
        .prepare('SELECT value FROM app_config WHERE key = ?')
        .get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      // Swallow errors so early-startup reads (e.g. JWT secret) do not crash.
      return null;
    }
  },

  /**
   * Inserts or replaces a config key. Using `INSERT OR REPLACE` advances `rowid`
   * and `created_at` on updates without altering table schema, so `prunePrefix`
   * retains recently updated keys instead of evicting hot entries as oldest.
   */
  set(key: string, value: string): void {
    const db = getConnection();
    db.prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)').run(key, value);
  },

  /** Retains only the newest `maxKeep` entries matching `prefix` so ephemeral caches stay bounded. */
  prunePrefix(prefix: string, maxKeep: number): void {
    const db = getConnection();
    const pattern = `${escapeLikePrefix(prefix)}%`;
    const keep = Math.max(0, Math.floor(maxKeep));
    db.prepare(
      `DELETE FROM app_config WHERE key LIKE ? ESCAPE '\\' AND rowid NOT IN (
         SELECT rowid FROM app_config WHERE key LIKE ? ESCAPE '\\' ORDER BY rowid DESC LIMIT ?
       )`
    ).run(pattern, pattern, keep);
  },

  /**
   * Returns the JWT signing secret, generating and persisting one
   * if it does not already exist. This ensures the secret survives
   * server restarts while being created automatically on first boot.
   */
  getOrCreateJwtSecret(): string {
    let secret = appConfigDb.get('jwt_secret');
    if (!secret) {
      secret = crypto.randomBytes(64).toString('hex');
      appConfigDb.set('jwt_secret', secret);
    }
    return secret;
  },
};
