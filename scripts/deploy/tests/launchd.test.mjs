import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initialize, LABEL, paths } from '../layout.mjs';
import { checkHttp, databaseState, ensurePortFree } from '../managed-service.mjs';
import {
  assertOutsideService,
  createLaunchdAdapter,
  disableService,
  enableService,
  insideService,
  jobStatus,
  removeService,
  renderPlist,
  verifyPlist,
} from '../launchd.mjs';
import { verifyServiceFile } from '../service-manager.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(import.meta.url);
const runtime = { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' };

async function macFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli mac & '));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = paths(home, 'darwin');
  await initialize(p, runtime, { setupLocal: true, verifyService: verifyServiceFile });
  return p;
}

function launchctlOutput(p, pid = 4242) {
  return {
    stdout: `gui/501/${LABEL} = {\n  program = /bin/sh\n  arguments = {\n    /bin/sh\n    ${path.join(p.bin, 'launch.sh')}\n  }\n  pid = ${pid}\n}\n`,
  };
}

function notFoundError() {
  return Object.assign(new Error('not found'), { stderr: 'Could not find service "local.cloudcli" in domain for user gui: 501' });
}

test('database backup preserves WAL data and schema fingerprint detects incompatible changes', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-db-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'auth.db');
  const backup = path.join(temp, 'backup.db');
  const Database = require('better-sqlite3');
  const db = new Database(file);
  t.after(() => db.close());
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT); INSERT INTO users VALUES (1, \'test\')');
  const state = await databaseState(root, process.execPath, file, backup);
  assert.equal(state.hasUsers, true);
  const saved = new Database(backup, { readonly: true });
  assert.equal(saved.prepare('select username from users').get().username, 'test');
  saved.close();
  db.exec('ALTER TABLE users ADD COLUMN extra TEXT');
  assert.notEqual((await databaseState(root, process.execPath, file)).schema, state.schema);
});

test('missing database is not created by inspection', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-no-db-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'missing.db');
  assert.deepEqual(await databaseState(root, process.execPath, file), { schema: null, hasUsers: false });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('readiness checks health version and actual frontend asset instead of accepting any HTTP 200', async (t) => {
  let version = '1.0';
  let assetStatus = 200;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'ok', version })); }
    else if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<html><script type="module" src="/assets/app.js"></script></html>'); }
    else { res.statusCode = assetStatus; res.setHeader('content-type', 'application/javascript'); res.end('console.log(1)'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  await checkHttp(base, '1.0');
  version = 'foreign';
  await assert.rejects(checkHttp(base, '1.0'), /version/);
  version = '1.0'; assetStatus = 404;
  await assert.rejects(checkHttp(base, '1.0'), /asset/);
  await assert.rejects(ensurePortFree('127.0.0.1', server.address().port), /occupied/);
});

test('plist round-trips paths containing spaces and XML characters through plutil', async (t) => {
  const p = await macFixture(t);
  if (process.platform !== 'darwin') return t.skip('macOS plist validation');
  await fs.writeFile(p.plist, renderPlist(p));
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', p.plist], { encoding: 'utf8' }));
  assert.equal(plist.Label, LABEL);
  assert.deepEqual(plist.ProgramArguments, ['/bin/sh', path.join(p.bin, 'launch.sh')]);
  assert.equal(plist.EnvironmentVariables.CLOUDCLI_MANAGED_SERVICE, LABEL);
  assert.equal(plist.StandardOutPath, path.join(p.logs, 'stdout.log'));
  assert.equal(plist.KeepAlive, true);
  assert.equal(plist.RunAtLoad, true);
});

test('verifyPlist accepts current and legacy managed plists and rejects foreign or symlinked plists', async (t) => {
  const p = await macFixture(t);
  await fs.writeFile(p.plist, renderPlist(p));
  await verifyPlist(p);
  await verifyServiceFile(p);

  // Legacy managed plist (without EnvironmentVariables) remains valid so upgrades do not break.
  const legacy = renderPlist(p).replace(/\n  <key>EnvironmentVariables<\/key><dict>.*?<\/dict>/, '');
  await fs.writeFile(p.plist, legacy);
  await verifyPlist(p);

  await fs.writeFile(p.plist, 'foreign');
  await assert.rejects(verifyPlist(p), /LaunchAgent is not managed/);
  await assert.rejects(initialize(p, runtime, { verifyService: verifyServiceFile }), /LaunchAgent is not managed/);
  assert.equal(await fs.readFile(p.plist, 'utf8'), 'foreign');

  await fs.rm(p.plist);
  await fs.symlink(p.env, p.plist);
  await assert.rejects(verifyPlist(p), /symbolic link/);
});

test('launchd jobStatus reports active, absent, foreign, and launchctl errors', async (t) => {
  const p = await macFixture(t);
  assert.deepEqual(await jobStatus(p, async () => launchctlOutput(p, 5150)), { loaded: true, pid: 5150 });
  assert.deepEqual(await jobStatus(p, async () => { throw notFoundError(); }), { loaded: false, pid: null });
  await assert.rejects(
    jobStatus(p, async () => ({ stdout: 'program = /bin/sh\narguments = { /other/launch.sh }\npid = 99\n' })),
    /another installation/,
  );
  await assert.rejects(
    jobStatus(p, async () => { throw Object.assign(new Error('permission denied'), { stderr: 'Operation not permitted' }); }),
    /permission denied/,
  );
});

test('macOS insideService and assertOutsideService detect env markers and ancestor PIDs', async (t) => {
  const p = await macFixture(t);
  const runningControl = async () => launchctlOutput(p, 2000);
  const absentControl = async () => { throw notFoundError(); };

  // Explicit managed service environment markers.
  assert.equal(await insideService(p, { control: absentControl, env: { XPC_SERVICE_NAME: LABEL }, pid: 9000 }), true);
  assert.equal(await insideService(p, { control: absentControl, env: { CLOUDCLI_MANAGED_SERVICE: LABEL }, pid: 9000 }), true);
  await assert.rejects(
    assertOutsideService(p, { control: absentControl, env: { CLOUDCLI_MANAGED_SERVICE: LABEL }, pid: 9000 }),
    /stop its own launchd service/,
  );

  // Detached one-shot deploy job does not match the long-running service label or ancestor PID.
  assert.equal(
    await insideService(p, {
      control: runningControl,
      env: { XPC_SERVICE_NAME: 'local.cloudcli.deploy-abc123' },
      pid: 9000,
      getParentPid: async () => 1,
    }),
    false,
  );

  // Ancestor PID walk detects a subprocess of the live launchd service even when env was scrubbed.
  const parents = new Map([[9000, 3000], [3000, 2000], [2000, 1]]);
  assert.equal(
    await insideService(p, { control: runningControl, env: {}, pid: 9000, getParentPid: async pid => parents.get(pid) ?? 1 }),
    true,
  );
  await assert.rejects(
    assertOutsideService(p, { control: runningControl, env: {}, pid: 9000, getParentPid: async pid => parents.get(pid) ?? 1 }),
    /stop its own launchd service/,
  );

  // External terminal outside service tree is allowed.
  assert.equal(
    await insideService(p, { control: runningControl, env: {}, pid: 8000, getParentPid: async () => 1 }),
    false,
  );
  await assertOutsideService(p, { control: runningControl, env: {}, pid: 8000, getParentPid: async () => 1 });
});

test('launchd adapter start, stop, enable, disable, and remove flows use injected control', async (t) => {
  const p = await macFixture(t);
  const calls = [];
  let loaded = false;
  let aliveChecks = 0;
  const control = async (args) => {
    calls.push(args);
    if (args[0] === 'print') {
      if (!loaded) throw notFoundError();
      return launchctlOutput(p, 7777);
    }
    if (args[0] === 'bootstrap') loaded = true;
    if (args[0] === 'bootout') loaded = false;
    return { stdout: '' };
  };

  let linted = null;
  const adapter = await createLaunchdAdapter(p, control, {
    lintPlist: async (file) => { linted = file; },
    checkPort: async () => {},
    isProcessAlive: async () => ++aliveChecks < 2,
    pollIntervalMs: 1,
    env: {},
    pid: 8000,
    getParentPid: async () => 1,
  });

  // Start writes plist atomically with 0o600, lints, enables, and bootstraps.
  await adapter.start();
  assert.equal(linted, p.plist);
  assert.equal(await fs.readFile(p.plist, 'utf8'), renderPlist(p));
  assert.equal((await fs.stat(p.plist)).mode & 0o777, 0o600);
  assert.ok(calls.some(args => args[0] === 'enable' && args[1].endsWith(`/${LABEL}`)));
  assert.ok(calls.some(args => args[0] === 'bootstrap' && args[2] === p.plist));
  assert.deepEqual(await adapter.status(), { loaded: true, pid: 7777 });

  // Stop runs bootout and waits until PID exits.
  await adapter.stop();
  assert.ok(calls.some(args => args[0] === 'bootout' && args[1].endsWith(`/${LABEL}`)));
  assert.equal(aliveChecks, 2);
  assert.deepEqual(await adapter.status(), { loaded: false, pid: null });

  // Second stop is a no-op when already unloaded.
  const beforeNoop = calls.length;
  await adapter.stop();
  assert.equal(calls.length, beforeNoop + 1); // only `print`

  // enableService / disableService / removeService.
  await enableService(p, control);
  await disableService(p, control);
  assert.ok(calls.some(args => args[0] === 'disable' && args[1].endsWith(`/${LABEL}`)));
  await removeService(p);
  await assert.rejects(fs.stat(p.plist), { code: 'ENOENT' });

  // removeService refuses to delete a foreign plist.
  await fs.writeFile(p.plist, 'foreign');
  await assert.rejects(removeService(p), /LaunchAgent is not managed/);
});

test('launchd adapter stop blocks when inside service and fails if PID refuses to exit', async (t) => {
  const p = await macFixture(t);
  const control = async (args) => {
    if (args[0] === 'print') return launchctlOutput(p, 7777);
    return { stdout: '' };
  };

  const insideAdapter = await createLaunchdAdapter(p, control, {
    env: { CLOUDCLI_MANAGED_SERVICE: LABEL },
    checkPort: async () => {},
  });
  await assert.rejects(insideAdapter.stop(), /stop its own launchd service/);

  const stuckAdapter = await createLaunchdAdapter(p, control, {
    env: {},
    pid: 8000,
    getParentPid: async () => 1,
    isProcessAlive: async () => true,
    pollIntervalMs: 1,
    stopTimeoutMs: 5,
    checkPort: async () => {},
  });
  await assert.rejects(stuckAdapter.stop(), /did not exit/);

  // plutil lint failure prevents enable/bootstrap.
  const startCalls = [];
  const lintFailAdapter = await createLaunchdAdapter(p, async (args) => { startCalls.push(args[0]); return { stdout: '' }; }, {
    lintPlist: async () => { throw new Error('invalid plist'); },
    checkPort: async () => {},
  });
  await assert.rejects(lintFailAdapter.start(), /invalid plist/);
  assert.deepEqual(startCalls, []);
});

test('managed adapter preflight honors the explicitly passed release argument', async (t) => {
  const p = await macFixture(t);
  const matching = path.join(p.releases, 'matching');
  const mismatched = path.join(p.releases, 'mismatched');
  await fs.mkdir(matching);
  await fs.mkdir(mismatched);
  await fs.writeFile(path.join(matching, 'release.json'), JSON.stringify({ nodeVersion: process.version }));
  await fs.writeFile(path.join(mismatched, 'release.json'), JSON.stringify({ nodeVersion: 'v1.0.0' }));

  const adapter = await createLaunchdAdapter(p, async () => launchctlOutput(p, 7777), {
    checkPort: async () => {},
  });
  await assert.rejects(adapter.preflight(), /Release path is required/);
  await assert.rejects(adapter.preflight(mismatched), /Node version mismatch/);
  await adapter.preflight(matching);
});
