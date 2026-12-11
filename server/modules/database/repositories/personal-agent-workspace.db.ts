import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { PersonalAgentWorkspaceRow } from '@/shared/index.js';

import { idempotencyReceiptsDb } from './idempotency-receipts.db.js';

const AGENT_COMMAND_SCOPE = 'agent.command';
const WORKSPACE_COLUMNS = 'owner, directory, target, renames, error, revision, saved, identity';

/**
 * Persistence for Personal Agent command receipts (backed by `idempotency_receipts`),
 * and the unified assistant profile/settings/workspace state (`agent_assistants`).
 * Composed into `personalAgentDb` for `server/modules/personal-agent/`.
 */
export const personalAgentWorkspaceDb = {
  //----------------- COMMAND RECEIPTS ------------

  getCommand(owner: number, key: string) {
    const receipt = idempotencyReceiptsDb.get(owner, AGENT_COMMAND_SCOPE, key);
    return receipt ? { fingerprint: receipt.fingerprint, result: receipt.response } : undefined;
  },

  insertCommand(owner: number, key: string, fingerprint: string, resultJson: string) {
    idempotencyReceiptsDb.save(owner, AGENT_COMMAND_SCOPE, key, fingerprint, resultJson);
  },

  pruneOldCommands(keepPerOwner: number, maxAgeDays = 30, nowMs = Date.now()) {
    idempotencyReceiptsDb.pruneAgentCommands(keepPerOwner, maxAgeDays, nowMs);
  },

  //----------------- SETTINGS & ASSISTANT PROFILE ------------

  getSettingsJson(owner: number): string | undefined {
    const row = getConnection()
      .prepare('SELECT settings FROM agent_assistants WHERE owner = ?')
      .get(owner) as { settings: string | null } | undefined;
    return row?.settings ?? undefined;
  },

  saveSettingsJson(owner: number, settingsJson: string) {
    getConnection()
      .prepare(
        `INSERT INTO agent_assistants (owner, identity, settings)
         VALUES (?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET settings = excluded.settings`,
      )
      .run(owner, randomUUID(), settingsJson);
  },

  getGovernance(owner: number): { paused: boolean; dailyRunLimit: number; maxConcurrentRuns: number } {
    const row = getConnection()
      .prepare('SELECT paused, daily_run_limit, max_concurrent_runs FROM agent_assistants WHERE owner = ?')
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
        `INSERT INTO agent_assistants (owner, identity, paused, daily_run_limit, max_concurrent_runs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET
           paused = excluded.paused,
           daily_run_limit = excluded.daily_run_limit,
           max_concurrent_runs = excluded.max_concurrent_runs`,
      )
      .run(owner, randomUUID(), Number(input.paused), input.dailyRunLimit, input.maxConcurrentRuns);
  },

  //----------------- WORKSPACES ------------

  ensureWorkspace(owner: number, identity: string): PersonalAgentWorkspaceRow {
    const db = getConnection();
    db.prepare('INSERT OR IGNORE INTO agent_assistants (owner, identity) VALUES (?, ?)').run(owner, identity);
    return db
      .prepare(`SELECT ${WORKSPACE_COLUMNS} FROM agent_assistants WHERE owner = ?`)
      .get(owner) as PersonalAgentWorkspaceRow;
  },

  getWorkspacePath(owner: number): string {
    const row = getConnection()
      .prepare('SELECT directory FROM agent_assistants WHERE owner = ?')
      .get(owner) as { directory: string } | undefined;
    return row?.directory ?? '';
  },

  isWorkspaceMoving(owner: number): boolean {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM agent_assistants WHERE owner = ? AND target <> ''")
        .get(owner),
    );
  },

  listOtherOwnerWorkspaces(owner: number): Array<{ directory: string; target: string }> {
    return getConnection()
      .prepare('SELECT directory, target FROM agent_assistants WHERE owner <> ?')
      .all(owner) as Array<{ directory: string; target: string }>;
  },

  requestWorkspaceMove(owner: number, target: string, renamesJson: string, expectedDirectory: string): boolean {
    return (
      getConnection()
        .prepare(
          "UPDATE agent_assistants SET target = ?, renames = ?, error = '' WHERE owner = ? AND directory = ? AND (target = '' OR target = ?)",
        )
        .run(target, renamesJson, owner, expectedDirectory, target).changes > 0
    );
  },

  completeWorkspaceMove(owner: number, revision: number) {
    getConnection()
      .prepare("UPDATE agent_assistants SET directory = target, target = '', error = '', saved = ? WHERE owner = ?")
      .run(revision, owner);
  },

  listPendingWorkspaceMoves(): PersonalAgentWorkspaceRow[] {
    return getConnection()
      .prepare(`SELECT ${WORKSPACE_COLUMNS} FROM agent_assistants WHERE error = '' AND target <> ''`)
      .all() as PersonalAgentWorkspaceRow[];
  },

  failWorkspaceMove(owner: number, target: string, error: string) {
    getConnection()
      .prepare("UPDATE agent_assistants SET target = '', error = ? WHERE owner = ? AND target = ?")
      .run(error, owner, target);
  },
};
