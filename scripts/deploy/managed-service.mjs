import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertOwned, exists, noSymlink, readConfig } from './layout.mjs';

const exec = promisify(execFile);

export async function ensurePortFree(host, port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => reject(new Error(`Port ${host}:${port} is occupied or unavailable: ${error.message}`)));
    server.listen(port, host, () => server.close(error => error ? reject(error) : resolve()));
  });
}

/** Uses the release's native dependency, without importing any application bootstrap. */
export async function databaseState(release, node, file, backup = null) {
  if (!await exists(file)) return { schema: null, hasUsers: false };
  const { stdout } = await exec(node, ['--input-type=commonjs', '-e', `
    const crypto = require('node:crypto');
    const Database = require('better-sqlite3');
    const db = new Database(process.argv[1], { readonly: true, fileMustExist: true });
    (async () => {
      try {
        const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
        const version = db.pragma('user_version', { simple: true });
        const hasUsers = schema.some(row => row.name === 'users' && row.type === 'table') && !!db.prepare('SELECT 1 FROM users LIMIT 1').get();
        if (process.argv[2]) await db.backup(process.argv[2]);
        console.log(JSON.stringify({ schema: crypto.createHash('sha256').update(JSON.stringify({schema, version})).digest('hex'), hasUsers }));
      } finally { db.close(); }
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `, file, ...(backup ? [backup] : [])], { cwd: release, timeout: 30000, encoding: 'utf8' });
  return JSON.parse(stdout);
}

export async function checkHttp(base, version) {
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
  if (!health.ok) throw new Error(`Health returned HTTP ${health.status}`);
  const body = await health.json();
  if (body.status !== 'ok' || body.version !== version) throw new Error('Health/version does not match installed release');
  const page = await fetch(`${base}/`, { signal: AbortSignal.timeout(3000) });
  const html = await page.text();
  const asset = html.match(/<script\b[^>]*\bsrc="(\/assets\/[^"?]+\.js)"/)?.[1];
  if (!page.ok || !asset) throw new Error('Frontend entrypoint is unavailable');
  const response = await fetch(`${base}${asset}`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok || !response.headers.get('content-type')?.includes('javascript')) throw new Error('Frontend asset is unavailable');
  await response.arrayBuffer();
}

export function localUrl(config) {
  return `http://${config.host.includes(':') ? '[::1]' : '127.0.0.1'}:${config.port}`;
}

export async function rotateLogs(p) {
  for (const name of ['stdout.log', 'stderr.log']) {
    const file = path.join(p.logs, name);
    if (!await exists(file)) continue;
    if (!(await fs.lstat(file)).isFile()) throw new Error(`Not a regular log file: ${file}`);
    if ((await fs.stat(file)).size < 10 * 1024 * 1024) continue;
    await fs.rm(`${file}.3`, { force: true });
    for (let index = 2; index >= 1; index--) {
      if (await exists(`${file}.${index}`)) await fs.rename(`${file}.${index}`, `${file}.${index + 1}`);
    }
    await fs.rename(file, `${file}.1`);
  }
}

function backupName(date) {
  return `${date.toISOString().replaceAll(/[:.]/g, '-')}-auth.db`;
}

function isBackupName(name) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z-auth\.db$/.exec(name);
  if (!match) return false;
  const date = new Date(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
  return Number.isFinite(date.getTime()) && backupName(date) === name;
}

async function pruneBackups(p, database, latest, keep = 10) {
  const dir = await fs.realpath(p.backups);
  const live = await fs.realpath(database);
  const previous = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !isBackupName(entry.name)) continue;
    if (entry.name === latest || path.join(dir, entry.name) === live) continue;
    previous.push(entry.name);
  }
  // Reserve one slot for this recovery point even if the system clock went backwards.
  const excess = previous.length + 1 - keep;
  if (excess <= 0) return;
  for (const name of previous.sort().slice(0, excess)) {
    await noSymlink(p.root);
    await noSymlink(p.backups);
    const file = path.join(p.backups, name);
    if ((await fs.lstat(file)).isFile()) await fs.unlink(file);
  }
}

function requireRelease(release) {
  if (!release) throw new Error('Release path is required');
  return release;
}

export async function createManagedAdapter(p, createController) {
  await assertOwned(p);
  const config = await readConfig(p);
  const controller = typeof createController === 'function' ? createController(config) : createController;
  const { runtime } = config;
  const metadata = (release) => fs.readFile(path.join(requireRelease(release), 'release.json'), 'utf8').then(JSON.parse);
  const state = (release) => databaseState(requireRelease(release), runtime.node, config.database);
  return {
    ...controller,
    async preflight(release) {
      const target = requireRelease(release);
      const currentJob = await controller.status();
      const version = (await exec(runtime.node, ['--version'], { encoding: 'utf8' })).stdout.trim();
      if (version !== runtime.nodeVersion || version !== (await metadata(target)).nodeVersion) {
        throw new Error('Node version mismatch: re-deploy with configured runtime');
      }
      const db = await state(target);
      if (!db.hasUsers && !['127.0.0.1', '::1'].includes(config.host)) {
        throw new Error('Account setup is required. Set HOST=127.0.0.1 in server.env, initialize your account locally, then set HOST=0.0.0.0 and restart.');
      }
      if (!currentJob.loaded) await ensurePortFree(config.host, config.port);
    },
    async check(expectedRelease) {
      const target = requireRelease(expectedRelease);
      const expected = await metadata(target);
      const deadline = Date.now() + 60000;
      let lastError;
      do {
        try {
          const current = await controller.status();
          const marker = JSON.parse(await fs.readFile(path.join(p.home, '.cloudcli/local-server.json'), 'utf8'));
          if (!current.pid || marker.pid !== current.pid || marker.appRoot !== target) {
            throw new Error('Server marker does not match service PID/release');
          }
          await checkHttp(localUrl(config), expected.version);
          return;
        } catch (error) { lastError = error; }
        await delay(300);
      } while (Date.now() < deadline);
      throw new Error(`Readiness timed out: ${lastError?.message}. See ${p.logs}`);
    },
    async schema(release) { return (await state(release)).schema; },
    async backup(release) {
      const target = requireRelease(release);
      if (!await exists(config.database)) return null;
      await assertOwned(p);
      const name = backupName(new Date());
      const destination = path.join(p.backups, name);
      if (await exists(destination)) throw new Error(`Backup already exists: ${destination}`);
      await databaseState(target, runtime.node, config.database, destination);
      await assertOwned(p);
      if (!(await fs.lstat(destination)).isFile()) throw new Error(`Not a regular backup: ${destination}`);
      await fs.chmod(destination, 0o600);
      try {
        await pruneBackups(p, config.database, name);
      } catch (error) {
        console.warn(`[deploy] Could not prune old database backups: ${error.message}`);
      }
      return destination;
    },
  };
}
