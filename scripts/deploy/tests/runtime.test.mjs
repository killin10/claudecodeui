import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initialize, LABEL, paths, selectRelease } from '../layout.mjs';
import { installCommands, INSTALLED_LAUNCHERS, INSTALLED_RUNTIME_SCRIPTS, shellLauncher } from '../runtime.mjs';
import { copyReleaseFiles, runNativeChecks } from '../release.mjs';

const scriptDir = fileURLToPath(new URL('..', import.meta.url));
async function fixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cloudcli's runtime & ")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = paths(home);
  await initialize(p, { node: process.execPath, nodeVersion: process.version, path: '/usr/bin:/bin' });
  await installCommands(p, scriptDir);
  return p;
}

function parseRelativeImports(sourceText) {
  const imports = new Set();
  const patterns = [
    /\b(?:import|export)\b[^'"]*?\bfrom\s*['"](\.[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
    /\bimport\s+['"](\.[^'"]+)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of sourceText.matchAll(pattern)) {
      imports.add(match[1]);
    }
  }
  return [...imports];
}

async function collectTransitiveLocalImports(entrypoints) {
  const visited = new Set();
  const visiting = new Set();
  const cycles = [];

  async function walk(fileName, stack) {
    if (visiting.has(fileName)) {
      cycles.push([...stack, fileName]);
      return;
    }
    if (visited.has(fileName)) return;
    visiting.add(fileName);
    const fullPath = path.join(scriptDir, fileName);
    const content = await fs.readFile(fullPath, 'utf8');
    for (const specifier of parseRelativeImports(content)) {
      const resolved = path.relative(scriptDir, path.resolve(path.dirname(fullPath), specifier));
      await walk(resolved, [...stack, fileName]);
    }
    visiting.delete(fileName);
    visited.add(fileName);
  }

  for (const entry of entrypoints) {
    await walk(entry, []);
  }
  return { visited: [...visited].sort(), cycles };
}

test('INSTALLED_RUNTIME_SCRIPTS matches exact transitive local import closure of installed entrypoints', async () => {
  const installedEntrypoints = INSTALLED_LAUNCHERS.map(([, script]) => script);
  const { visited, cycles } = await collectTransitiveLocalImports(installedEntrypoints);
  assert.deepEqual(cycles, [], `Unexpected circular imports: ${JSON.stringify(cycles)}`);
  assert.deepEqual([...INSTALLED_RUNTIME_SCRIPTS].sort(), visited);

  // Also verify every repository entrypoint resolves all transitive local dependencies without cycles.
  const repoCheck = await collectTransitiveLocalImports(['deploy.mjs', 'verify.mjs', 'background-worker.mjs']);
  assert.deepEqual(repoCheck.cycles, [], `Unexpected circular imports: ${JSON.stringify(repoCheck.cycles)}`);
  assert.ok(repoCheck.visited.includes('background-worker.mjs'));
  assert.ok(repoCheck.visited.includes('deploy.mjs'));
  assert.ok(repoCheck.visited.includes('verify.mjs'));
});

test('installed launcher works with quoted home paths and no dependency on source cwd or shell environment', async (t) => {
  const p = await fixture(t);
  const release = path.join(p.releases, 'fixture');
  await fs.mkdir(path.join(release, 'dist-server/server'), { recursive: true });
  await fs.writeFile(path.join(release, 'release.json'), JSON.stringify({ nodeVersion: process.version }));
  await fs.writeFile(path.join(release, 'dist-server/server/index.js'), 'console.log(JSON.stringify({cwd:process.cwd(), home:process.env.HOME, host:process.env.HOST, secret:process.env.UNRELATED_SECRET, ssh:process.env.SSH_AUTH_SOCK, nodeEnv:process.env.NODE_ENV, managed:process.env.CLOUDCLI_MANAGED_SERVICE, browserMcp:process.env.CLOUDCLI_BROWSER_USE_MCP_COMMAND}));');
  await selectRelease(p, 'current', release);
  const result = JSON.parse(execFileSync('/bin/sh', [path.join(p.bin, 'launch.sh')], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', UNRELATED_SECRET: 'do not inherit', SSH_AUTH_SOCK: '/tmp/test-agent.sock' }, encoding: 'utf8',
  }));
  assert.equal(result.cwd, release);
  assert.equal(result.home, p.home);
  assert.equal(result.host, '0.0.0.0');
  assert.equal(result.secret, undefined);
  assert.equal(result.ssh, '/tmp/test-agent.sock');
  assert.equal(result.nodeEnv, undefined);
  assert.equal(result.managed, undefined);
  assert.equal(result.browserMcp, path.join(p.home, '.local/bin/cloudcli'));

  if (process.platform === 'darwin') {
    const managedResult = JSON.parse(execFileSync('/bin/sh', [path.join(p.bin, 'launch.sh')], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', XPC_SERVICE_NAME: LABEL }, encoding: 'utf8',
    }));
    assert.equal(managedResult.managed, LABEL);
  }

  await fs.appendFile(p.env, 'NODE_ENV=test\n');
  const configured = JSON.parse(execFileSync('/bin/sh', [path.join(p.bin, 'launch.sh')], {
    cwd: '/', env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  }));
  assert.equal(configured.nodeEnv, 'test');
});

test('launcher refuses a release built with a different Node version before executing it', async (t) => {
  const p = await fixture(t);
  const release = path.join(p.releases, 'incompatible');
  await fs.mkdir(release);
  await fs.writeFile(path.join(release, 'release.json'), JSON.stringify({ nodeVersion: 'v1.0.0' }));
  await selectRelease(p, 'current', release);
  assert.throws(() => execFileSync('/bin/sh', [path.join(p.bin, 'launch.sh')], { encoding: 'utf8', stdio: 'pipe' }), /Node version/);
});

test('manual database recovery state prevents launchd from restarting a failed release on next login', async (t) => {
  const p = await fixture(t);
  const release = path.join(p.releases, 'needs-recovery');
  await fs.mkdir(path.join(release, 'dist-server/server'), { recursive: true });
  await fs.writeFile(path.join(release, 'release.json'), JSON.stringify({ nodeVersion: process.version }));
  await fs.writeFile(path.join(release, 'dist-server/server/index.js'), 'process.exit(0)');
  await selectRelease(p, 'current', release);
  await fs.writeFile(path.join(p.run, 'activation.json'), JSON.stringify({ state: 'manual-recovery-required' }));
  assert.throws(() => execFileSync('/bin/sh', [path.join(p.bin, 'launch.sh')], { encoding: 'utf8', stdio: 'pipe' }), /manual database recovery/);
});

test('generated management shell command preserves arguments without evaluating them', async (t) => {
  const p = await fixture(t);
  const echo = path.join(p.bin, 'echo.mjs');
  await fs.writeFile(echo, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const wrapper = path.join(p.bin, 'echo.sh');
  await fs.writeFile(wrapper, shellLauncher(process.execPath, echo, p.home));
  const result = JSON.parse(execFileSync('/bin/sh', [wrapper, 'a b', '$(touch not-allowed)'], { encoding: 'utf8' }));
  assert.deepEqual(result, [p.home, 'a b', '$(touch not-allowed)']);
});

test('release copy excludes source credentials and dev dependencies, linking only external config', async (t) => {
  const p = await fixture(t);
  const source = path.join(p.home, 'source');
  const release = path.join(p.releases, 'copy');
  for (const name of ['dist', 'dist-server', 'public', 'shared', 'scripts', 'node_modules']) {
    await fs.mkdir(path.join(source, name), { recursive: true });
  }
  await fs.writeFile(path.join(source, 'dist/index.html'), '<html>hello</html>');
  await fs.writeFile(path.join(source, 'scripts/fix-node-pty.js'), '');
  await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({ name: 'test', scripts: { prepare: 'husky' } }));
  await fs.writeFile(path.join(source, 'package-lock.json'), '{}');
  await fs.writeFile(path.join(source, '.env'), 'SECRET=never copy');
  await fs.writeFile(path.join(source, 'node_modules/dev-only'), '');
  const skill = path.join(source, 'skills/cloudcli');
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(path.join(skill, 'SKILL.md'), 'release skill');
  await fs.symlink(path.join(source, '.env'), path.join(skill, 'private'));
  await copyReleaseFiles(source, release, p.env);
  assert.equal(await fs.realpath(path.join(release, '.env')), p.env);
  await assert.rejects(fs.stat(path.join(release, 'node_modules/dev-only')), { code: 'ENOENT' });
  const manifest = JSON.parse(await fs.readFile(path.join(release, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.prepare, undefined);
  await fs.rm(source, { recursive: true });
  assert.equal(await fs.readFile(path.join(release, 'dist/index.html'), 'utf8'), '<html>hello</html>');
  assert.deepEqual(await fs.readdir(path.join(release, 'skills/cloudcli')), ['SKILL.md']);
  assert.equal(await fs.readFile(path.join(release, 'skills/cloudcli/SKILL.md'), 'utf8'), 'release skill');
});

test('release requires a nonempty Skill file with no linked path components', async t => {
  const p = await fixture(t);
  const source = path.join(p.home, 'source');
  for (const name of ['dist', 'dist-server', 'public', 'shared', 'scripts', 'skills/cloudcli']) {
    await fs.mkdir(path.join(source, name), { recursive: true });
  }
  for (const name of ['scripts/fix-node-pty.js', 'package.json', 'package-lock.json']) {
    await fs.writeFile(path.join(source, name), '{}');
  }
  const file = path.join(source, 'skills/cloudcli/SKILL.md');
  const reject = name => assert.rejects(copyReleaseFiles(source, path.join(p.releases, name), p.env), /skill/i);
  await reject('missing');
  await fs.mkdir(file);
  await reject('directory');
  await fs.rmdir(file);
  await fs.writeFile(file, '');
  await reject('empty');
  await fs.writeFile(file, 'real skill');
  for (const name of ['skills', 'skills/cloudcli', 'skills/cloudcli/SKILL.md']) {
    const part = path.join(source, name);
    await fs.rename(part, part + '.real');
    await fs.symlink(part + '.real', part);
    await reject(path.basename(part));
    await fs.unlink(part);
    await fs.rename(part + '.real', part);
  }
});

test('native smoke probe performs SQLite, bcrypt and a real PTY operation', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  await runNativeChecks(root, { node: process.execPath, path: process.env.PATH });
});

test('cloudcli follows current release and preserves cwd, environment and literal arguments', async (t) => {
  const p = await fixture(t);
  const entry = 'dist-server/server/modules/cli/cli.js';
  for (const name of ['old', 'new']) {
    const release = path.join(p.releases, name);
    await fs.mkdir(path.dirname(path.join(release, entry)), { recursive: true });
    await fs.writeFile(path.join(release, entry), `console.log(JSON.stringify({version:'${name}',cwd:process.cwd(),args:process.argv.slice(2),key:process.env.CLOUDCLI_API_KEY}))`);
    await selectRelease(p, 'current', release);
    const result = JSON.parse(execFileSync(path.join(p.home, '.local/bin/cloudcli'), ['session', 'send', '--message', '$(literal) a b'], {
      cwd: p.home, env: { PATH: '/usr/bin:/bin', CLOUDCLI_API_KEY: 'test-key' }, encoding: 'utf8',
    }));
    assert.equal(result.version, name); assert.equal(result.cwd, p.home); assert.equal(result.key, 'test-key');
    assert.deepEqual(result.args, ['session', 'send', '--message', '$(literal) a b']);
    const args = ['skill', 'install', '--target', path.join(p.home, 'my agent/cloudcli')];
    const skill = JSON.parse(execFileSync(p.cliLink, args, { cwd: '/', encoding: 'utf8' }));
    assert.equal(skill.version, name);
    assert.deepEqual(skill.args, args);
    await assert.rejects(fs.lstat(path.join(p.home, '.agents')), { code: 'ENOENT' });
  }
});

test('installer refuses to overwrite an unrelated cloudcli executable', async (t) => {
  const p = await fixture(t);
  const file = path.join(p.home, '.local/bin/cloudcli');
  await fs.unlink(file); await fs.writeFile(file, 'user owned');
  await assert.rejects(installCommands(p, scriptDir), /Refusing to overwrite/);
  assert.equal(await fs.readFile(file, 'utf8'), 'user owned');
});
