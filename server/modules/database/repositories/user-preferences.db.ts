import { getConnection } from '@/modules/database/connection.js';

/**
 * Preference keys reserved for internal backend stores (such as Pi bash approvals)
 * persisted in `user_preferences` via `getPreference`/`updatePreference` that must
 * never be exposed to or overwritten by generic `/api/user/preferences`.
 * Consumed by `user-preferences.db.ts` and `user.service.ts` via `@/modules/database/index.js`.
 */
export const INTERNAL_USER_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'pi_bash_approvals',
]);

type PreferenceRow = {
  preference_key: string;
  preference_value: string;
};

/**
 * Decodes one stored preference, dropping any row whose JSON no longer parses
 * rather than failing the whole read. A single corrupted value must not cost
 * the user every other setting they have.
 */
function decodePreference(row: PreferenceRow): [string, unknown] | null {
  try {
    return [row.preference_key, JSON.parse(row.preference_value) as unknown];
  } catch {
    console.warn(`[UserPreferences] Dropping unreadable value for "${row.preference_key}"`);
    return null;
  }
}

export const userPreferencesDb = {
  /**
   * Reads a single preference row by key, distinguishing an absent row from a stored value.
   * Consumed by Providers (`piApprovalStore`).
   */
  getPreference(userId: number, key: string): { found: true; value: unknown } | { found: false } {
    const row = getConnection()
      .prepare(
        `SELECT preference_key, preference_value
         FROM user_preferences
         WHERE user_id = ? AND preference_key = ?`
      )
      .get(userId, key) as PreferenceRow | undefined;
    if (!row) return { found: false };
    const decoded = decodePreference(row);
    return decoded ? { found: true, value: decoded[1] } : { found: false };
  },

  /**
   * Atomically reads and updates a single preference key inside a SQLite transaction.
   * Return `{ write: true, value, result }` to upsert (`value === undefined` deletes the row),
   * or `{ write: false, result }` to leave the row untouched.
   * Consumed by Providers (`piApprovalStore`).
   */
  updatePreference<T>(
    userId: number,
    key: string,
    updater: (
      current: { found: true; value: unknown } | { found: false },
    ) => { write: true; value: unknown; result: T } | { write: false; result: T },
  ): T {
    const db = getConnection();
    return db.transaction(() => {
      const row = db
        .prepare(
          `SELECT preference_key, preference_value
           FROM user_preferences
           WHERE user_id = ? AND preference_key = ?`
        )
        .get(userId, key) as PreferenceRow | undefined;
      const decoded = row ? decodePreference(row) : null;
      const current = decoded ? ({ found: true as const, value: decoded[1] }) : ({ found: false as const });
      const outcome = updater(current);
      if (outcome.write) {
        if (outcome.value === undefined) {
          db.prepare('DELETE FROM user_preferences WHERE user_id = ? AND preference_key = ?').run(userId, key);
        } else {
          db.prepare(
            `INSERT INTO user_preferences (user_id, preference_key, preference_value, updated_at)
             VALUES (?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id, preference_key) DO UPDATE SET
               preference_value = excluded.preference_value,
               updated_at = CURRENT_TIMESTAMP`
          ).run(userId, key, JSON.stringify(outcome.value));
        }
      }
      return outcome.result;
    })();
  },

  /**
   * Returns every preference the user has ever set, as one object.
   *
   * The client fetches this once on start-up, so absent keys simply mean "the
   * user never changed this" and the client applies its own default.
   */
  getPreferences(userId: number): Record<string, unknown> {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT preference_key, preference_value
         FROM user_preferences
         WHERE user_id = ?`
      )
      .all(userId) as PreferenceRow[];

    const preferences: Record<string, unknown> = {};
    for (const row of rows) {
      if (INTERNAL_USER_PREFERENCE_KEYS.has(row.preference_key)) {
        continue;
      }
      const decoded = decodePreference(row);
      if (decoded) {
        preferences[decoded[0]] = decoded[1];
      }
    }

    return preferences;
  },

  /**
   * Merge-patches preferences: keys present in `updates` are written, keys
   * absent are left alone, and a key given as `undefined` is deleted.
   *
   * Runs in one transaction so a multi-key save from the settings dialog can
   * never be observed half-applied.
   */
  savePreferences(userId: number, updates: Record<string, unknown>): void {
    const db = getConnection();
    const upsert = db.prepare(
      `INSERT INTO user_preferences (user_id, preference_key, preference_value, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, preference_key) DO UPDATE SET
         preference_value = excluded.preference_value,
         updated_at = CURRENT_TIMESTAMP`
    );
    const remove = db.prepare(
      'DELETE FROM user_preferences WHERE user_id = ? AND preference_key = ?'
    );

    db.transaction(() => {
      for (const [key, value] of Object.entries(updates)) {
        if (INTERNAL_USER_PREFERENCE_KEYS.has(key)) {
          continue;
        }
        if (value === undefined) {
          remove.run(userId, key);
          continue;
        }
        upsert.run(userId, key, JSON.stringify(value));
      }
    })();
  },
};
