import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { getConnection, getDatabasePath, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { relocateAssistantThread } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

import { AssistantError, assistantStrings } from './agent-i18n.js';
import { openingAssistantSession } from './agent-session.js';
import { agentService } from './agent.service.js';

const META = '.cloudcli-assistant';
type Workspace = {
  owner: number;
  directory: string;
  target: string;
  error: string;
  revision: number;
  saved: number;
  renames: string;
  identity: string;
};
const processing = new Set<number>();

function status(owner: number): Workspace {
  const db = getConnection();
  db.prepare('INSERT OR IGNORE INTO agent_workspaces(owner,identity) VALUES (?,?)').run(owner, randomUUID());
  return db.prepare('SELECT * FROM agent_workspaces WHERE owner=?').get(owner) as Workspace;
}

async function stat(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function resolveDirectory(input: unknown, allowNew: boolean) {
  if (typeof input !== 'string' || !input.trim()) throw new AssistantError('workspacePath');
  const expanded = input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : input;
  if (!path.isAbsolute(expanded)) throw new AssistantError('workspacePath');
  const directory = path.resolve(expanded);
  if (directory === path.dirname(directory)) throw new AssistantError('workspacePath');
  try {
    if (allowNew && !(await stat(directory)))
      return path.join(await fs.realpath(path.dirname(directory)), path.basename(directory));
    const canonical = await fs.realpath(directory);
    if (!(await fs.stat(canonical)).isDirectory()) throw new AssistantError('workspacePath');
    return canonical;
  } catch (error) {
    if (error instanceof AssistantError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
      throw new AssistantError('workspacePath');
    }
    throw error;
  }
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return (
    !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  );
}

function sources(row: Workspace) {
  if (row.directory) return [{ source: row.directory, prefix: '' }];
  const legacy = getConnection()
    .prepare("SELECT id,directory,task FROM agent_bindings WHERE owner=? AND cwd='' ORDER BY rowid DESC")
    .all(row.owner) as { id: string; directory: string; task: string }[];
  const main = legacy.find((item) => !item.task);
  return legacy.map((item) => ({
    source: item.directory,
    prefix: item === main ? '' : path.join('previous-workspaces', item.id),
  }));
}

function checkOtherOwners(owner: number, target: string) {
  const rows = getConnection()
    .prepare('SELECT directory,target FROM agent_workspaces WHERE owner<>?')
    .all(owner) as Workspace[];
  if (
    rows.some((row) =>
      [row.directory, row.target].some((dir) => dir && (contains(dir, target) || contains(target, dir))),
    )
  )
    throw new AssistantError('workspaceOverlap', 409);
}

async function plan(row: Workspace, input: unknown, renames: Record<string, unknown> = {}) {
  const target = await resolveDirectory(input, true);
  const dbRoot = path.dirname(await fs.realpath(getDatabasePath()));
  checkOtherOwners(row.owner, target);
  const roots = sources(row);
  const reserved = [...roots.map((item) => item.source), path.join(dbRoot, 'assistant-workspaces')];
  if (
    contains(target, dbRoot) ||
    reserved.some((dir) => dir && (contains(dir, target) || contains(target, dir)))
  )
    throw new AssistantError('workspaceOverlap');
  const entries: { source: string; relative: string }[] = [];
  for (const { source, prefix } of roots) {
    if (!(await stat(source)) && !row.directory) continue;
    const canonicalSource = await fs.realpath(source);
    if (contains(canonicalSource, target) || contains(target, canonicalSource))
      throw new AssistantError('workspaceOverlap');
    for (const name of await fs.readdir(source)) {
      if (name === META) {
        if (row.directory) continue;
        throw new Error(path.join(source, name));
      }
      const original = path.join(prefix, name);
      const filename = Object.hasOwn(renames, original) ? renames[original] : name;
      if (
        typeof filename !== 'string' ||
        !filename.trim() ||
        filename !== path.basename(filename) ||
        ['.', '..', META].includes(filename)
      )
        throw new AssistantError('workspacePath');
      const relative = path.join(prefix, filename);
      if (
        entries.some(
          (other) =>
            other.relative === relative ||
            contains(other.relative, relative) ||
            contains(relative, other.relative),
        )
      )
        throw new AppError(relative, { statusCode: 409, code: 'DIRECTORY_CONFLICT' });
      entries.push({ source: path.join(source, name), relative });
    }
  }
  return { target, entries };
}

async function hash(file: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function conflicting(source: string, target: string): Promise<boolean> {
  const existing = await stat(target);
  if (!existing) return false;
  const info = await fs.lstat(source);
  if (info.isFile() && existing.isFile()) return (await hash(source)) !== (await hash(target));
  if (info.isSymbolicLink() && existing.isSymbolicLink())
    return (await fs.readlink(source)) !== (await fs.readlink(target));
  if (!info.isDirectory() || !existing.isDirectory()) return true;
  for (const name of await fs.readdir(source)) {
    if (await conflicting(path.join(source, name), path.join(target, name))) return true;
  }
  return false;
}

async function ensureDirectory(directory: string) {
  await fs.mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error(directory);
}

// Publish each verified file exclusively. An interrupted copy can reuse identical files.
async function copyEntry(source: string, target: string): Promise<void> {
  const info = await fs.lstat(source);
  if (info.isDirectory()) {
    await ensureDirectory(target);
    for (const name of await fs.readdir(source))
      await copyEntry(path.join(source, name), path.join(target, name));
    return;
  }
  const existing = await stat(target);
  if (info.isSymbolicLink()) {
    const link = await fs.readlink(source);
    if (existing?.isSymbolicLink() && (await fs.readlink(target)) === link) return;
    await fs.symlink(link, target);
    return;
  }
  if (!info.isFile()) throw new Error(source);
  if (existing) {
    if (existing.isFile() && (await hash(source)) === (await hash(target))) return;
    throw new Error(target);
  }
  const temporary = path.join(path.dirname(target), '.assistant-copy-' + randomUUID());
  try {
    await fs.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
    if ((await hash(source)) !== (await hash(temporary))) throw new Error(source);
    await fs.link(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function metadata(root: string, identity: string, initialize: boolean) {
  const directory = path.join(root, META);
  if (initialize && !(await stat(directory))) {
    const staged = await fs.mkdtemp(path.join(root, '.assistant-init-'));
    try {
      await fs.writeFile(path.join(staged, 'identity'), identity, { mode: 0o600 });
      await fs.rename(staged, directory);
    } finally {
      await fs.rm(staged, { recursive: true, force: true });
    }
  }
  if (
    !(await fs.lstat(directory)).isDirectory() ||
    (await fs.readFile(path.join(directory, 'identity'), 'utf8')) !== identity
  )
    throw new Error(directory);
  return directory;
}

async function syncWorkspaceFiles(row: Workspace, root: string, initialize: boolean) {
  const meta = await metadata(root, row.identity, initialize);
  const db = getConnection();
  const data = db.transaction(() => ({
    settings: agentService.settings(row.owner),
    artifacts: db
      .prepare('SELECT a.task,a.version,a.body FROM agent_artifacts a JOIN agent_tasks t ON t.id=a.task WHERE t.owner=?')
      .all(row.owner) as { task: string; version: number; body: string }[],
  }))();
  for (const field of ['instructions', 'profile', 'memory'] as const) {
    await atomicFile(path.join(meta, field + '.md'), data.settings[field]);
  }
  const artifacts = path.join(meta, 'artifacts');
  await ensureDirectory(artifacts);
  for (const artifact of data.artifacts) {
    const taskDir = path.join(artifacts, artifact.task);
    await ensureDirectory(taskDir);
    const file = path.join(taskDir, artifact.version + '.md');
    await immutableText(file, artifact.body, Boolean(row.target));
  }
}

async function immutableText(file: string, content: string, verify: boolean) {
  const info = await stat(file);
  if (!info) return atomicFile(file, content);
  if (!info.isFile() || (verify && (await fs.readFile(file, 'utf8')) !== content)) throw new Error(file);
}

async function atomicFile(file: string, content: string) {
  const tmp = path.join(path.dirname(file), '.write-' + randomUUID());
  try {
    await fs.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function switchDirectory(row: Workspace) {
  const db = getConnection();
  const candidates = db
    .prepare(
      `SELECT b.id,b.session,b.provider,s.provider_session_id AS thread
    FROM agent_bindings b LEFT JOIN sessions s ON s.session_id=b.session LEFT JOIN agent_tasks t ON t.id=b.task
    WHERE b.owner=? AND b.cwd=? AND coalesce(t.cwd,'')='' AND b.rowid=(SELECT max(other.rowid) FROM agent_bindings other
    WHERE other.owner=b.owner AND other.task=b.task)`,
    )
    .all(row.owner, row.directory) as {
    id: string;
    session: string;
    provider: string;
    thread: string | null;
  }[];
  const bindings: typeof candidates = [];
  for (const candidate of candidates) {
    try {
      if (await relocateAssistantThread(candidate.provider, candidate.thread ?? '', row.target))
        bindings.push(candidate);
    } catch (error) {
      // Files have been verified. A new binding can recover the conversation from the local history.
      console.warn('[Assistant] Could not relocate native session', candidate.session, String(error));
    }
  }
  db.transaction(() => {
    projectsDb.createProjectPath(row.target);
    for (const binding of bindings) {
      db.prepare('UPDATE agent_bindings SET cwd=? WHERE id=?').run(row.target, binding.id);
      if (binding.session)
        sessionsDb.updateSessionProjectPath(binding.session, row.target);
    }
    db.prepare("UPDATE agent_workspaces SET directory=target,target='',error='',saved=? WHERE owner=?").run(
      row.revision,
      row.owner,
    );
    const queued = db
      .prepare(
        `SELECT r.* FROM agent_runs r JOIN agent_bindings b ON b.id=r.binding
      WHERE r.owner=? AND r.state='queued' AND b.cwd=? ORDER BY r.rowid`,
      )
      .all(row.owner, row.directory) as (Parameters<typeof agentService.replaceBinding>[0] & {
      id: string;
    })[];
    for (const run of queued) {
      const binding = agentService.binding(row.owner, run.task, run, false, row.target);
      db.prepare('UPDATE agent_runs SET binding=? WHERE id=?').run(binding, run.id);
    }
  })();
  broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), row.owner);
}

async function process(row: Workspace) {
  if (!row.target) return;
  if (
    openingAssistantSession(row.owner) ||
    getConnection().prepare("SELECT 1 FROM agent_runs WHERE owner=? AND state='active'").get(row.owner)
  )
    return;
  const { target, entries } = await plan(row, row.target, JSON.parse(row.renames));
  for (const entry of entries)
    if (await conflicting(entry.source, path.join(target, entry.relative)))
      throw new AppError(path.join(target, entry.relative), { statusCode: 409, code: 'DIRECTORY_CONFLICT' });
  await ensureDirectory(target);
  await metadata(target, row.identity, true);
  for (const entry of entries) {
    const parts = entry.relative.split(path.sep);
    let parent = target;
    for (const name of parts.slice(0, -1)) {
      parent = path.join(parent, name);
      await ensureDirectory(parent);
    }
    await copyEntry(entry.source, path.join(target, entry.relative));
  }
  await syncWorkspaceFiles(row, target, false);
  await switchDirectory(row);
}

/** The worker drains active runs before copying. Durable requests survive service restarts. */
export const agentWorkspace = {
  /** Updates human-readable settings markdown files when the owner has a configured workspace directory. */
  async syncSettings(owner: number) {
    const row = status(owner);
    if (!row.directory || row.target) return;
    const meta = await metadata(row.directory, row.identity, false);
    const current = agentService.settings(owner);
    for (const field of ['instructions', 'profile', 'memory'] as const) {
      await atomicFile(path.join(meta, field + '.md'), current[field]);
    }
  },
  /** Writes one immutable artifact markdown file into the owner's configured workspace directory if present. */
  async writeArtifact(owner: number, taskId: string, version: number, body: string) {
    const row = status(owner);
    if (!row.directory || row.target) return;
    const meta = await metadata(row.directory, row.identity, false);
    const artifacts = path.join(meta, 'artifacts');
    await ensureDirectory(artifacts);
    const directory = path.join(artifacts, taskId);
    await ensureDirectory(directory);
    await immutableText(path.join(directory, version + '.md'), body, false);
  },
  // Before a workspace is selected, historical text artifacts may exist only in SQLite.
  async preserveTaskArtifacts(owner: number, id: string) {
    const db = getConnection();
    const records = db.prepare('SELECT version,body FROM agent_artifacts WHERE task=? ORDER BY version')
      .all(id) as { version: number; body: string }[];
    if (!records.length) return;
    const row = status(owner);
    if (row.target) throw new AssistantError('workspaceBusy', 409);
    const binding = db.prepare('SELECT directory FROM agent_bindings WHERE owner=? AND task=? ORDER BY rowid LIMIT 1')
      .get(owner, id) as { directory: string } | undefined;
    const root = row.directory || binding?.directory;
    if (!root) return;
    if (!row.directory) await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const meta = await metadata(root, row.identity, !row.directory);
    const artifacts = path.join(meta, 'artifacts');
    await ensureDirectory(artifacts);
    const directory = path.join(artifacts, id);
    await ensureDirectory(directory);
    for (const record of records) await immutableText(path.join(directory, record.version + '.md'), record.body, false);
  },
  status(owner: number) {
    const { directory, target, error, saved, revision } = status(owner);
    const main = getConnection()
      .prepare("SELECT directory FROM agent_bindings WHERE owner=? AND task='' ORDER BY rowid DESC LIMIT 1")
      .get(owner) as { directory: string } | undefined;
    return {
      directory,
      target,
      error,
      saved,
      revision,
      displayDirectory: directory || main?.directory || '',
    };
  },
  resolveDirectory,
  async preview(owner: number, input: unknown) {
    const row = status(owner);
    const { target, entries } = await plan(row, input);
    const conflicts = [];
    for (const entry of entries)
      if (await conflicting(entry.source, path.join(target, entry.relative))) conflicts.push(entry.relative);
    if (await stat(path.join(target, META))) await metadata(target, row.identity, false);
    return {
      source: row.directory,
      sources: sources(row).map((item) => item.source),
      target,
      files: entries.map((e) => e.relative),
      conflicts,
    };
  },
  async request(owner: number, input: unknown, expected: unknown, renames: Record<string, unknown> = {}) {
    const row = status(owner);
    const { target, entries } = await plan(row, input, renames);
    for (const entry of entries)
      if (await conflicting(entry.source, path.join(target, entry.relative)))
        throw new AppError(path.join(target, entry.relative), {
          statusCode: 409,
          code: 'DIRECTORY_CONFLICT',
        });
    checkOtherOwners(owner, target);
    const changed = getConnection()
      .prepare(
        "UPDATE agent_workspaces SET target=?,renames=?,error='' WHERE owner=? AND directory=? AND (target='' OR target=?)",
      )
      .run(
        target,
        JSON.stringify(renames),
        owner,
        typeof expected === 'string' ? expected : '',
        target,
      ).changes;
    if (!changed) throw new AssistantError('workspaceBusy', 409);
    return this.status(owner);
  },
  tick() {
    const rows = getConnection()
      .prepare("SELECT * FROM agent_workspaces WHERE error='' AND target<>''")
      .all() as Workspace[];
    for (const row of rows) {
      if (processing.has(row.owner)) continue;
      processing.add(row.owner);
      void process(row)
        .catch((error) => {
          console.error('[Assistant] Workspace migration failed:', error);
          const safeError =
            error instanceof AssistantError
              ? error.messageFor(row.owner)
              : error instanceof AppError
                ? error.message
                : assistantStrings(row.owner).failed;
          getConnection()
            .prepare("UPDATE agent_workspaces SET target='',error=? WHERE owner=? AND target=?")
            .run(safeError, row.owner, row.target);
          broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), row.owner);
        })
        .finally(() => processing.delete(row.owner));
    }
  },
};
