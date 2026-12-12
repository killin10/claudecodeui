import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import path from 'node:path';

import type { Database } from 'better-sqlite3';

import { fingerprint } from '@/shared/index.js';

function stat(file: string) {
  try {
    return lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    // A stale recorded directory can have a parent which is now a regular file.
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    return undefined;
  }
}
const conflict = (file: string) => console.warn('[Roz migration] Keeping conflicting entry:', file);

function moveManagedRoot(db: Database, legacy: string, current: string) {
  // A destination can already belong to another session even if its folder
  // has not been created yet. Do not move a workspace into that reservation.
  const reserved = db.prepare(`
    SELECT old.directory FROM roz_sessions old JOIN roz_sessions dest
      ON dest.directory = ? || substr(old.directory, length(?) + 1)
    WHERE old.directory = ? OR instr(old.directory, ?) = 1
  `).pluck().all(current, legacy, legacy, legacy + path.sep) as string[];
  const remaining = new Set(reserved.map(dir => dir.slice(legacy.length + 1).split(path.sep)[0]));
  for (const directory of reserved) conflict(directory);
  const source = stat(legacy);
  const target = stat(current);
  if ((source && !source.isDirectory()) || (target && !target.isDirectory())) {
    throw new Error(`Cannot migrate Roz workspace root: expected directories at ${legacy} and ${current}`);
  }
  if (!source) return remaining;
  if (!target && !remaining.size) {
    renameSync(legacy, current);
    return remaining;
  }
  if (!target) mkdirSync(current, { mode: 0o700 });
  for (const entry of readdirSync(legacy, { withFileTypes: true })) {
    const from = path.join(legacy, entry.name);
    const to = path.join(current, entry.name);
    if (remaining.has(entry.name) || !entry.isDirectory() || stat(to)) {
      conflict(from);
      remaining.add(entry.name);
    } else {
      renameSync(from, to);
    }
  }
  if (!remaining.size) rmdirSync(legacy);
  return remaining;
}

// Creation fingerprints include projectPath. Rewrite only a provably identical
// original Roz request; an opaque or unrelated receipt must not gain replay rights.
function moveCreateReceipts(db: Database, relocate: (value: string) => string) {
  const rows = db.prepare(`
    SELECT r.rowid AS id, r.fingerprint, r.response, s.model, s.effort
    FROM idempotency_receipts r JOIN roz_sessions s ON r.token='roz.' || s.id AND r.user_id=s.owner
    WHERE r.scope='create' AND json_valid(r.response)
  `).all() as { id: number; fingerprint: string; response: string; model: string; effort: string }[];
  const update = db.prepare('UPDATE idempotency_receipts SET fingerprint=?, response=? WHERE rowid=?');
  for (const row of rows) {
    const response = JSON.parse(row.response);
    if (typeof response?.projectPath !== 'string') continue;
    const next = relocate(response.projectPath);
    if (next === response.projectPath) continue;
    const request = {
      provider: response.provider, projectPath: response.projectPath, title: response.title,
      model: row.model || undefined, effort: row.effort || undefined, permissionMode: response.permissionMode,
    };
    if (fingerprint(request) === row.fingerprint) {
      update.run(fingerprint({ ...request, projectPath: next }), JSON.stringify({ ...response, projectPath: next }), row.id);
    }
  }
}

function migrateMetadata(directory: string) {
  // Don't resolve a stale relative path against the server's working directory,
  // or follow a symlink discovered while enumerating managed workspaces.
  if (!path.isAbsolute(directory) || !stat(directory)?.isDirectory()) return;
  const old = path.join(directory, '.cloudcli-assistant');
  const entry = stat(old);
  if (!entry) return;
  const target = path.join(directory, '.cloudcli-roz');
  if (!entry.isDirectory() || stat(target)) conflict(old);
  else renameSync(old, target);
}

/** The workspace visibility check keeps both sides of an unresolved managed-root collision private. */
export function isRetainedRozWorkspace(dbRoot: string, directory: string) {
  return path.dirname(directory) === path.resolve(dbRoot, 'assistant-workspaces')
    && Boolean(stat(directory) && stat(path.join(dbRoot, 'roz-workspaces')));
}

/** Database startup calls this before Roz can open sessions or materialize artifacts. */
export function migrateRozDirectories(db: Database) {
  if (db.memory) return;
  const root = path.dirname(path.resolve(db.name));
  const legacy = path.join(root, 'assistant-workspaces');
  const current = path.join(root, 'roz-workspaces');
  db.transaction(() => {
    // Serialize competing startups. Filesystem renames cannot roll back with SQL;
    // a retry therefore repairs DB paths even when the old root is already gone.
    const remaining = moveManagedRoot(db, legacy, current);
    function relocate(stored: string) {
      const value = path.sep === '/' ? stored : stored.replaceAll('/', path.sep);
      if (value === legacy) return remaining.size ? stored : current;
      if (!value.startsWith(legacy + path.sep)) return stored;
      const suffix = value.slice(legacy.length + 1);
      return remaining.has(suffix.split(path.sep)[0]) ? stored : current + path.sep + suffix;
    }

    // projects.project_path is UNIQUE, and sessions.project_path references it
    // ON UPDATE CASCADE. Update binding cwds before firing the session-directory trigger.
    for (const [table, column] of [
      ['roz_profiles', 'directory'], ['roz_profiles', 'target'], ['roz_sessions', 'directory'],
      ['roz_sessions', 'cwd'], ['roz_tasks', 'cwd'], ['projects', 'project_path'], ['sessions', 'project_path'],
    ]) {
      const nativePath = path.sep === '/' ? column : `replace(${column}, '/', char(92))`;
      const paths = db.prepare(`SELECT DISTINCT ${column} FROM ${table}
        WHERE ${nativePath}=? OR instr(${nativePath}, ?)=1`).pluck().all(legacy, legacy + path.sep) as string[];
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`);
      for (const old of paths) {
        const next = relocate(old);
        if (next === old) continue;
        if (table === 'projects' && db.prepare('SELECT 1 FROM projects WHERE project_path=?').get(next)) {
          // Prefer the existing project's identity and keep its customizations.
          console.warn('[Roz migration] Merging duplicate project path:', old, 'into', next);
          // Move session references first: deleting the duplicate sets them to NULL otherwise.
          db.prepare('UPDATE sessions SET project_path=? WHERE project_path=?').run(next, old);
          db.prepare(`UPDATE projects SET custom_project_name=COALESCE(custom_project_name,
            (SELECT custom_project_name FROM projects WHERE project_path=?)),
            isStarred=MAX(isStarred,(SELECT isStarred FROM projects WHERE project_path=?))
            WHERE project_path=?`).run(old, old, next);
          db.prepare('DELETE FROM projects WHERE project_path=?').run(old);
        } else {
          update.run(next, old);
        }
      }
    }
    moveCreateReceipts(db, relocate);

    const directories = new Set(db.prepare(`
      SELECT directory FROM roz_profiles WHERE directory<>''
      UNION SELECT directory FROM roz_sessions WHERE directory<>''
    `).pluck().all() as string[]);
    if (stat(current)?.isDirectory()) {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.isDirectory()) directories.add(path.join(current, entry.name));
      }
    }
    for (const directory of directories) migrateMetadata(directory);
  }).immediate();
}
