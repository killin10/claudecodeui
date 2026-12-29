import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { initialize, paths, selectRelease } from '../layout.mjs';
import { renderDeploymentPlist, startLaunchdDeployment } from '../launchd.mjs';
import { isDeploymentWorker, latestDeployment, writeStatus } from '../background-submit.mjs';
import { checkCurrentDeployment, configurationFingerprint } from '../release.mjs';
import { shouldRunInBackground, startBackgroundDeployment } from '../service-manager.mjs';

const exec = promisify(execFile);
const worker = fileURLToPath(new URL('../background-worker.mjs', import.meta.url));

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-deploy-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = paths(home, 'darwin');
  await initialize(p, { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' }, { setupLocal: true });
  await fs.mkdir(path.join(home, 'scripts/deploy'), { recursive: true });
  return p;
}

test('macOS plist is one-shot, uses literal arguments, and only forwards selected environment', async t => {
  const p = await fixture(t);
  const file = path.join(p.run, 'test.plist');
  const plist = renderDeploymentPlist({ label: 'test', directory: p.run, node: process.execPath, worker, source: p.home, home: p.home, args: ['a & <b> "$HOME"'], env: { PATH: '/bin', UNRELATED_SECRET: 'secret' } });
  assert.match(plist, /<key>KeepAlive<\/key><false\/>/);
  assert.match(plist, /a &amp; &lt;b&gt; &quot;\$HOME&quot;/);
  assert.doesNotMatch(plist, /secret|StartInterval|WatchPaths/);
  await fs.writeFile(file, plist);
  if (process.platform === 'darwin') await exec('/usr/bin/plutil', ['-lint', file]);
});

test('service-manager routes background decision and submission by platform', async t => {
  const p = await fixture(t);
  assert.equal(await shouldRunInBackground(p, { background: false }), true);
  const calls = [];
  await startBackgroundDeployment(p, p.home, process.execPath, [], async (command, args) => {
    calls.push([command, args[0]]);
  });
  assert.deepEqual(calls, [['/usr/bin/plutil', '-lint'], ['/bin/launchctl', 'bootstrap']]);
});

test('concurrent and queued submissions cannot schedule a second deployment', async t => {
  const p = await fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let submitted;
  const entered = new Promise(resolve => { submitted = resolve; });
  const first = startLaunchdDeployment(p, p.home, process.execPath, [], async () => { submitted(); await gate; });
  await entered;
  await assert.rejects(startLaunchdDeployment(p, p.home, process.execPath, [], async () => {}), /submission is locked/);
  release();
  await first;
  await assert.rejects(startLaunchdDeployment(p, p.home, process.execPath, [], async () => {}), /already pending/);
});

test('uncertain bootstrap does not overwrite worker success or permit queued retries', async t => {
  const p = await fixture(t);
  await assert.rejects(startLaunchdDeployment(p, p.home, process.execPath, [], async (command) => {
    if (command === '/bin/launchctl') throw new Error('timeout');
  }), /could not be confirmed/);
  const queued = await latestDeployment(p);
  assert.equal(queued.state, 'queued');
  await assert.rejects(startLaunchdDeployment(p, p.home, process.execPath, [], async () => {}), /already pending/);
  await writeStatus(queued.directory, { state: 'failed' });
  await assert.rejects(startLaunchdDeployment(p, p.home, process.execPath, [], async command => {
    if (command !== '/bin/launchctl') return;
    const latest = await latestDeployment(p);
    await writeStatus(latest.directory, { state: 'succeeded' });
    throw new Error('timeout after delivery');
  }), /could not be confirmed/);
  assert.equal((await latestDeployment(p)).state, 'succeeded');
});

test('worker executes a task at most once after success or failure, preserving the original result', async t => {
  const p = await fixture(t);
  for (const code of [0, 17]) {
    const directory = await fs.mkdtemp(path.join(p.logs, 'deploy-'));
    await fs.writeFile(path.join(p.home, 'scripts/deploy/deploy.mjs'), `import fs from 'node:fs'; fs.appendFileSync('counter', 'x'); process.exit(${code});`);
    const result = spawnSync(process.execPath, [worker, directory, p.home], { encoding: 'utf8' });
    assert.equal(result.status, code === 0 ? 0 : 1);
    const status = await fs.readFile(path.join(directory, 'status.json'), 'utf8');
    const repeated = spawnSync(process.execPath, [worker, directory, p.home], { encoding: 'utf8' });
    assert.equal(repeated.status, 1);
    assert.match(repeated.stderr, /already claimed/);
    assert.equal(await fs.readFile(path.join(directory, 'status.json'), 'utf8'), status);
  }
  assert.equal(await fs.readFile(path.join(p.home, 'counter'), 'utf8'), 'xx');
});

test('worker bypass requires a running claim owned by the parent process', async t => {
  const p = await fixture(t);
  assert.equal(await isDeploymentWorker({}), false);
  await fs.writeFile(path.join(p.run, 'started.json'), JSON.stringify({ pid: 123 }));
  await writeStatus(p.run, { state: 'running', pid: 123 });
  assert.equal(await isDeploymentWorker({ CLOUDCLI_DEPLOY_WORKER: p.run }, 123), true);
  await assert.rejects(isDeploymentWorker({ CLOUDCLI_DEPLOY_WORKER: p.run }, 456), /Invalid/);
  await writeStatus(p.run, { state: 'succeeded', pid: 123 });
  await assert.rejects(isDeploymentWorker({ CLOUDCLI_DEPLOY_WORKER: p.run }, 123), /Invalid/);
});

test('matching healthy release needs no restart; changed input or explicit rebuild is not skipped', async t => {
  const p = await fixture(t);
  const release = path.join(p.releases, 'test');
  const runtime = { node: process.execPath, nodeVersion: process.version };
  await fs.mkdir(path.join(release, 'skills/cloudcli'), { recursive: true });
  await fs.writeFile(path.join(release, 'skills/cloudcli/SKILL.md'), 'active');
  await fs.writeFile(path.join(release, 'release.json'), JSON.stringify({ ...runtime, activatedAt: 'now', treeFingerprint: 'same', configurationFingerprint: await configurationFingerprint(p) }));
  await selectRelease(p, 'current', release);
  let checks = 0;
  const dependencies = { fingerprint: async () => 'same', adapter: async () => ({ check: async () => { checks++; } }) };
  assert.equal(await checkCurrentDeployment(p, p.home, runtime, {}, dependencies), true);
  assert.equal(checks, 1);
  const link = path.join(p.home, '.agents/skills/cloudcli');
  assert.equal(await fs.readlink(link), path.join(p.root, 'current/skills/cloudcli'));
  await fs.unlink(link);
  assert.equal(await checkCurrentDeployment(p, p.home, runtime, { cleanInstall: true }, dependencies), false);
  assert.equal(await checkCurrentDeployment(p, p.home, runtime, {}, { ...dependencies, fingerprint: async () => 'changed' }), false);
  await assert.rejects(checkCurrentDeployment(p, p.home, runtime, {}, { ...dependencies, adapter: async () => ({ check: async () => { throw new Error('unhealthy'); } }) }), /unhealthy/);
  await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
  await fs.rm(path.join(release, 'skills/cloudcli/SKILL.md'));
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(await checkCurrentDeployment(p, p.home, runtime, {}, dependencies), true);
  assert.match(warn.mock.calls[0].arguments[0], /SKILL.md/);
  await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
  await fs.appendFile(p.env, '\nNODE_ENV=production\n');
  assert.equal(await checkCurrentDeployment(p, p.home, runtime, {}, dependencies), false);
});

async function waitFor(read, predicate) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for isolated launchd test');
}

async function launchdIntegration(t, exitCode) {
  const p = await fixture(t);
  const directory = path.join(p.home, 'scripts/deploy');
  for (const name of ['background-worker.mjs', 'background-submit.mjs', 'layout.mjs']) {
    await fs.copyFile(fileURLToPath(new URL(`../${name}`, import.meta.url)), path.join(directory, name));
  }
  await fs.writeFile(path.join(directory, 'deploy.mjs'), `import fs from 'node:fs'; fs.appendFileSync('counter', 'x'); setTimeout(() => process.exit(${exitCode}), 2500);`);
  const submitter = `local.cloudcli.test-submitter-${path.basename(p.home)}`;
  const domain = `gui/${process.getuid()}`;
  const moduleUrl = new URL('../launchd.mjs', import.meta.url).href;
  const caller = path.join(p.home, 'caller.mjs');
  await fs.writeFile(caller, `import { startLaunchdDeployment } from ${JSON.stringify(moduleUrl)}; await startLaunchdDeployment(${JSON.stringify(p)}, ${JSON.stringify(p.home)}, process.execPath, []); setInterval(() => {}, 1000);`);
  const plist = path.join(p.home, 'caller.plist');
  await fs.writeFile(plist, renderDeploymentPlist({ label: submitter, directory: p.home, node: process.execPath, worker: caller, source: p.home, home: p.home, args: [], env: { PATH: '/usr/bin:/bin' } }));
  let callerLoaded = false;
  let job;
  t.after(async () => {
    if (callerLoaded) await exec('/bin/launchctl', ['bootout', `${domain}/${submitter}`]);
    const latest = job || await latestDeployment(p);
    if (latest?.label) await exec('/bin/launchctl', ['bootout', `${domain}/${latest.label}`]);
  });
  await exec('/bin/launchctl', ['bootstrap', domain, plist]);
  callerLoaded = true;
  job = await waitFor(() => latestDeployment(p), value => value?.state === 'running');
  await exec('/bin/launchctl', ['bootout', `${domain}/${submitter}`]);
  callerLoaded = false;
  const expected = exitCode === 0 ? 'succeeded' : 'failed';
  await waitFor(() => latestDeployment(p), value => value?.state === expected);
  await delay(1500);
  const output = (await exec('/bin/launchctl', ['print', `${domain}/${job.label}`])).stdout;
  assert.match(output, /runs = 1\b/);
  assert.equal(await fs.readFile(path.join(p.home, 'counter'), 'utf8'), 'x');
  // Even an explicit second launch cannot execute the deployment again.
  await exec('/bin/launchctl', ['kickstart', `${domain}/${job.label}`]);
  await delay(1000);
  assert.equal(await fs.readFile(path.join(p.home, 'counter'), 'utf8'), 'x');
  assert.equal((await latestDeployment(p)).state, expected);
}

for (const exitCode of [0, 17]) {
  test(`real launchd task survives submitting job bootout and never auto-restarts (exit ${exitCode})`, {
    skip: process.platform !== 'darwin' || process.env.CLOUDCLI_TEST_LAUNCHD !== '1', timeout: 30000,
  }, t => launchdIntegration(t, exitCode));
}
