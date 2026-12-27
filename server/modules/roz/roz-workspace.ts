import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  getDatabasePath,
  rozWorktreeRoot,
  rozDb,
  projectsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { relocateRozThread } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError, type RozWorkspaceRow } from '@/shared/index.js';

import { rozContext } from './roz-context-store.js';
import { RozError, rozStrings } from './roz-i18n.js';
import {
  ROZ_META_DIR as META,
  rozArtifactPath,
  rozWorkspacesRoot,
} from './roz-paths.js';
import { openingRozSession } from './roz-session.js';
import { wakeRozWorker } from './roz-wake.js';
import { rozService, runCommittedTransaction } from './roz.service.js';

type Workspace = RozWorkspaceRow;
const processing = new Set<number>();
const inFlightMigrations = new Set<Promise<void>>();
const managed = new Set(['instructions.md', 'profile.md', 'memory.md', 'memory']);

async function findConflicts(entries: { source: string; relative: string }[], target: string): Promise<string[]> {
  const conflicts: string[] = [];
  for (const entry of entries) {
    if (await conflicting(entry.source, path.join(target, entry.relative))) {
      conflicts.push(entry.relative);
    }
  }
  return conflicts;
}

async function assertNoConflicts(entries: { source: string; relative: string }[], target: string): Promise<void> {
  const [first] = await findConflicts(entries, target);
  if (first !== undefined) {
    throw new AppError(path.join(target, first), { statusCode: 409, code: 'DIRECTORY_CONFLICT' });
  }
}

function status(owner: number): Workspace {
  return rozDb.ensureWorkspace(owner, randomUUID());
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
  if (typeof input !== 'string' || !input.trim()) throw new RozError('workspacePath');
  if (input.split(path.sep).includes('..')) throw new RozError('workspacePath');
  const expanded = input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : input;
  if (!path.isAbsolute(expanded)) throw new RozError('workspacePath');
  const directory = path.resolve(expanded);
  if (allowNew) rozContext.checkPath(directory);
  if (directory === path.dirname(directory)) throw new RozError('workspacePath');
  try {
    if (allowNew && !(await stat(directory)))
      return path.join(await fs.realpath(path.dirname(directory)), path.basename(directory));
    const canonical = await fs.realpath(directory);
    if (!(await fs.stat(canonical)).isDirectory()) throw new RozError('workspacePath');
    return canonical;
  } catch (error) {
    if (error instanceof RozError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
      throw new RozError('workspacePath');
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
  const legacy = rozDb.listLegacyRozSessions(row.owner);
  const main = legacy.find((item) => !item.task);
  return legacy.map((item) => ({
    source: item.directory,
    prefix: item === main ? '' : path.join('previous-workspaces', item.id),
  }));
}

function checkOtherOwners(owner: number, target: string) {
  const rows = rozDb.listWorkspacePaths(owner);
  if (
    rows.some((row) =>
      [row.directory, row.target].some((dir) => dir && (contains(dir, target) || contains(target, dir))),
    )
  )
    throw new RozError('workspaceOverlap', 409);
}

async function plan(row: Workspace, input: unknown, renames: Record<string, unknown> = {}) {
  const target = await resolveDirectory(input, true);
  const dbRoot = path.dirname(await fs.realpath(getDatabasePath()));
  checkOtherOwners(row.owner, target);
  const roots = sources(row);
  const contextRoot = rozContext.initialize(row);
  if (!row.directory) roots.push({ source: contextRoot, prefix: '' });
  const reserved = [...roots.map((item) => item.source), rozWorkspacesRoot(dbRoot), rozWorktreeRoot()];
  if (
    contains(target, dbRoot) ||
    /^roz-data(?:-[a-f0-9]{24})?(?:[\\/]|$)/i.test(path.relative(dbRoot, target)) ||
    reserved.some((dir) => dir && (contains(dir, target) || contains(target, dir)))
  )
    throw new RozError('workspaceOverlap');
  const entries: { source: string; relative: string }[] = [];
  for (const { source, prefix } of roots) {
    if (!(await stat(source)) && !row.directory) continue;
    rozContext.checkPath(source);
    const canonicalSource = await fs.realpath(source);
    if (contains(canonicalSource, target) || contains(target, canonicalSource))
      throw new RozError('workspaceOverlap');
    for (const name of await fs.readdir(source)) {
      if (name === META) {
        await metadata(source, row.identity, false);
        if (source === contextRoot) {
          for (const child of ['history', 'context-v1', 'consolidation.json', 'main-digests.json', 'artifacts']) {
            const internal = path.join(source, META, child);
            if (await stat(internal)) entries.push({ source: internal, relative: path.join(META, child) });
          }
        }
        continue;
      }
      const original = path.join(prefix, name);
      const filename = Object.hasOwn(renames, original) ? renames[original] : name;
      if (
        typeof filename !== 'string' ||
        !filename.trim() ||
        filename !== path.basename(filename) ||
        ['.', '..', META].includes(filename.toLowerCase()) ||
        (filename !== name && (managed.has(name.toLowerCase()) || managed.has(filename.toLowerCase())))
      )
        throw new RozError('workspacePath');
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
  if (await stat(path.join(target, META))) await metadata(target, row.identity, false);
  for (const entry of entries) {
    rozContext.checkPath(path.dirname(path.join(target, entry.relative)));
    await verifyTree(entry.source);
    await verifyTree(path.join(target, entry.relative));
  }
  // A pre-existing topic/history directory is unsafe even when the source has none.
  for (const name of [...managed, path.join(META, 'history'), path.join(META, 'artifacts')]) {
    if (!entries.some(entry => entry.relative === name)) await verifyTree(path.join(target, name));
  }
  return { target, entries };
}

async function verifyTree(file: string): Promise<void> {
  const info = await stat(file);
  if (!info) return;
  if (info.isDirectory()) {
    for (const name of await fs.readdir(file)) await verifyTree(path.join(file, name));
  } else if (!info.isFile() || info.nlink !== 1) throw new RozError('workspacePath');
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
  if (['memory', 'history', 'artifacts'].includes(path.basename(directory))) await fs.chmod(directory, 0o700);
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
  if (!info.isFile() || info.nlink !== 1) throw new RozError('workspacePath');
  if (existing) {
    if (existing.isFile() && existing.nlink === 1 && (await hash(source)) === (await hash(target))) {
      await fs.chmod(target, 0o600);
      return;
    }
    throw new Error(target);
  }
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  await fs.chmod(target, 0o600);
}

async function metadata(root: string, identity: string, initialize: boolean) {
  rozContext.checkPath(root);
  const directory = path.join(root, META);
  if (initialize && !(await stat(directory))) {
    const staged = await fs.mkdtemp(path.join(root, '.roz-init-'));
    try {
      await fs.writeFile(path.join(staged, 'identity'), identity, { mode: 0o600 });
      await fs.rename(staged, directory);
    } finally {
      await fs.rm(staged, { recursive: true, force: true });
    }
  }
  if (
    !(await fs.lstat(directory)).isDirectory() ||
    !(await stat(path.join(directory, 'identity')))?.isFile() ||
    (await fs.readFile(path.join(directory, 'identity'), 'utf8')) !== identity
  )
    throw new Error(directory);
  return directory;
}

async function syncWorkspaceFiles(row: Workspace, root: string, initialize: boolean) {
  const meta = await metadata(root, row.identity, initialize);
  rozContext.initialize(row, root);
  const records = runCommittedTransaction(() => rozDb.listOwnerArtifacts(row.owner));
  const artifacts = path.join(meta, 'artifacts');
  await ensureDirectory(artifacts);
  for (const artifact of records) {
    const file = rozArtifactPath(root, artifact.task, artifact.version);
    await ensureDirectory(path.dirname(file));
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
  const candidates = rozDb.listRelocationCandidates(row.owner, row.directory);
  const relocated: typeof candidates = [];
  for (const candidate of candidates) {
    try {
      if (await relocateRozThread(candidate.provider, candidate.thread ?? '', row.target))
        relocated.push(candidate);
    } catch (error) {
      // Files have been verified. A new session generation can recover the conversation from local history.
      console.warn('[Roz] Could not relocate native session', candidate.session, String(error));
    }
  }
  runCommittedTransaction(() => {
    projectsDb.createProjectPath(row.target);
    for (const rozSession of relocated) {
      rozDb.updateRozSessionCwd(rozSession.id, row.target);
      if (rozSession.session)
        sessionsDb.updateSessionProjectPath(rozSession.session, row.target);
    }
    rozDb.completeWorkspaceMove(row.owner, row.revision);
    const queued = rozDb.listQueuedRunsForRozSessionCwd(row.owner, row.directory);
    for (const run of queued) {
      const nextRozSessionId = rozService.ensureRozSession(row.owner, run.task, run, false, row.target, run.role,
        run.task ? null : rozDb.bindingThread(row.owner,run.rozSessionId));
      rozDb.updateRunRozSession(run.id, nextRozSessionId);
    }
  });
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed' }), row.owner);
}

async function process(row: Workspace) {
  if (!row.target) return;
  if (
    openingRozSession(row.owner) ||
    rozDb.hasRunInState({ owner: row.owner, state: 'active' })
  )
    return;
  const { target, entries } = await plan(row, row.target, JSON.parse(row.renames));
  await assertNoConflicts(entries, target);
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

/** The worker drains active runs before copying. Durable requests survive service restarts. Used by `roz`. */
export const rozWorkspace = {
  /** Writes one immutable artifact markdown file into the owner's configured workspace directory if present. */
  async writeArtifact(owner: number, taskId: string, version: number, body: string) {
    const row = status(owner);
    if (!row.directory || row.target) return;
    const meta = await metadata(row.directory, row.identity, false);
    await ensureDirectory(path.join(meta, 'artifacts'));
    const file = rozArtifactPath(row.directory, taskId, version);
    await ensureDirectory(path.dirname(file));
    await immutableText(file, body, false);
  },
  // Before a workspace is selected, historical text artifacts may exist only in SQLite.
  async preserveTaskArtifacts(owner: number, id: string) {
    const records = rozDb.listTaskArtifactVersions(id);
    if (!records.length) return;
    const row = status(owner);
    if (row.target) throw new RozError('workspaceBusy', 409);
    const sessionDirectory = rozDb.getFirstTaskRozSessionDirectory(owner, id);
    const root = row.directory || sessionDirectory;
    if (!root) return;
    if (!row.directory) await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const meta = await metadata(root, row.identity, !row.directory);
    await ensureDirectory(path.join(meta, 'artifacts'));
    for (const record of records) {
      const file = rozArtifactPath(root, id, record.version);
      await ensureDirectory(path.dirname(file));
      await immutableText(file, record.body, false);
    }
  },
  status(owner: number) {
    const { directory, target, error, saved, revision } = status(owner);
    const mainDirectory = rozDb.getLatestMainRozSessionDirectory(owner);
    return {
      directory,
      target,
      error,
      saved,
      revision,
      displayDirectory: directory || mainDirectory || '',
    };
  },
  resolveDirectory,
  async preview(owner: number, input: unknown) {
    const row = status(owner);
    const { target, entries } = await plan(row, input);
    const conflicts = await findConflicts(entries, target);
    if (await stat(path.join(target, META))) await metadata(target, row.identity, false);
    return {
      source: row.directory,
      sources: sources(row).map((item) => item.source),
      target,
      files: entries.map((e) => e.relative).filter(file => !file.startsWith(META + path.sep)),
      conflicts,
    };
  },
  async request(owner: number, input: unknown, expected: unknown, renames: Record<string, unknown> = {}) {
    const row = status(owner);
    const { target, entries } = await plan(row, input, renames);
    await assertNoConflicts(entries, target);
    checkOtherOwners(owner, target);
    const changed = rozDb.requestWorkspaceMove(
      owner,
      target,
      JSON.stringify(renames),
      typeof expected === 'string' ? expected : '',
    );
    if (!changed) throw new RozError('workspaceBusy', 409);
    wakeRozWorker();
    return this.status(owner);
  },
  tick() {
    const rows = rozDb.listPendingWorkspaceMoves();
    for (const row of rows) {
      if (processing.has(row.owner)) continue;
      processing.add(row.owner);
      const migration = process(row)
        .catch(async (error) => {
          console.error('[Roz] Workspace migration failed:', error);
          const safeError =
            error instanceof RozError
              ? error.messageFor(row.owner)
              : error instanceof AppError
                ? error.message
                : rozStrings(row.owner).failed;
          rozDb.failWorkspaceMove(row.owner, row.target, safeError);
          // Reconcile any artifacts skipped while `target` was active back into the surviving directory.
          if (row.directory) {
            await syncWorkspaceFiles({ ...row, target: '' }, row.directory, false).catch((syncError) => {
              console.warn('[Roz] Could not reconcile workspace files after failed move:', syncError);
            });
          }
          broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed' }), row.owner);
        })
        .finally(() => {
          processing.delete(row.owner);
          inFlightMigrations.delete(migration);
        });
      inFlightMigrations.add(migration);
    }
  },
  /** Waits for in-flight workspace migrations to settle during shutdown. */
  async drain(): Promise<void> {
    await Promise.allSettled(inFlightMigrations);
  },
};
