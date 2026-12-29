import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pruneReleases } from '../release.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  initialize,
  inspectCliLink,
  paths,
  readConfig,
  resolveRelease,
  runtimeManifest,
  selectRelease,
  withLock,
  writeFileAtomic,
} from '../layout.mjs';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli home & '));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return paths(home, 'darwin');
}
const runtime = { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' };

test('initialization generates absolute paths, private config and preserves edited settings', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  const config = await readConfig(p);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 3001);
  assert.equal(config.database, path.join(p.home, '.cloudcli/auth.db'));
  assert.equal((await fs.stat(p.env)).mode & 0o777, 0o600);
  await fs.writeFile(p.env, 'HOST=127.0.0.1\nSERVER_PORT=4321\n');
  await initialize(p, runtime);
  assert.equal((await readConfig(p)).port, 4321);
});

test('foreign installation is rejected without changing it', async (t) => {
  const p = await fixture(t);
  await fs.mkdir(p.root, { recursive: true });
  await fs.writeFile(path.join(p.root, 'precious'), 'untouched');
  await assert.rejects(initialize(p, runtime), /not managed/);
  assert.equal(await fs.readFile(path.join(p.root, 'precious'), 'utf8'), 'untouched');
});

test('configuration rejects shell-style database paths and invalid ports', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  for (const content of ['DATABASE_PATH=~/.cloudcli/db\n', 'DATABASE_PATH=$HOME/db\n', 'SERVER_PORT=0\n', 'SERVER_PORT=3001junk\n']) {
    await fs.writeFile(p.env, content);
    await assert.rejects(readConfig(p));
  }
});

test('release selection is atomic and refuses links outside owned releases', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  const release = path.join(p.releases, 'v1');
  await fs.mkdir(release);
  await selectRelease(p, 'current', release);
  assert.equal(await resolveRelease(p, 'current'), await fs.realpath(release));
  await fs.unlink(path.join(p.root, 'current'));
  await fs.symlink(p.home, path.join(p.root, 'current'));
  await assert.rejects(resolveRelease(p, 'current'), /outside/);
  await assert.rejects(selectRelease(p, 'current', p.home), /outside/);
});

test('rollback, pruning and uninstall leave optional Skill links entirely user-managed', async t => {
  const p = await fixture(t);
  await initialize(p, runtime);
  // Run the actual management entrypoint against a private copy with no OS service backend.
  for (const name of ['cli.mjs', 'layout.mjs', 'managed-service.mjs', 'activation.mjs']) {
    await fs.copyFile(fileURLToPath(new URL('../' + name, import.meta.url)), path.join(p.bin, name));
  }
  await fs.writeFile(path.join(p.bin, 'service-manager.mjs'), `
    export function assertOutsideService() {}
    export function disableService() {}
    export function removeService() {}
    export function enableService() {}
    export function jobStatus() {}
    export function createServiceAdapter() {
      return { stop() {}, start() {}, check() {}, preflight() {}, backup() {}, schema() { return 'same'; } };
    }
  `);
  function manage(args, code = 0) {
    const result = spawnSync(process.execPath, [path.join(p.bin, 'cli.mjs'), p.home, ...args], {
      encoding: 'utf8', env: { HOME: p.home, DATABASE_PATH: ':memory:', npm_config_prefix: path.join(p.home, 'npm') },
    });
    assert.equal(result.status, code, result.stderr);
    return result.stdout + result.stderr;
  }
  async function release(id) {
    const dir = path.join(p.releases, id);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'release.json'), JSON.stringify({ id, databaseSchema: 'same', activatedAt: id }));
    if (id !== 'legacy') {
      await fs.mkdir(path.join(dir, 'skills/cloudcli'), { recursive: true });
      await fs.writeFile(path.join(dir, 'skills/cloudcli/SKILL.md'), id);
    }
    return dir;
  }
  const a = await release('A');
  await release('B');
  await release('legacy');
  await selectRelease(p, 'current', a);
  assert.doesNotMatch(manage(['rollback', 'B']), /skill/i);
  await assert.rejects(fs.lstat(path.join(p.home, '.agents')), { code: 'ENOENT' });
  const links = ['.agents/skills/cloudcli', 'custom/cloudcli'].map(name => path.join(p.home, name));
  const source = path.join(p.root, 'current/skills/cloudcli');
  for (const link of links) {
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(source, link);
  }
  const foreign = path.join(p.home, '.agents/skills/foreign');
  await fs.writeFile(foreign, 'user data');
  async function check(expected) {
    for (const link of links) {
      assert.equal(await fs.readlink(link), source);
      const content = fs.readFile(path.join(link, 'SKILL.md'), 'utf8');
      if (expected) assert.equal(await content, expected);
      else await assert.rejects(content, { code: 'ENOENT' });
    }
    assert.equal(await fs.readFile(foreign, 'utf8'), 'user data');
  }
  await check('B');
  manage(['rollback']);
  await check('A');
  assert.match(manage(['rollback', 'legacy']), /skill/i);
  await check(null);
  manage(['rollback', 'B']);
  await pruneReleases(p, 0);
  await assert.rejects(fs.lstat(a), { code: 'ENOENT' });
  await check('B');
  assert.match(manage(['uninstall'], 1), /skill/i);
  await check('B');
  assert.match(manage(['uninstall', '--yes']), /skill/i);
  await check(null);
  await initialize(p, runtime);
  await selectRelease(p, 'current', await release('reinstalled'));
  await check('reinstalled');
});

test('deployment lock prevents overlap, supports named locks, and is released on failure', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  await assert.rejects(withLock(p, async () => {
    await assert.rejects(withLock(p, async () => {}), /locked/);
    await withLock(p, async () => {
      await assert.rejects(
        withLock(p, async () => {}, { name: 'custom.lock', lockedMessage: lock => `Custom busy: ${lock}` }),
        /Custom busy/,
      );
    }, { name: 'custom.lock' });
    throw new Error('abort');
  }), /abort/);
  await withLock(p, async () => assert.equal(true, true));
});

test('writeFileAtomic writes with requested permissions and cleans up temporary files on failure', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  const file = path.join(p.run, 'state.json');
  await writeFileAtomic(file, '{"ok":true}\n', { mode: 0o600 });
  assert.equal(await fs.readFile(file, 'utf8'), '{"ok":true}\n');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  // Renaming a file over an existing directory fails on POSIX; ensure no .tmp file is left behind.
  const directoryTarget = path.join(p.run, 'target-dir');
  await fs.mkdir(directoryTarget);
  await assert.rejects(writeFileAtomic(directoryTarget, 'data', { mode: 0o600 }));
  const leftovers = (await fs.readdir(p.run)).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('inspectCliLink distinguishes missing, owned, and foreign cli links', async (t) => {
  const p = await fixture(t);
  await initialize(p, runtime);
  assert.deepEqual(await inspectCliLink(p), {
    file: p.cliLink, target: path.join(p.bin, 'cloudcli'), exists: false, owned: false,
  });
  await fs.mkdir(path.dirname(p.cliLink), { recursive: true });
  await fs.symlink(path.join(p.bin, 'cloudcli'), p.cliLink);
  assert.equal((await inspectCliLink(p)).owned, true);
  await fs.unlink(p.cliLink);
  await fs.writeFile(p.cliLink, 'foreign');
  assert.deepEqual(await inspectCliLink(p), {
    file: p.cliLink, target: path.join(p.bin, 'cloudcli'), exists: true, owned: false,
  });
});

test('staged manifest removes developer lifecycle hooks without mutating source manifest', () => {
  const source = { name: 'example', scripts: { prepare: 'husky', prepublishOnly: 'build', postinstall: 'node scripts/fix-node-pty.js' }, dependencies: { native: '1.0' } };
  const staged = runtimeManifest(source);
  assert.equal(staged.scripts.prepare, undefined);
  assert.equal(staged.scripts.prepublishOnly, undefined);
  assert.equal(staged.scripts.postinstall, 'node scripts/fix-node-pty.js');
  assert.equal(source.scripts.prepare, 'husky');
  assert.deepEqual(staged.dependencies, { native: '1.0' });
});
