import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initialize, paths } from '../layout.mjs';
import { createManagedAdapter } from '../managed-service.mjs';

const release = fileURLToPath(new URL('../../..', import.meta.url));

async function fixture(t, { year = 2001, count = 12 } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-backups-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = paths(home);
  await initialize(p, { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' });
  const database = path.join(home, '.cloudcli/auth.db');
  await fs.mkdir(path.dirname(database));
  const db = new Database(database);
  db.exec('CREATE TABLE example(id INTEGER PRIMARY KEY)');
  db.close();
  const names = Array.from({ length: count }, (_, i) => `${year}-01-01T00-00-00-${100 + i}Z-auth.db`);
  for (const name of names.toReversed()) await fs.writeFile(path.join(p.backups, name), name);
  return { p, database, names, adapter: await createManagedAdapter(p, {}) };
}

test('successful backup keeps the latest ten by timestamp and ignores unmanaged entries', async t => {
  const { p, names, adapter } = await fixture(t);
  const manual = ['notes.txt', 'manual-auth.db', '2000-02-31T00-00-00-000Z-auth.db'];
  for (const name of manual) await fs.writeFile(path.join(p.backups, name), 'manual');
  const dir = '2000-01-01T00-00-00-000Z-auth.db';
  const link = '2000-01-02T00-00-00-000Z-auth.db';
  await fs.mkdir(path.join(p.backups, dir));
  await fs.writeFile(path.join(p.backups, dir, names[0]), 'nested');
  await fs.symlink('notes.txt', path.join(p.backups, link));

  const saved = await adapter.backup(release);
  assert.equal((await fs.stat(saved)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(p.backups)).sort(),
    [...names.slice(-9), path.basename(saved), ...manual, dir, link].sort());
  assert.equal(await fs.readFile(path.join(p.backups, dir, names[0]), 'utf8'), 'nested');
  assert.equal(await fs.readlink(path.join(p.backups, link)), 'notes.txt');
});

test('below the limit the new backup is added without removing anything', async t => {
  const { p, names, adapter } = await fixture(t, { count: 7 });
  const saved = await adapter.backup(release);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), [...names, path.basename(saved)]);
});

test('a clock rollback never evicts the backup just created', async t => {
  const { p, names, adapter } = await fixture(t, { year: 2099 });
  const saved = await adapter.backup(release);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), [path.basename(saved), ...names.slice(-9)]);
});

test('missing and invalid databases leave all previous backups intact', async t => {
  const { p, database, names, adapter } = await fixture(t);
  await fs.unlink(database);
  assert.equal(await adapter.backup(release), null);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), names);
  await fs.writeFile(database, 'not a database');
  await assert.rejects(adapter.backup(release), /not a database/i);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), names);
});

test('backup refuses a backups directory replaced by a symlink after initialization', async t => {
  const { p, names, adapter } = await fixture(t);
  const outside = path.join(p.home, 'outside');
  await fs.rename(p.backups, outside);
  await fs.symlink(outside, p.backups);
  await assert.rejects(adapter.backup(release), /Refusing symbolic link/);
  assert.deepEqual((await fs.readdir(outside)).sort(), names);
});

test('pruning errors warn without failing a successful backup', async t => {
  const { p, names, adapter } = await fixture(t);
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(fs, 'unlink', async () => { throw new Error('cannot remove old backup'); });
  const saved = await adapter.backup(release);
  assert.match(warn.mock.calls[0].arguments[0], /cannot remove old backup/);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), [...names, path.basename(saved)]);
});

test('a configured live database inside backups is not a retention candidate', async t => {
  const { p, database, names } = await fixture(t);
  const live = path.join(p.backups, '2000-01-01T00-00-00-000Z-auth.db');
  await fs.rename(database, live);
  await fs.appendFile(p.env, `DATABASE_PATH=${live}\n`);
  const adapter = await createManagedAdapter(p, {});
  const saved = await adapter.backup(release);
  assert.deepEqual((await fs.readdir(p.backups)).sort(), [path.basename(live), ...names.slice(-9), path.basename(saved)]);
});
