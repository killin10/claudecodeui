import { getConnection } from '@/modules/database/connection.js';
import type { PersonalAgentWorkspaceRow } from '@/shared/index.js';

/**
 * Persistence for Personal Agent command receipts, user settings, and workspace
 * relocation state (`agent_commands`, `agent_settings`, `agent_workspaces`).
 * Composed into `personalAgentDb` for `server/modules/personal-agent/`.
 */
export const personalAgentWorkspaceDb = {
  //----------------- COMMAND RECEIPTS ------------

  getCommand(owner: number, key: string) {
    return getConnection()
      .prepare('SELECT fingerprint,result FROM agent_commands WHERE owner=? AND id=?')
      .get(owner, key) as { fingerprint: string; result: string } | undefined;
  },

  insertCommand(owner: number, key: string, fingerprint: string, resultJson: string) {
    getConnection()
      .prepare('INSERT INTO agent_commands(owner,id,fingerprint,result) VALUES (?,?,?,?)')
      .run(owner, key, fingerprint, resultJson);
  },

  pruneOldCommands(keepPerOwner: number) {
    const db = getConnection();
    const owners = db.prepare('SELECT DISTINCT owner FROM agent_commands').all() as { owner: number }[];
    const stmt = db.prepare(`DELETE FROM agent_commands WHERE owner=? AND rowid NOT IN (
      SELECT rowid FROM agent_commands WHERE owner=? ORDER BY rowid DESC LIMIT ?
    )`);
    for (const { owner } of owners) {
      stmt.run(owner, owner, keepPerOwner);
    }
  },

  hasCommandCreatedTask(owner: number, runId: string, taskId: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM agent_commands WHERE owner=? AND id LIKE ?
           AND json_extract(result,'$.id')=? LIMIT 1`,
        )
        .get(owner, `${runId}:create:%`, taskId),
    );
  },

  //----------------- SETTINGS ------------

  getSettingsJson(owner: number): string | undefined {
    const row = getConnection()
      .prepare('SELECT settings FROM agent_settings WHERE owner=?')
      .get(owner) as { settings: string } | undefined;
    return row?.settings;
  },

  saveSettingsJson(owner: number, settingsJson: string) {
    getConnection()
      .prepare('INSERT OR REPLACE INTO agent_settings(owner,settings) VALUES (?,?)')
      .run(owner, settingsJson);
  },

  //----------------- WORKSPACES ------------

  ensureWorkspace(owner: number, identity: string): PersonalAgentWorkspaceRow {
    const db = getConnection();
    db.prepare('INSERT OR IGNORE INTO agent_workspaces(owner,identity) VALUES (?,?)').run(owner, identity);
    return db.prepare('SELECT * FROM agent_workspaces WHERE owner=?').get(owner) as PersonalAgentWorkspaceRow;
  },

  getWorkspacePath(owner: number): string {
    const row = getConnection()
      .prepare('SELECT directory FROM agent_workspaces WHERE owner=?')
      .get(owner) as { directory: string } | undefined;
    return row?.directory ?? '';
  },

  isWorkspaceMoving(owner: number): boolean {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM agent_workspaces WHERE owner=? AND target<>''")
        .get(owner),
    );
  },

  listOtherOwnerWorkspaces(owner: number): Array<{ directory: string; target: string }> {
    return getConnection()
      .prepare('SELECT directory,target FROM agent_workspaces WHERE owner<>?')
      .all(owner) as Array<{ directory: string; target: string }>;
  },

  requestWorkspaceMove(owner: number, target: string, renamesJson: string, expectedDirectory: string): boolean {
    return (
      getConnection()
        .prepare(
          "UPDATE agent_workspaces SET target=?,renames=?,error='' WHERE owner=? AND directory=? AND (target='' OR target=?)",
        )
        .run(target, renamesJson, owner, expectedDirectory, target).changes > 0
    );
  },

  completeWorkspaceMove(owner: number, revision: number) {
    getConnection()
      .prepare("UPDATE agent_workspaces SET directory=target,target='',error='',saved=? WHERE owner=?")
      .run(revision, owner);
  },

  listPendingWorkspaceMoves(): PersonalAgentWorkspaceRow[] {
    return getConnection()
      .prepare("SELECT * FROM agent_workspaces WHERE error='' AND target<>''")
      .all() as PersonalAgentWorkspaceRow[];
  },

  failWorkspaceMove(owner: number, target: string, error: string) {
    getConnection()
      .prepare("UPDATE agent_workspaces SET target='',error=? WHERE owner=? AND target=?")
      .run(error, owner, target);
  },
};
