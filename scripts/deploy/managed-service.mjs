import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertOwned, exists, readConfig } from './layout.mjs';
import { checkHttp, databaseState, ensurePortFree, localUrl } from './service-health.mjs';

const exec = promisify(execFile);

function requireRelease(release) {
  if (!release) throw new Error('Release path is required');
  return release;
}

export async function createManagedAdapter(p, controller) {
  await assertOwned(p);
  const config = await readConfig(p);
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
      const destination = path.join(p.backups, `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-auth.db`);
      await databaseState(target, runtime.node, config.database, destination);
      await fs.chmod(destination, 0o600);
      return destination;
    },
  };
}
