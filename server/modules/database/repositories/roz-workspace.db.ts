import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { RozWorkspaceRow } from '@/shared/index.js';

import { idempotencyReceiptsDb } from './idempotency-receipts.db.js';

const ROZ_COMMAND_SCOPE = 'roz.command';
const WORKSPACE_COLUMNS = 'owner, directory, target, renames, error, revision, saved, identity';

/**
 * Persistence for Roz command receipts (backed by `idempotency_receipts`),
 * and the unified Roz profile/settings/workspace state (`roz_profiles`).
 * Composed into `rozDb` for `server/modules/roz/`.
 */
export const rozWorkspaceDb = {
  //----------------- COMMAND RECEIPTS ------------

  getCommand(owner: number, key: string) {
    const receipt = idempotencyReceiptsDb.get(owner, ROZ_COMMAND_SCOPE, key);
    return receipt ? { fingerprint: receipt.fingerprint, result: receipt.response } : undefined;
  },

  insertCommand(owner: number, key: string, fingerprint: string, resultJson: string) {
    idempotencyReceiptsDb.save(owner, ROZ_COMMAND_SCOPE, key, fingerprint, resultJson);
  },

  // Change the replay answer in the same commit that consumes this reply's fallback.
  markReplySteered(owner: number, key: string) {
    getConnection().prepare(`UPDATE idempotency_receipts SET response=json_set(response,'$.effective','steered')
      WHERE user_id=? AND scope=? AND token=?`).run(owner, ROZ_COMMAND_SCOPE, key);
  },

  pruneOldCommands(keepPerOwner: number, maxAgeDays = 30, nowMs = Date.now()) {
    idempotencyReceiptsDb.pruneRozCommands(keepPerOwner, maxAgeDays, nowMs);
  },

  //----------------- SETTINGS & ROZ PROFILE ------------

  getSettingsJson(owner: number): string | undefined {
    const row = getConnection()
      .prepare('SELECT settings FROM roz_profiles WHERE owner = ?')
      .get(owner) as { settings: string | null } | undefined;
    return row?.settings ?? undefined;
  },

  saveSettingsJson(owner: number, settingsJson: string) {
    getConnection()
      .prepare(
        `INSERT INTO roz_profiles (owner, identity, settings)
         VALUES (?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET settings = excluded.settings`,
      )
      .run(owner, randomUUID(), settingsJson);
  },

  getGovernance(owner: number): { paused: boolean; dailyRunLimit: number; maxConcurrentRuns: number } {
    const row = getConnection()
      .prepare('SELECT paused, daily_run_limit, max_concurrent_runs FROM roz_profiles WHERE owner = ?')
      .get(owner) as { paused: number; daily_run_limit: number; max_concurrent_runs: number } | undefined;
    return {
      paused: Boolean(row?.paused),
      dailyRunLimit: row?.daily_run_limit ?? 0,
      maxConcurrentRuns: row?.max_concurrent_runs ?? 0,
    };
  },

  saveGovernance(owner: number, input: { paused: boolean; dailyRunLimit: number; maxConcurrentRuns: number }) {
    getConnection()
      .prepare(
        `INSERT INTO roz_profiles (owner, identity, paused, daily_run_limit, max_concurrent_runs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET
           paused = excluded.paused,
           daily_run_limit = excluded.daily_run_limit,
           max_concurrent_runs = excluded.max_concurrent_runs`,
      )
      .run(owner, randomUUID(), Number(input.paused), input.dailyRunLimit, input.maxConcurrentRuns);
  },

  //----------------- WORKSPACES ------------

  // Digest inspection must not create a profile or bootstrap a workspace.
  getWorkspace(owner: number): RozWorkspaceRow | undefined {
    return getConnection().prepare(`SELECT ${WORKSPACE_COLUMNS} FROM roz_profiles WHERE owner = ?`)
      .get(owner) as RozWorkspaceRow | undefined;
  },

  ensureWorkspace(owner: number, identity: string): RozWorkspaceRow {
    const db = getConnection();
    db.prepare('INSERT OR IGNORE INTO roz_profiles (owner, identity) VALUES (?, ?)').run(owner, identity);
    return db
      .prepare(`SELECT ${WORKSPACE_COLUMNS} FROM roz_profiles WHERE owner = ?`)
      .get(owner) as RozWorkspaceRow;
  },

  getWorkspacePath(owner: number): string {
    const row = getConnection()
      .prepare('SELECT directory FROM roz_profiles WHERE owner = ?')
      .get(owner) as { directory: string } | undefined;
    return row?.directory ?? '';
  },

  isWorkspaceMoving(owner: number): boolean {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM roz_profiles WHERE owner = ? AND target <> ''")
        .get(owner),
    );
  },

  /** Workspace moves exclude the caller; the shared Worktree root must exclude every owner. */
  listWorkspacePaths(excludeOwner?: number): Array<{ directory: string; target: string }> {
    return getConnection()
      .prepare('SELECT directory, target FROM roz_profiles WHERE owner IS NOT ?')
      .all(excludeOwner ?? null) as Array<{ directory: string; target: string }>;
  },

  requestWorkspaceMove(owner: number, target: string, renamesJson: string, expectedDirectory: string): boolean {
    return (
      getConnection()
        .prepare(
          "UPDATE roz_profiles SET target = ?, renames = ?, error = '' WHERE owner = ? AND directory = ? AND (target = '' OR target = ?)",
        )
        .run(target, renamesJson, owner, expectedDirectory, target).changes > 0
    );
  },

  completeWorkspaceMove(owner: number, revision: number) {
    getConnection()
      .prepare("UPDATE roz_profiles SET directory = target, target = '', error = '', saved = ? WHERE owner = ?")
      .run(revision, owner);
  },

  listPendingWorkspaceMoves(): RozWorkspaceRow[] {
    return getConnection()
      .prepare(`SELECT ${WORKSPACE_COLUMNS} FROM roz_profiles WHERE error = '' AND target <> ''`)
      .all() as RozWorkspaceRow[];
  },

  failWorkspaceMove(owner: number, target: string, error: string) {
    getConnection()
      .prepare("UPDATE roz_profiles SET target = '', error = ? WHERE owner = ? AND target = ?")
      .run(error, owner, target);
  },
};
