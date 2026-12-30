import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseFrontMatter } from '@/shared/frontmatter.js';

import { parseFamilyCommand } from '../cli-command-framework.js';
import { ROZ_COMMAND_FAMILY } from '../roz-command.js';
import { SESSION_COMMAND_FAMILY } from '../session-command.js';
import { runSkillCommand } from '../skill-command.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const skill = 'skills/cloudcli';
const markdown = `${skill}/SKILL.md`;
const entry = 'dist-server/server/modules/cli/cli.js';
const npmPackage = 'lib/node_modules/@cloudcli-ai/cloudcli';

test('bundled Skill examples parse against the live CLI families', () => {
  const doc = fs.readFileSync(path.join(repo, markdown), 'utf8');
  const { data } = parseFrontMatter(doc);
  assert.equal(data.name, 'cloudcli');
  assert.ok(typeof data.description === 'string' && data.description.trim());
  assert.doesNotMatch(doc, /sh-cloudcli|sh-agent-workspace|\/(Users|home)\/|\bschedule\b/i);
  assert.match(doc, /有效的用户 API key/);
  assert.match(doc, /latestSessionId/);
  assert.match(doc, /events/);
  const sessions = new Set<string>();
  const roz = new Set<string>();
  for (const [, block] of doc.matchAll(/```(?:sh|bash)\n([\s\S]*?)```/g)) {
    for (const line of block.trim().split('\n').filter(Boolean)) {
      const [cli, family, ...args] = line.trim().split(/\s+/);
      assert.equal(cli, 'cloudcli');
      assert.ok(family === 'session' || family === 'roz', line);
      const { command, options } = parseFamilyCommand(args, family === 'roz' ? ROZ_COMMAND_FAMILY : SESSION_COMMAND_FAMILY);
      assert.ok(!options.help, line);
      (family === 'roz' ? roz : sessions).add(command);
    }
  }
  assert.deepEqual(roz, new Set(Object.keys(ROZ_COMMAND_FAMILY.commands)));
  for (const name of ['list', 'show', 'send', 'submission wait']) assert.ok(sessions.has(name), name);
});

function temporaryHome(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli skill ')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(t: TestContext) {
  const home = temporaryHome(t);
  const deployment = path.join(home, '.local/share/cloudcli');
  const root = path.join(deployment, 'releases/A');
  const current = path.join(deployment, 'current');
  const source = path.join(current, skill);
  const target = path.join(home, '.agents/skills/cloudcli');
  const marker = path.join(deployment, '.managed.json');
  function makePackage(dir: string) {
    fs.mkdirSync(path.join(dir, skill), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(dir, entry)), { recursive: true });
    fs.writeFileSync(path.join(dir, entry), '// compiled CLI');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@cloudcli-ai/cloudcli', bin: { cloudcli: entry } }));
    fs.writeFileSync(path.join(dir, markdown), path.basename(dir));
  }
  makePackage(root);
  fs.writeFileSync(marker, JSON.stringify({ owner: 'cloudcli-local-deployment-v1', home }));
  fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify({ id: 'A' }));
  fs.symlinkSync('releases/A', current);
  t.mock.method(os, 'homedir', () => home);
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  function run(args: string[], code: number, dir = root) {
    stdout.mock.resetCalls();
    stderr.mock.resetCalls();
    assert.equal(runSkillCommand(args, pathToFileURL(path.join(dir, entry)).href), code, JSON.stringify(args));
    assert.equal(code ? stdout.mock.callCount() : stderr.mock.callCount(), 0);
    const calls = (code ? stderr : stdout).mock.calls;
    assert.equal(calls.length, 1);
    return calls[0].arguments.join(' ');
  }
  return { home, deployment, marker, root, current, source, target, makePackage, run };
}

test('path is read-only and install is stable, exclusive and idempotent', t => {
  const f = fixture(t);
  assert.equal(f.run(['path'], 0), f.source);
  assert.equal(fs.existsSync(path.join(f.home, '.agents')), false);
  const result = f.run(['install'], 0);
  assert.ok(result.includes(f.target) && result.includes(f.source));
  assert.equal(fs.readlinkSync(f.target), f.source);
  const inode = fs.lstatSync(f.target).ino;
  f.run(['install'], 0);
  assert.equal(fs.lstatSync(f.target).ino, inode);
  const parent = path.join(f.home, 'other agent');
  fs.mkdirSync(parent, { mode: 0o750 });
  const mode = fs.statSync(parent).mode;
  const custom = path.join(parent, 'cloudcli');
  f.run(['install', '--target', custom], 0);
  assert.equal(fs.statSync(parent).mode, mode);
  assert.equal(fs.readlinkSync(custom), f.source);
  fs.unlinkSync(f.current);
  f.run(['install'], 1);
  assert.equal(fs.readlinkSync(f.target), f.source);
});

test('only documented arguments and explicit targets inside HOME are allowed', t => {
  const f = fixture(t);
  assert.match(f.run(['--help'], 0), /\.agents\/skills\/cloudcli[\s\S]*unlink/);
  for (const args of [[], ['status'], ['uninstall'], ['path', 'extra'], ['install', '--force'], ['install', '--target'],
    ['install', '--target', f.target, '--target', f.target], ['install', f.target], ['install', '--help', 'extra']]) {
    f.run(args, 2);
  }
  for (const value of ['', 'cloudcli', '~/cloudcli', '$HOME/cloudcli', `${f.home}x/cloudcli`, `${f.home}/x/../cloudcli`,
    `${f.home}/wrong`, f.deployment, `${f.root}/cloudcli`, `${f.deployment}/bin/cloudcli`]) {
    f.run(['install', '--target', value], 2);
  }
  f.run(['install', '--target', f.target], 1);
  assert.equal(fs.existsSync(path.join(f.home, '.agents')), false);
  const alias = path.join(f.home, '.LOCAL/share/cloudcli');
  if (fs.existsSync(alias)) {
    f.run(['install', '--target', path.join(alias, 'releases/cloudcli')], 2);
    assert.equal(fs.existsSync(path.join(alias, 'releases/cloudcli')), false);
  }
});

test('never follows or replaces existing objects, even equivalent or dangling links', t => {
  const f = fixture(t);
  const parent = path.dirname(f.target);
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(f.target);
  f.run(['install'], 1);
  fs.rmdirSync(f.target);
  fs.writeFileSync(f.target, 'keep');
  assert.ok(f.run(['install'], 1).includes(f.target));
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'keep');
  fs.unlinkSync(f.target);
  const other = path.join(f.home, 'other');
  fs.writeFileSync(other, 'foreign');
  for (const link of [other, 'missing', f.target, path.relative(parent, f.source), path.join(f.root, skill), `${f.source}/`]) {
    fs.symlinkSync(link, f.target);
    assert.ok(f.run(['install'], 1).includes(f.target));
    assert.equal(fs.readlinkSync(f.target), link);
    fs.unlinkSync(f.target);
  }
  assert.equal(fs.readFileSync(other, 'utf8'), 'foreign');
});

test('refuses redirected parents at every depth and propagates permission failures', t => {
  const f = fixture(t);
  const agents = path.join(f.home, '.agents');
  const parent = path.dirname(f.target);
  const redirected = path.join(f.home, 'redirected');
  fs.mkdirSync(redirected);
  for (const component of [agents, parent]) {
    fs.symlinkSync(redirected, component);
    f.run(['install'], 1);
    f.run(['install', '--target', f.target], 1);
    assert.deepEqual(fs.readdirSync(redirected), []);
    fs.unlinkSync(component);
    fs.writeFileSync(component, 'not a directory');
    f.run(['install'], 1);
    fs.unlinkSync(component);
    fs.mkdirSync(component);
  }
  t.mock.method(fs, 'symlinkSync', () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); });
  assert.match(f.run(['install'], 1), /permission denied/);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('rechecks EEXIST and does not undo a link when current changes during install', t => {
  const f = fixture(t);
  const create = fs.symlinkSync;
  const race = t.mock.method(fs, 'symlinkSync', () => {
    fs.writeFileSync(f.target, 'winner');
    create(f.source, f.target);
  });
  assert.ok(f.run(['install'], 1).includes(f.target));
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'winner');
  fs.unlinkSync(f.target);
  race.mock.mockImplementation(() => {
    create(f.source, f.target);
    create(f.source, f.target);
  });
  f.run(['install'], 0);
  fs.unlinkSync(f.target);
  race.mock.mockImplementation(() => {
    create(f.source, f.target);
    fs.unlinkSync(f.current);
    create(f.home, f.current);
  });
  f.run(['install'], 1);
  assert.equal(fs.readlinkSync(f.target), f.source);
});

test('invalid ownership, inactive release, unknown layout and damaged sources fail before writes', t => {
  const f = fixture(t);
  assert.equal(runSkillCommand(['path']), 1, 'source invocation must not use a local build');
  const other = path.join(f.deployment, 'releases/B');
  f.makePackage(other);
  fs.writeFileSync(path.join(other, 'release.json'), '{"id":"B"}');
  f.run(['install'], 1, other);
  const unknown = path.join(f.home, 'project/node_modules/@cloudcli-ai/cloudcli');
  f.makePackage(unknown);
  f.run(['install'], 1, unknown);
  for (const [file, content] of [[f.marker, '{}'], [f.marker, '{"owner":"cloudcli-local-deployment-v1","home":"/other"}'],
    [path.join(f.root, 'release.json'), '{"id":"other"}'], [path.join(f.root, 'package.json'), '{"name":"other"}'],
    [path.join(f.root, markdown), '']]) {
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, content);
    f.run(['install'], 1);
    fs.writeFileSync(file, original);
  }
  for (const name of ['skills', skill, markdown, 'release.json', entry]) {
    const part = path.join(f.root, name);
    fs.renameSync(part, part + '.real');
    f.run(['path'], 1);
    fs.symlinkSync(part + '.real', part);
    f.run(['install'], 1);
    fs.unlinkSync(part);
    fs.renameSync(part + '.real', part);
  }
  assert.equal(fs.existsSync(path.join(f.home, '.agents')), false);
});

test('npm validates the same prefix bin and never takes over another installation', t => {
  const f = fixture(t);
  const root = path.join(f.home, npmPackage);
  const bin = path.join(f.home, 'bin/cloudcli');
  f.makePackage(root);
  fs.mkdirSync(path.dirname(bin));
  f.run(['path'], 1, root);
  fs.symlinkSync(path.join(f.root, entry), bin);
  f.run(['path'], 1, root);
  fs.unlinkSync(bin);
  fs.symlinkSync(path.join(root, entry), bin);
  assert.equal(f.run(['path'], 0, root), path.join(root, skill));
  f.run(['install', '--target', path.join(root, 'cloudcli')], 2, root);
  f.run(['install'], 0, root);
  f.run(['install'], 1);
  assert.equal(fs.readlinkSync(f.target), path.join(root, skill));
});

function npmFixture(t: TestContext) {
  const home = temporaryHome(t);
  const prefix = path.join(home, 'prefix');
  const env = { HOME: home, PATH: process.env.PATH, DATABASE_PATH: ':memory:', npm_config_prefix: prefix,
    npm_config_update_notifier: 'false', npm_config_cache: path.join(home, 'cache'), npm_config_userconfig: path.join(home, '.npmrc'), HUSKY: '0' };
  const npm = (...args: string[]) => execFileSync('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: repo, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return { home, prefix, env, npm };
}

test('npm pack allows only the canonical Skill asset', t => {
  const { npm } = npmFixture(t);
  const [pack] = JSON.parse(npm('pack', '--dry-run', '--json'));
  assert.deepEqual(pack.files.map((file: { path: string }) => file.path).filter((name: string) => name.startsWith('skills/')), [markdown]);
});

// Opt in after build: resolving the real tarball's production dependencies needs a registry.
test('packed CLI installs globally, follows same-prefix upgrades and rejects npm link', {
  skip: process.env.CLOUDCLI_TEST_NPM_INSTALL !== '1',
}, t => {
  const { home, prefix, env, npm } = npmFixture(t);
  const [pack] = JSON.parse(npm('pack', '--pack-destination', home, '--json'));
  const tarball = path.join(home, pack.filename);
  const root = path.join(prefix, npmPackage);
  const bin = path.join(prefix, 'bin/cloudcli');
  const target = path.join(home, '.agents/skills/cloudcli');
  function run(command: string, args: string[], code = 0) {
    const result = spawnSync(command, args, { cwd: home, env, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr || String(result.error));
    return result.stdout;
  }
  npm('install', '-g', '--prefix', prefix, '--prefer-offline', tarball);
  assert.deepEqual(fs.readFileSync(path.join(root, markdown)), fs.readFileSync(path.join(repo, markdown)));
  assert.equal(run(bin, ['skill', 'path']), path.join(root, skill) + '\n');
  for (const flag of ['--port=80', '--unknown', '-z', '--database-path=/invalid']) run(bin, [flag, 'skill', 'install'], 2);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false);
  run(bin, ['skill', 'install']);
  assert.equal(fs.readlinkSync(target), path.join(root, skill));
  execFileSync('tar', ['-xzf', tarball, '-C', home]);
  fs.writeFileSync(path.join(home, 'package', markdown), 'new version');
  const upgrade = path.join(home, 'upgrade.tgz');
  execFileSync('tar', ['-czf', upgrade, '-C', home, 'package']);
  npm('install', '-g', '--prefix', prefix, '--prefer-offline', upgrade);
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'new version');
  const second = path.join(home, 'second');
  npm('install', '-g', '--prefix', second, '--prefer-offline', tarball);
  run(path.join(second, 'bin/cloudcli'), ['skill', 'install'], 1);
  assert.equal(fs.readlinkSync(target), path.join(root, skill));
  // npm link resolves the global package back to a development checkout.
  fs.renameSync(root, root + '.saved');
  fs.symlinkSync(repo, root);
  run(process.execPath, [bin, 'skill', 'install'], 1);
  run(process.execPath, [bin, 'skill', 'path'], 1);
  assert.equal(fs.readlinkSync(target), path.join(root, skill));
});
