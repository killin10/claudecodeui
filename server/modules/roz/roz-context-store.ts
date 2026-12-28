import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getConnection, getDatabasePath, rozDb, rozWorktreeRoot } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError, canonicalFuturePath, redactSessionText, type RozWorkspaceRow } from '@/shared/index.js';

import { memoryRule, summarizeMemoryTopic, type RozContextSnapshot, type RozSessionRole } from '../../../shared/roz.js';

import { RozError } from './roz-i18n.js';
import type { RozRunInput } from './roz.service.js';
import { ROZ_META_DIR as META } from './roz-paths.js';

const INPUT_LIMIT = 1_000_000;
const fields = ['instructions', 'profile', 'memory'] as const;
const topicPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const temporary = new WeakMap<object, string>();

function reject(message: string, code = 'INVALID_CONTEXT', statusCode = 400): never {
  throw new AppError(message, { statusCode, code });
}

function conflict(): never {
  return reject('Context changed on disk. Reload before saving.', 'CONTEXT_CONFLICT', 409);
}

function defaultRoot(row: RozWorkspaceRow) {
  const db = getConnection();
  let parent = path.dirname(path.resolve(getDatabasePath()));
  if (db.memory) {
    let temp = temporary.get(db);
    if (!temp) {
      const created = fs.mkdtempSync(path.join(os.tmpdir(), 'roz-context-'));
      temp = created;
      temporary.set(db, created);
      process.once('exit', () => fs.rmSync(created, { recursive: true, force: true }));
    }
    parent = temp;
  }
  const suffix = row.owner === 1 && path.basename(getDatabasePath()) === 'auth.db' ? '' : '-' + hash(row.identity).slice(0, 24);
  return path.join(fs.realpathSync(parent), 'roz-data' + suffix);
}

// Check ancestors too, including a workspace which has been swapped out since setup.
function checkPath(directory: string) {
  if (!path.isAbsolute(directory) || directory.split(path.sep).includes('..')) reject('Invalid workspace path.');
  const root = path.parse(directory).root;
  let current = root;
  for (const part of directory.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(current)) continue;
    const entry = stat(current);
    if (entry && !entry.isDirectory()) reject('Unsafe workspace directory or symbolic link.');
  }
}

function directory(parent: string, child: string) {
  const dir = path.join(parent, child);
  if (!stat(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const info = stat(dir);
  if (!info?.isDirectory()) reject('Unsafe context directory or symbolic link.');
  if ((info.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

function read(file: string, limit = 16384, repairMode = true): string | null {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) reject('Unsafe context file or link.');
  if (info.size > limit) reject(`${path.basename(file)} exceeds ${limit} bytes.`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || opened.size > limit) conflict();
    if (repairMode && (info.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function atomic(file: string, content: string, previous: string | null = null, limit = 16384) {
  const temp = path.join(path.dirname(file), '.write-' + randomUUID());
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    if (previous === null) {
      // Publish exclusively, including during migration and concurrent topic creation.
      try { fs.linkSync(temp, file); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') conflict();
        throw err;
      }
    } else {
      if (read(file, limit) !== previous) conflict();
      fs.renameSync(temp, file);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function checkCredentials(content: string) {
  if (/\b(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{6,}|\bAKIA[A-Z0-9]{16}|BEGIN [A-Z0-9 ]*PRIVATE KEY|\bBearer\s+[\w.-]{8,}|(?:^|[^a-z0-9])(?:api[-_ ]?key|token|password|passwd|secret)["']?\s*[:=]\s*["']?[^\s"']/i.test(content)) {
    reject('Possible plaintext credential. Remove keys, tokens and passwords before saving.', 'CONTEXT_CREDENTIAL');
  }
}

function validate(value: unknown, limit: number): asserts value is string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit) reject(`Expected Markdown up to ${limit} bytes.`);
  checkCredentials(value);
}

const limitFor = (field: string) => field === 'memory' ? 16384 : 8192;

function initialize(row: RozWorkspaceRow, root = row.directory || defaultRoot(row), scope: 'all' | 'consolidation' = 'all') {
  checkPath(root);
  const canonical = canonicalFuturePath(root);
  const managed = rozWorktreeRoot();
  if (canonical === managed || canonical.startsWith(managed + path.sep) || managed.startsWith(canonical + path.sep)) {
    reject('Roz 工作区不能与 Worktree 托管目录重叠。');
  }
  if (!stat(root) && !row.directory) fs.mkdirSync(root, { mode: 0o700 });
  if (!row.directory && root === defaultRoot(row) && (fs.statSync(root).mode & 0o777) !== 0o700) {
    fs.chmodSync(root, 0o700);
  }
  const meta = directory(root, META);
  const identity = path.join(meta, 'identity');
  if (!stat(identity) && !row.directory) atomic(identity, row.identity);
  if (read(identity) !== row.identity) reject('Workspace identity mismatch.');
  const marker = path.join(meta, 'context-v1');
  if (read(marker) === null) {
    const legacy = JSON.parse(rozDb.getSettingsJson(row.owner) || '{}');
    for (const field of fields) {
      if (scope === 'consolidation' && field === 'instructions') continue;
      const file = path.join(root, field + '.md');
      if (read(file, limitFor(field)) !== null) continue;
      const value = legacy?.[field];
      const content = typeof value === 'string' && value.trim() ? value : read(path.join(meta, field + '.md')) ?? '';
      validate(content, limitFor(field));
      atomic(file, content);
    }
    // A first-use consolidation must leave instruction migration to the first full initialization.
    if (scope === 'consolidation') return root;
    rozDb.markLegacyMainTools(row.owner);
    atomic(marker, '1');
  }
  return root;
}

function workspace(owner: number, write = false, scope: 'all' | 'consolidation' = 'all') {
  const row = rozDb.ensureWorkspace(owner, randomUUID());
  if (write && row.target) throw new RozError('workspaceBusy', 409);
  return initialize(row, undefined, scope);
}

function topicFile(root: string, topic: unknown, create = false) {
  if (typeof topic !== 'string' || !topicPattern.test(topic)) reject('Invalid memory topic.');
  const dir = path.join(root, 'memory');
  if (create || stat(dir)) directory(root, 'memory');
  return path.join(dir, topic + '.md');
}

function readMemory(file: string) {
  const content = read(file);
  if (content) checkCredentials(content);
  return content;
}

function topicFiles(root: string) {
  const dir = path.join(root, 'memory');
  if (!stat(dir)) return [];
  directory(root, 'memory');
  const names = fs.readdirSync(dir).filter(name => name.endsWith('.md'))
    .map(name => name.slice(0,-3)).filter(topic => topicPattern.test(topic)).sort();
  return names.flatMap(topic => {
    const file = 'memory/' + topic + '.md';
    const content = readMemory(path.join(root, file));
    return content === null ? [] : [{ topic, file, content }];
  });
}

type Topic = { topic: string; filename: string; summary: string };
type Match = { entry: Topic; specificity: number; required: boolean };

function specificity(cwd: string, paths: string[]) {
  let best = 0;
  for (const raw of paths) {
    const expanded = raw.startsWith('~/') ? os.homedir() + raw.slice(1) : raw;
    const rule = expanded.replace(/\/+$/, '');
    if (rule && (cwd === rule || cwd.startsWith(rule + '/'))) best = Math.max(best, rule.length);
  }
  return best;
}

function topics(root: string, settings = false, cwd = '', matches?: Match[]) {
  return topicFiles(root).map(({ topic, content }) => {
    const entry = { topic, filename: topic + '.md', summary: summarizeMemoryTopic(content) };
    if (!settings && !cwd) return entry;
    const { paths, policy } = memoryRule(content);
    if (settings) return policy ? { ...entry, policy } : entry;
    if (matches && (policy === 'summary' || policy === 'required')) {
      const score = specificity(cwd, paths);
      if (score) matches.push({ entry, specificity: score, required: policy === 'required' });
    }
    return entry;
  });
}

function prioritize(index: Topic[], matches: Match[], reviewer: boolean) {
  // Stable ties retain the file index's topic order. All matching paths are prefixes of the same cwd.
  matches.sort((a, b) => b.specificity - a.specificity);
  const firstRequired = reviewer ? undefined : matches.find(match => match.required);
  const selected = matches.slice(0, 3).map(match => ({
    ...match.entry, priority: match === firstRequired ? 'required' : 'summary',
  }));
  // Three fixed ASCII markers add at most 66 bytes. Limit the full highlighted region separately.
  while (selected.length && Buffer.byteLength(JSON.stringify(selected)) > 2048) selected.pop();
  return [...selected, ...index.filter(item => !selected.some(hit => hit.topic === item.topic))];
}

function taskContext(owner: number, cwd = '', matches?: Match[]) {
  const root = workspace(owner);
  const memoryTopics = topics(root, false, cwd, matches);
  return {
    instructions: read(path.join(root, 'instructions.md'), 8192) ?? '',
    profile: read(path.join(root, 'profile.md'), 8192) ?? '',
    memory: '',
    // Overwrite stale indexes on recovery; JSON omits an empty index.
    memoryTopics: memoryTopics.length ? memoryTopics : undefined,
  };
}

function mainFiles(root: string) {
  const instructions = read(path.join(root, 'instructions.md'), 8192) ?? '';
  const profile = read(path.join(root, 'profile.md'), 8192) ?? '';
  const memory = read(path.join(root, 'memory.md')) ?? '';
  return { instructions, profile, memory, contextVersion: hash(JSON.stringify([instructions, profile, memory])) };
}

const snapshotName = /^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/;
function snapshot(root: string, file: string, content: string | null, summary: string) {
  const dir = directory(path.join(root, META), 'history');
  const names = fs.readdirSync(dir).filter(name => snapshotName.test(name)).sort();
  const timestamp = Date.now();
  // Keep lexicographic order even for two updates within the same millisecond.
  const sequence = Math.max(timestamp, Number(names.at(-1)?.slice(0, 13) ?? 0) + 1);
  const id = `${sequence}-${randomUUID()}.json`;
  atomic(path.join(dir, id), JSON.stringify({ timestamp, summary, file: path.relative(root, file), content }));
  for (const name of names.slice(0, Math.max(0, names.length - 19))) fs.unlinkSync(path.join(dir, name));
  return id;
}

function loadSnapshot(dir: string, id: string): RozContextSnapshot & { content: string | null } {
  if (!snapshotName.test(id)) reject('Invalid snapshot id.');
  const raw = read(path.join(dir, id), 128 * 1024);
  if (!raw) reject('Missing snapshot.');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { reject('Invalid snapshot.'); }
  const { file, timestamp, summary, content } = parsed ?? {};
  const topic = typeof file === 'string' && /^memory\/[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(file);
  if ((!topic && file !== 'memory.md' && file !== 'profile.md') || !Number.isSafeInteger(timestamp) ||
    typeof summary !== 'string' || (content === null && !topic)) reject('Invalid snapshot target.');
  validate(summary, 500);
  if (content !== null) validate(content, file === 'profile.md' ? 8192 : 16384);
  return { id, file, timestamp, summary: redactSessionText(summary), content };
}

function diff(before: string, after: string) {
  if (before === after) return '';
  const a = before.split('\n'), b = after.split('\n');
  let start = 0, end = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const excerpt = (lines: string[], sign: string) => {
    const part = lines.slice(start, lines.length - end).map(line => sign + line).join('\n');
    return part.length > 500 ? part.slice(0, 500) + '…' : part;
  };
  return [`@@ ${start + 1} @@`, excerpt(a, '-'), excerpt(b, '+')].filter(Boolean).join('\n');
}

function writeChange(file: string, before: string | null, after: string | null) {
  if (after !== null) atomic(file, after, before);
  else {
    if (read(file) !== before) conflict();
    fs.unlinkSync(file);
  }
}

type Change = { file: string; before: string | null; after: string | null; summary: string };

// Validate the entire batch before calling this. Snapshot all targets before the first rename.
// On a late failure roll back already published files only if no other writer changed them.
type Published = { id: string; file: string; diff: string; version: string | null };
function commitChanges(root: string, changes: Change[], publish?: (results: Published[]) => void) {
  const edits = changes.filter(c => c.before !== c.after);
  const ids = edits.map(c => snapshot(root, c.file,
    c.before === null && path.dirname(c.file) === root ? '' : c.before, c.summary));
  const results = edits.map(({file,before,after}, i) => ({
    id: ids[i], file: path.relative(root,file), diff: diff(before ?? '', after ?? ''),
    version: after === null ? null : hash(after),
  }));
  const published: Change[] = [];
  try {
    for (const edit of edits) {
      writeChange(edit.file, edit.before, edit.after);
      published.push(edit);
    }
    publish?.(results);
  } catch (error) {
    const failures: unknown[] = [];
    for (const edit of published.reverse()) {
      try { writeChange(edit.file, edit.after, edit.before); }
      catch (rollbackError) { failures.push(rollbackError); } // Still restore the other targets.
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Incomplete context rollback.');
    throw error;
  }
  return results;
}

function prepare(root: string, field: 'profile' | 'memory', args: Record<string, unknown>): Change {
  if (field !== 'memory' && field !== 'profile') reject('Read-only context.');
  const { mode, topic, summary, oldText, newText } = args;
  if (field === 'profile' && topic !== undefined) reject('Profile has no topics.');
  if (typeof summary !== 'string' || !summary.trim()) reject('A change summary is required.');
  validate(summary, 500);
  const file = topic === undefined ? path.join(root, field + '.md') : topicFile(root, topic, mode === 'replace');
  const before = read(file, limitFor(field));
  if (args.version !== undefined && args.version !== (before === null ? null : hash(before))) conflict();
  let after: string | null;
  if (mode === 'delete' && topic !== undefined && before !== null) after = null;
  else if (mode === 'replace') {
    validate(args.content, limitFor(field));
    after = args.content;
  } else if (mode === 'patch' && before !== null && typeof oldText === 'string' && oldText && typeof newText === 'string') {
    if (!before.includes(oldText) || before.indexOf(oldText) !== before.lastIndexOf(oldText)) reject('oldText must match exactly once.');
    after = before.replace(oldText, () => newText);
    validate(after, limitFor(field));
  } else return reject('Expected replace + content, patch + oldText/newText or delete of an existing topic.');
  if (topic !== undefined && after !== null && memoryRule(after).policy === 'invalid') {
    reject('Invalid memory workspace rule. Check roz_path and roz_mode.');
  }
  return { file, before, after: before === null && topic === undefined && after === '' ? null : after, summary };
}

function restoreChanges(root: string, ids: string[], versions?: Record<string, string | null>) {
  const dir = directory(path.join(root, META), 'history');
  const changes = ids.map(id => {
    const { file, content } = loadSnapshot(dir, id);
    const target = file.startsWith('memory/') ? topicFile(root,file.slice(7,-3)) : path.join(root,file);
    const before = read(target, file === 'profile.md' ? 8192 : 16384);
    if (versions && (!Object.hasOwn(versions, file) || versions[file] !== (before === null ? null : hash(before)))) conflict();
    return { file: target, before, after: content, summary: 'Restore: ' + file };
  });
  if (new Set(changes.map(c => c.file)).size !== changes.length) reject('Duplicate restore target.');
  return changes;
}

function contextChanged(owner: number) {
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed', executionChanged: false }), owner);
}

/** File authority for settings, scoped Roz tools, run inputs and relocation. */
export const rozContext = {
  initialize, checkPath,
  settings(owner: number, includePolicy = false) {
    const workspacePath = workspace(owner);
    return { workspacePath, ...mainFiles(workspacePath), memoryTopics: topics(workspacePath, includePolicy) };
  },
  inputLimit: INPUT_LIMIT,
  task(owner: number) {
    return taskContext(owner);
  },
  // Called at dispatch and again by turn-scoped providers. Never trust a previous index or its flags.
  refreshTask(owner: number, input: RozRunInput, cwd = '', role: RozSessionRole = 'executor') {
    const matches: Match[] = [];
    const fresh = taskContext(owner, cwd, matches);
    Object.assign(input, fresh);
    if ('workingMemory' in input) delete input.workingMemory;
    if (fresh.memoryTopics && matches.length) {
      input.memoryTopics = prioritize(fresh.memoryTopics, matches, role === 'reviewer');
      const marked = JSON.stringify(input);
      if (marked.length <= INPUT_LIMIT) return marked;
      input.memoryTopics = fresh.memoryTopics;
    }
    const raw = JSON.stringify(input);
    if (raw.length > INPUT_LIMIT) throw new RozError('inputLimit');
    return raw;
  },
  save(owner: number, input: Record<string, unknown>) {
    const root = workspace(owner, true);
    const current = mainFiles(root);
    if (input.contextVersion !== undefined && input.contextVersion !== current.contextVersion) conflict();
    const changes = fields.flatMap(field => {
      const value = input[field];
      if (value === undefined || value === current[field]) return [];
      validate(value, limitFor(field));
      return [{ field, value }];
    });
    for (const { field, value } of changes) {
      const file = path.join(root, field + '.md');
      const before = read(file);
      if ((before ?? '') !== current[field]) conflict();
      commitChanges(root, [{ file, before, after: value, summary: 'Settings: ' + field }]);
    }
  },
  read(owner: number, topic?: unknown, main: unknown = false) {
    if (typeof main !== 'boolean') reject('main must be a boolean.');
    if (main && topic !== undefined) reject('topic and main: true are mutually exclusive.');
    const root = workspace(owner);
    if (!main && topic === undefined) return { memoryTopics: topics(root) };
    const content = readMemory(main ? path.join(root, 'memory.md') : topicFile(root, topic));
    if (main && !content) return { content: '', version: null };
    if (content === null) reject('Memory topic not found.', 'TOPIC_MISSING', 404);
    return { content, version: hash(content) };
  },
  topicPattern,
  validateDraft(content: string, limit: number) {
    validate(content, limit);
  },
  consolidationInput(owner: number, include?: (memory: string) => boolean) {
    const root = workspace(owner, false, 'consolidation');
    const memory = read(path.join(root, 'memory.md'));
    // A short index needs no stock review, even if unrelated files are unavailable.
    if (include && !include(memory ?? '')) return null;
    const checked = (content: string | null) => {
      if (content) checkCredentials(content);
      return { content: content ?? '', version: content === null ? null : hash(content) };
    };
    // Expose only redacted rules; the original version still detects changes hidden by redaction.
    const instructions = checked(read(path.join(root, 'instructions.md'), limitFor('instructions')));
    return {
      instructions: { ...instructions, content: redactSessionText(instructions.content) },
      profile: checked(read(path.join(root, 'profile.md'), limitFor('profile'))),
      memory: checked(memory),
      topics: topicFiles(root).map(item => ({ ...item, version: hash(item.content) })),
    };
  },
  applyConsolidation(owner: number, summary: string, edits: {
    field: 'profile' | 'memory'; topic?: string; content: string | null; version: string | null;
  }[], publish: (results: Published[]) => void) {
    const root = workspace(owner, true, 'consolidation');
    const changes = edits.map(edit => prepare(root, edit.field, {
      ...edit, summary, mode: edit.content === null ? 'delete' : 'replace',
    }));
    if (commitChanges(root, changes, publish).length) contextChanged(owner);
  },
  mainDigests(owner: number, next?: string, previous?: string | null) {
    const limit = 1024 * 1024;
    if (next === undefined) {
      // Pure projection: no lazy profile creation, context migration or chmod.
      const row = rozDb.getWorkspace(owner);
      const db = getConnection();
      if (!row || (!row.directory && db.memory && !temporary.has(db))) return null;
      const meta = path.join(row.directory || defaultRoot(row), META);
      checkPath(meta);
      if (!stat(meta)) return null;
      if (read(path.join(meta, 'identity'), 16384, false) !== row.identity) reject('Workspace identity mismatch.');
      return read(path.join(meta, 'main-digests.json'), limit, false);
    }
    const file = path.join(workspace(owner, true, 'consolidation'), META, 'main-digests.json');
    if (Buffer.byteLength(next) > limit) reject('Main digests too large.');
    atomic(file, next, previous, limit);
    return next;
  },
  consolidation(owner: number, next?: string, previous?: string | null) {
    const file = path.join(workspace(owner, next !== undefined, 'consolidation'), META, 'consolidation.json');
    if (next === undefined) return read(file, 65536);
    if (Buffer.byteLength(next) > 65536) reject('Consolidation state too large.');
    atomic(file, next, previous, 65536);
    return next;
  },
  history(owner: number): RozContextSnapshot[] {
    const dir = directory(path.join(workspace(owner), META), 'history');
    return fs.readdirSync(dir).filter(name => snapshotName.test(name)).sort().reverse().flatMap(id => {
      try {
        const { file, timestamp, summary } = loadSnapshot(dir, id);
        return [{ id, file, timestamp, summary }];
      } catch { return []; } // Corrupt, linked or read-only targets are not restorable.
    }).slice(0,20);
  },
  canUndo(owner: number, ids: string[], versions: Record<string, string | null>) {
    if (!ids.length) return false;
    try {
      restoreChanges(workspace(owner, false, 'consolidation'), ids, versions);
      return true;
    } catch { return false; }
  },
  restore(owner: number, snapshotId: string | string[], undo?: {
    versions: Record<string, string | null>; publish: () => void;
  }) {
    const root = workspace(owner, true, undo ? 'consolidation' : 'all');
    const ids = Array.isArray(snapshotId) ? snapshotId : [snapshotId];
    const changes = restoreChanges(root, ids, undo?.versions);
    if (changes.some(c => path.dirname(c.file) !== root)) directory(root, 'memory');
    const results = commitChanges(root, changes, undo?.publish);
    if (results.length) contextChanged(owner);
    return { restored: results.map(r => r.file) };
  },
  update(owner: number, field: 'profile' | 'memory', args: Record<string, unknown>) {
    const root = workspace(owner, true);
    const changes = [prepare(root, field, args)];
    const results = commitChanges(root, changes);
    if (results.length) contextChanged(owner);
    const after = changes[0].after;
    const long = field === 'memory' && args.topic === undefined && after && after.replace(/\n$/, '').split('\n').length > 200;
    return { diff: results.map(r => r.diff).join('\n'),
      version: after === null ? null : hash(after), snapshotIds: results.map(r => r.id),
      ...(long && { hint: 'Over 200 lines. Consider condensing or splitting into topics.' }) };
  },
};
