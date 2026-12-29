import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const OWNER = 'cloudcli-local-deployment-v1';
export const LABEL = 'local.cloudcli';

export function paths(home, platform = process.platform) {
  if (!['darwin', 'linux'].includes(platform)) throw new Error('Local deployment requires macOS or Linux with systemd');
  if (!path.isAbsolute(home)) throw new Error('Home must be an absolute path');
  const root = path.join(home, '.local/share/cloudcli');
  const config = path.join(home, '.config/cloudcli');
  return {
    home, root, config, platform, bin: path.join(root, 'bin'), releases: path.join(root, 'releases'),
    backups: path.join(root, 'backups'), run: path.join(root, 'run'),
    logs: path.join(home, platform === 'linux' ? '.local/state/cloudcli/logs' : 'Library/Logs/cloudcli'),
    unit: path.join(home, '.config/systemd/user/local.cloudcli.service'),
    serviceFile: path.join(home, platform === 'linux' ? '.config/systemd/user/local.cloudcli.service' : 'Library/LaunchAgents/local.cloudcli.plist'),
    plist: path.join(home, 'Library/LaunchAgents/local.cloudcli.plist'),
    cliLink: path.join(home, '.local/bin/cloudcli'),
    skillLink: path.join(home, '.agents/skills/cloudcli'),
    env: path.join(config, 'server.env'), service: path.join(config, 'service.json'),
  };
}

export async function exists(file) {
  try { await fs.lstat(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function noSymlink(file) {
  if (await exists(file) && (await fs.lstat(file)).isSymbolicLink()) {
    throw new Error(`Refusing symbolic link: ${file}`);
  }
}

export async function writeFileAtomic(file, content, { mode } = {}) {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await fs.writeFile(temporary, content, mode === undefined ? undefined : { mode });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export function spawnProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

export async function runCommand(command, args, options = {}) {
  const { code, signal } = await spawnProcess(command, args, options);
  if (code !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed (${signal || code})`);
  }
}

export async function inspectCliLink(p) {
  const file = p.cliLink || path.join(p.home, '.local/bin/cloudcli');
  const target = path.join(p.bin, 'cloudcli');
  if (!await exists(file)) return { file, target, exists: false, owned: false };
  const stat = await fs.lstat(file);
  const owned = stat.isSymbolicLink() && path.resolve(path.dirname(file), await fs.readlink(file)) === target;
  return { file, target, exists: true, owned };
}

export async function inspectSkillLink(p, { createParents = false } = {}) {
  const file = p.skillLink;
  const target = path.join(p.root, 'current/skills/cloudcli');
  const missing = { file, target, exists: false, owned: false };
  // Never inspect or remove a link through a redirected parent, even on uninstall.
  for (const dir of [path.join(p.home, '.agents'), path.dirname(file)]) {
    if (!await exists(dir)) {
      if (!createParents) return missing;
      await fs.mkdir(dir, { mode: 0o700 });
    }
    if (!(await fs.lstat(dir)).isDirectory()) return { ...missing, unsafeParent: dir };
  }
  if (!await exists(file)) return missing;
  const stat = await fs.lstat(file);
  const owned = stat.isSymbolicLink() && (await fs.readlink(file)) === target;
  return { file, target, exists: true, owned };
}

export async function requireSkillFile(root) {
  for (const dir of ['skills', 'skills/cloudcli']) {
    const file = path.join(root, dir);
    if (!(await fs.lstat(file)).isDirectory()) throw new Error(`Expected real Skill directory: ${file}`);
  }
  const file = path.join(root, 'skills/cloudcli/SKILL.md');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error(`Expected nonempty regular Skill file: ${file}`);
  return file;
}

// Only called under the deployment lock after current has passed health checks.
export async function ensureSkillLink(p) {
  try {
    await requireSkillFile(path.join(p.root, 'current'));
    const link = await inspectSkillLink(p, { createParents: true });
    if (link.owned) return;
    if (link.unsafeParent) throw new Error(`Expected a real directory: ${link.unsafeParent}`);
    if (link.exists) throw new Error(`Refusing to overwrite ${link.file}`);
    await fs.symlink(link.target, link.file);
  } catch (error) {
    console.warn(`[deploy] WARNING: Skipped CloudCLI Skill link at ${p.skillLink}: ${error.message}. Check the path and retry deployment or use cloudcli skill install --target <path>.`);
  }
}

export async function assertOwned(p) {
  await noSymlink(p.root);
  let marker;
  try { marker = JSON.parse(await fs.readFile(path.join(p.root, '.managed.json'), 'utf8')); } catch { /* report ownership below */ }
  if (marker?.owner !== OWNER || marker.home !== p.home) throw new Error(`${p.root} is not managed by this installer`);
  for (const dir of [p.bin, p.releases, p.backups, p.run, p.config, p.logs]) await noSymlink(dir);
}

export function runtimeManifest(source) {
  const result = structuredClone(source);
  result.scripts = { postinstall: 'node scripts/fix-node-pty.js' };
  return result;
}

export async function initialize(p, runtime, { setupLocal = false, verifyService } = {}) {
  await noSymlink(p.serviceFile);
  if (verifyService) await verifyService(p);
  if (await exists(p.root)) await assertOwned(p);
  for (const target of [p.config, p.env, p.service, p.logs]) await noSymlink(target);
  await fs.mkdir(p.root, { recursive: true, mode: 0o700 });
  if (!await exists(path.join(p.root, '.managed.json'))) {
    await fs.writeFile(path.join(p.root, '.managed.json'), JSON.stringify({ owner: OWNER, home: p.home }), { flag: 'wx', mode: 0o600 });
  }
  for (const dir of [p.bin, p.releases, p.backups, p.run, p.config, p.logs, path.dirname(p.serviceFile)]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  if (!await exists(p.env)) {
    await fs.writeFile(p.env, `# Loaded by CloudCLI; values are literal, not shell expressions.\nHOST=${setupLocal ? '127.0.0.1' : '0.0.0.0'}\nSERVER_PORT=3001\n`, { flag: 'wx', mode: 0o600 });
  }
  if (!await exists(p.service)) {
    await fs.writeFile(p.service, `${JSON.stringify(runtime, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  await readConfig(p);
}

export async function readConfig(p) {
  await noSymlink(p.env);
  await noSymlink(p.service);
  const environment = {};
  for (const line of (await fs.readFile(p.env, 'utf8')).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index < 1) throw new Error('Invalid server.env line: expected KEY=value');
    const key = trimmed.slice(0, index);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid environment key');
    // Match server/load-env.ts: no shell expansion and no quote removal.
    environment[key] = trimmed.slice(index + 1).trim();
  }
  const portText = environment.SERVER_PORT || '3001';
  if (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new Error('SERVER_PORT must be 1..65535');
  const database = environment.DATABASE_PATH || path.join(p.home, '.cloudcli/auth.db');
  if (!path.isAbsolute(database)) throw new Error('DATABASE_PATH must be absolute; ~ and $HOME are not expanded');
  const host = environment.HOST || '0.0.0.0';
  if (!['0.0.0.0', '127.0.0.1', '::', '::1'].includes(host)) {
    throw new Error('HOST must be 0.0.0.0, 127.0.0.1, :: or ::1');
  }
  const runtime = JSON.parse(await fs.readFile(p.service, 'utf8'));
  if (!path.isAbsolute(runtime.node || '') || !/^v\d+\.\d+\.\d+/.test(runtime.nodeVersion || '') || typeof runtime.path !== 'string') {
    throw new Error('Invalid service.json: absolute node, nodeVersion and path are required');
  }
  return { environment, runtime, database, host, port: Number(portText) };
}

export async function resolveRelease(p, name = 'current') {
  if (!['current', 'previous'].includes(name)) throw new Error('Invalid release link');
  const link = path.join(p.root, name);
  if (!await exists(link)) return null;
  if (!(await fs.lstat(link)).isSymbolicLink()) throw new Error(`Not a release symlink: ${link}`);
  const release = await fs.realpath(link);
  if (path.dirname(release) !== await fs.realpath(p.releases)) throw new Error('Release is outside managed releases');
  return release;
}

export async function selectRelease(p, name, release) {
  if (!['current', 'previous'].includes(name)) throw new Error('Invalid release link');
  const target = await fs.realpath(release);
  if (path.dirname(target) !== await fs.realpath(p.releases)) throw new Error('Release is outside managed releases');
  await resolveRelease(p, name);
  const temp = path.join(p.root, `.${name}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.symlink(path.relative(await fs.realpath(p.root), target), temp);
    await fs.rename(temp, path.join(p.root, name));
  } finally { await fs.rm(temp, { force: true }); }
}

export async function withLock(p, action, { name = 'operation.lock', lockedMessage } = {}) {
  await assertOwned(p);
  const lock = path.join(p.run, name);
  try { await fs.mkdir(lock, { mode: 0o700 }); } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(lockedMessage
        ? lockedMessage(lock)
        : `Deployment is locked: ${lock}. Check the owner.json PID before removing a stale lock.`);
    }
    throw error;
  }
  try {
    await writeFileAtomic(
      path.join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    return await action();
  } finally { await fs.rm(lock, { recursive: true, force: true }); }
}
