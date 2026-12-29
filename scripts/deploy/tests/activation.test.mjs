import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initialize, paths, resolveRelease, selectRelease } from '../layout.mjs';
import { activate } from '../activation.mjs';

async function fixture(t, { first = false, fail = false, changedSchema = false, backupFail = false } = {}) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-activation-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = paths(home);
  await initialize(p, { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' });
  const old = path.join(p.releases, 'old');
  const next = path.join(p.releases, 'next');
  for (const dir of [old, next]) {
    await fs.mkdir(path.join(dir, 'skills/cloudcli'), { recursive: true });
    await fs.writeFile(path.join(dir, 'skills/cloudcli/SKILL.md'), path.basename(dir));
    await fs.writeFile(path.join(dir, 'release.json'), JSON.stringify({ id: path.basename(dir), databaseSchema: 'schema-v1' }));
  }
  if (!first) await selectRelease(p, 'current', old);
  const source = path.join(p.root, 'current/skills/cloudcli');
  const link = path.join(home, 'my agent/cloudcli');
  await fs.mkdir(path.dirname(link));
  await fs.symlink(source, link);
  async function checkSkill(expected) {
    assert.equal(await fs.readlink(link), source);
    const content = fs.readFile(path.join(link, 'SKILL.md'), 'utf8');
    if (expected === null) await assert.rejects(content, { code: 'ENOENT' });
    else assert.equal(await content, expected);
  }
  await checkSkill(first ? null : 'old');
  let running = first ? null : old;
  let schema = 'schema-v1';
  const operations = [];
  const adapter = {
    async preflight(release) { assert.equal(release, next); operations.push('preflight'); },
    async stop() { operations.push('stop'); running = null; },
    async backup(release) {
      assert.equal(release, next);
      assert.equal(running, null, 'backup must run after stop');
      operations.push('backup');
      if (backupFail) throw new Error('backup failed');
      return '/backup/auth.db';
    },
    async schema(release) { assert.equal(release, next); return schema; },
    async start() {
      running = await resolveRelease(p);
      await checkSkill(path.basename(running));
      operations.push(`start:${path.basename(running)}`);
      if (running === next && changedSchema) schema = 'schema-v2';
    },
    async check(release) {
      assert.equal(running, release);
      if (release === next && fail) throw new Error('unhealthy');
    },
  };
  return { p, old, next, adapter, operations, checkSkill, running: () => running };
}

test('healthy first deployment installs the default Skill once and follows current', async t => {
  const f = await fixture(t, { first: true });
  const link = path.join(f.p.home, '.agents/skills/cloudcli');
  const warn = t.mock.method(console, 'warn', () => {});
  await activate(f.p, f.next, f.adapter);
  assert.equal(await fs.readlink(link), path.join(f.p.root, 'current/skills/cloudcli'));
  const original = await fs.lstat(link);
  await activate(f.p, f.next, f.adapter);
  assert.equal((await fs.lstat(link)).ino, original.ino);
  assert.equal(warn.mock.callCount(), 0);
  await selectRelease(f.p, 'current', f.old);
  assert.equal(await fs.readFile(path.join(link, 'SKILL.md'), 'utf8'), 'old');
});

for (const [kind, name] of [
  ['file', '.agents/skills/cloudcli'], ['directory', '.agents/skills/cloudcli'],
  ['external', '.agents/skills/cloudcli'], ['dangling', '.agents/skills/cloudcli'],
  ['external', '.agents'], ['external', '.agents/skills'],
  ['file', '.agents'], ['file', '.agents/skills'],
]) {
  test(`deployment warns and preserves ${kind} at ${name}`, async t => {
    const f = await fixture(t, { first: true });
    const conflict = path.join(f.p.home, name);
    const external = path.join(f.p.home, 'external');
    await fs.mkdir(path.dirname(conflict), { recursive: true });
    if (kind === 'file') await fs.writeFile(conflict, 'mine');
    else if (kind === 'directory') await fs.mkdir(conflict);
    else {
      if (kind === 'external') await fs.mkdir(external);
      await fs.symlink(external, conflict);
    }
    const warn = t.mock.method(console, 'warn', () => {});
    await activate(f.p, f.next, f.adapter);
    assert.equal(f.running(), f.next);
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) => message.includes(conflict) && /skill/i.test(message)));
    if (kind === 'file') assert.equal(await fs.readFile(conflict, 'utf8'), 'mine');
    else if (kind === 'directory') assert.deepEqual(await fs.readdir(conflict), []);
    else {
      assert.equal(await fs.readlink(conflict), external);
      if (kind === 'external') assert.deepEqual(await fs.readdir(external), []);
      else await assert.rejects(fs.lstat(external), { code: 'ENOENT' });
    }
  });
}

test('activation backs up stopped database and promotes current/previous only on success', async (t) => {
  const f = await fixture(t);
  await activate(f.p, f.next, f.adapter);
  assert.equal(await resolveRelease(f.p), f.next);
  assert.equal(await resolveRelease(f.p, 'previous'), f.old);
  assert.deepEqual(f.operations, ['preflight', 'stop', 'backup', 'start:next']);
  assert.equal(f.running(), f.next);
  await f.checkSkill('next');
});

test('failed new release restores old code without restoring or deleting database data', async (t) => {
  const f = await fixture(t, { fail: true });
  await assert.rejects(activate(f.p, f.next, f.adapter), /unhealthy.*restored/s);
  assert.equal(await resolveRelease(f.p), f.old);
  assert.equal(f.running(), f.old);
  assert.equal(await resolveRelease(f.p, 'previous'), null);
  await f.checkSkill('old');
});

test('schema change blocks automatic recovery and leaves service stopped with backup details', async (t) => {
  const f = await fixture(t, { fail: true, changedSchema: true });
  await assert.rejects(activate(f.p, f.next, f.adapter), /schema changed.*backup/s);
  assert.equal(f.running(), null);
  assert.equal(await resolveRelease(f.p), f.next);
  await f.checkSkill('next');
});

test('failed first install stops the service and removes the active link, keeping release files', async (t) => {
  const f = await fixture(t, { first: true, fail: true });
  await assert.rejects(activate(f.p, f.next, f.adapter), /unhealthy/);
  assert.equal(f.running(), null);
  assert.equal(await resolveRelease(f.p), null);
  assert.equal((await fs.stat(f.next)).isDirectory(), true);
  await f.checkSkill(null);
  await assert.rejects(fs.lstat(path.join(f.p.home, '.agents')), { code: 'ENOENT' });
});

test('backup failure restarts old service before changing current', async (t) => {
  const f = await fixture(t, { backupFail: true });
  await assert.rejects(activate(f.p, f.next, f.adapter), /backup failed/);
  assert.equal(f.running(), f.old);
  assert.equal(await resolveRelease(f.p), f.old);
});

test('explicit rollback refuses target whose recorded database schema is incompatible', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.next, 'release.json'), JSON.stringify({ databaseSchema: 'older-schema' }));
  await assert.rejects(activate(f.p, f.next, f.adapter, { rollback: true }), /incompatible/);
  assert.equal(f.running(), f.old);
  assert.equal(await resolveRelease(f.p), f.old);
});
