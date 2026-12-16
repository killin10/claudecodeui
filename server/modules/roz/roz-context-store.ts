import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getConnection, getDatabasePath, rozDb } from '@/modules/database/index.js';
import { AppError, type RozWorkspaceRow } from '@/shared/index.js';

import { RozError } from './roz-i18n.js';
import { ROZ_META_DIR as META } from './roz-paths.js';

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

function read(file: string, limit = 16384): string | null {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) reject('Unsafe context file or link.');
  if (info.size > limit) reject(`${path.basename(file)} exceeds ${limit} bytes.`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || opened.size > limit) conflict();
    if ((info.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function atomic(file: string, content: string, previous: string | null = null) {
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
      if (read(file) !== previous) conflict();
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

function initialize(row: RozWorkspaceRow, root = row.directory || defaultRoot(row)) {
  checkPath(root);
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
      const file = path.join(root, field + '.md');
      if (read(file, limitFor(field)) !== null) continue;
      const value = legacy?.[field];
      const content = typeof value === 'string' && value.trim() ? value : read(path.join(meta, field + '.md')) ?? '';
      validate(content, limitFor(field));
      atomic(file, content);
    }
    rozDb.markLegacyMainTools(row.owner);
    atomic(marker, '1');
  }
  return root;
}

function workspace(owner: number, write = false) {
  const row = rozDb.ensureWorkspace(owner, randomUUID());
  if (write && row.target) throw new RozError('workspaceBusy', 409);
  return initialize(row);
}

function topicFile(root: string, topic: unknown, create = false) {
  if (typeof topic !== 'string' || !topicPattern.test(topic)) reject('Invalid memory topic.');
  const dir = path.join(root, 'memory');
  if (create || stat(dir)) directory(root, 'memory');
  return path.join(dir, topic + '.md');
}

function topics(root: string) {
  const dir = path.join(root, 'memory');
  if (!stat(dir)) return [];
  directory(root, 'memory');
  return fs.readdirSync(dir).sort().flatMap(filename => {
    const topic = filename.slice(0, -3);
    if (!filename.endsWith('.md') || !topicPattern.test(topic)) return [];
    const content = read(path.join(dir, filename));
    const summary = content?.split(/\r?\n/).find(line => line.trim())?.trim().slice(0, 120) ?? '';
    return [{ topic, filename, summary }];
  });
}

function mainFiles(root: string) {
  const instructions = read(path.join(root, 'instructions.md'), 8192) ?? '';
  const profile = read(path.join(root, 'profile.md'), 8192) ?? '';
  const memory = read(path.join(root, 'memory.md')) ?? '';
  return { instructions, profile, memory, contextVersion: hash(JSON.stringify([instructions, profile, memory])) };
}

function snapshot(root: string, file: string, content: string | null, summary: string) {
  const dir = directory(path.join(root, META), 'history');
  const names = fs.readdirSync(dir).filter(name => /^\d{13}-[a-f0-9-]{36}\.json$/.test(name)).sort();
  const timestamp = Date.now();
  // Keep lexicographic order even for two updates within the same millisecond.
  const sequence = Math.max(timestamp, Number(names.at(-1)?.slice(0, 13) ?? 0) + 1);
  atomic(path.join(dir, `${sequence}-${randomUUID()}.json`), JSON.stringify({ timestamp, summary, file: path.relative(root, file), content }));
  for (const name of names.slice(0, Math.max(0, names.length - 19))) fs.unlinkSync(path.join(dir, name));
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

function change(root: string, file: string, before: string | null, after: string | null, summary: string) {
  if (before === after) return '';
  snapshot(root, file, before, summary);
  if (after === null) {
    if (read(file) !== before) conflict();
    fs.unlinkSync(file);
  } else atomic(file, after, before);
  return diff(before ?? '', after ?? '');
}

/** Single file authority for settings, authenticated main tools, run inputs and relocation. */
export const rozContext = {
  initialize, checkPath,
  settings(owner: number) {
    const workspacePath = workspace(owner);
    return { workspacePath, ...mainFiles(workspacePath), memoryTopics: topics(workspacePath) };
  },
  task(owner: number) {
    const root = workspace(owner);
    return { instructions: read(path.join(root, 'instructions.md'), 8192) ?? '', profile: read(path.join(root, 'profile.md'), 8192) ?? '', memory: '' };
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
      change(root, file, before, value, 'Settings: ' + field);
    }
  },
  read(owner: number, topic?: unknown) {
    const root = workspace(owner);
    if (topic === undefined) return { memoryTopics: topics(root) };
    const content = read(topicFile(root, topic));
    if (content === null) reject('Memory topic not found.', 'TOPIC_MISSING', 404);
    return { content, version: hash(content) };
  },
  update(owner: number, field: 'profile' | 'memory', args: Record<string, unknown>) {
    if (field !== 'memory' && field !== 'profile') reject('Read-only context.');
    const { mode, topic, summary, oldText, newText } = args;
    if (field === 'profile' && topic !== undefined) reject('Profile has no topics.');
    if (typeof summary !== 'string' || !summary.trim()) reject('A change summary is required.');
    validate(summary, 500);
    const root = workspace(owner, true);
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
    const result = change(root, file, before, after, summary);
    const long = field === 'memory' && topic === undefined && after && after.replace(/\n$/, '').split('\n').length > 200;
    return { diff: result, version: after === null ? null : hash(after), ...(long && { hint: 'Over 200 lines. Consider condensing or splitting into topics.' }) };
  },
};
