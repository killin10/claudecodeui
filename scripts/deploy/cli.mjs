import fs from 'node:fs/promises';
import path from 'node:path';
import { assertOwned, exists, inspectCliLink, inspectSkillLink, paths, readConfig, resolveRelease, runCommand, withLock } from './layout.mjs';
import {
  assertOutsideService,
  createServiceAdapter,
  disableService,
  enableService,
  jobStatus,
  removeService,
} from './service-manager.mjs';
import { localUrl } from './managed-service.mjs';
import { activate } from './activation.mjs';

const commands = ['status', 'start', 'stop', 'restart', 'enable', 'disable', 'logs', 'releases', 'rollback', 'uninstall'];

async function main() {
  const p = paths(process.argv[2]);
  const [command = 'status', argument] = process.argv.slice(3);
  if (!commands.includes(command)) throw new Error(`Commands: ${commands.join(', ')}`);
  await assertOwned(p);
  const config = await readConfig(p);
  if (command === 'logs') {
    const logs = ['stdout.log', 'stderr.log'].map(name => path.join(p.logs, name));
    for (const file of logs) {
      if (await exists(file) && !(await fs.lstat(file)).isFile()) throw new Error(`Not a regular log file: ${file}`);
      await fs.appendFile(file, '', { mode: 0o600 });
    }
    return runCommand('/usr/bin/tail', ['-n', '100', '-F', ...logs]);
  }
  if (command === 'releases') {
    for (const entry of await fs.readdir(p.releases, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(p.releases, entry.name, 'release.json');
      if (await exists(file)) console.log(await fs.readFile(file, 'utf8'));
    }
    return;
  }
  if (command === 'status') {
    const state = await jobStatus(p);
    const release = await resolveRelease(p);
    let health;
    try { health = await (await fetch(`${localUrl(config)}/health`, { signal: AbortSignal.timeout(2000) })).json(); }
    catch { health = { status: 'unavailable' }; }
    console.log(JSON.stringify({ ...state, listen: `${config.host}:${config.port}`, current: release, previous: await resolveRelease(p, 'previous'), runtime: config.runtime, health, config: p.config, logs: p.logs }, null, 2));
    return;
  }
  await assertOutsideService(p);
  await withLock(p, async () => {
    const current = await resolveRelease(p);
    const adapter = await createServiceAdapter(p);
    if (command === 'uninstall') {
      if (argument !== '--yes') throw new Error('Check any custom Skill links you installed first, then use uninstall --yes. Configuration, logs, backups and ~/.cloudcli data are retained.');
      await adapter.stop();
      await disableService(p);
      await removeService(p);
      await resolveRelease(p, 'previous');
      for (const name of ['current', 'previous']) await fs.rm(path.join(p.root, name), { force: true });
      const cliLink = await inspectCliLink(p);
      if (cliLink.owned) await fs.rm(cliLink.file);
      try {
        const skillLink = await inspectSkillLink(p);
        if (skillLink.owned) await fs.rm(skillLink.file);
      } catch (error) {
        console.warn(`[cloudcli] Could not clean up Skill link at ${p.skillLink}: ${error.message}. Check it manually.`);
      }
      for (const dir of [p.bin, p.releases]) await fs.rm(dir, { recursive: true, force: true });
      console.log('Service and releases removed. Configuration, logs, backups and application data retained. Check for dangling Skill links you installed manually.');
      return;
    }
    if (command === 'stop' || command === 'disable') {
      await adapter.stop();
      if (command === 'disable') await disableService(p);
      console.log(command === 'disable' ? 'Stopped; automatic startup disabled.' : 'Stopped. Use disable to turn off automatic startup.');
      return;
    }
    if (command === 'rollback') {
      if (argument && !/^[A-Za-z0-9._-]+$/.test(argument)) throw new Error('Expected a release ID, not a path');
      const target = argument ? path.join(p.releases, argument) : await resolveRelease(p, 'previous');
      if (!target) throw new Error('No previous release');
      const resolved = await fs.realpath(target);
      if (path.dirname(resolved) !== await fs.realpath(p.releases)) throw new Error('Rollback target is outside managed releases');
      const skill = await fs.lstat(path.join(resolved, 'skills/cloudcli/SKILL.md')).catch(() => null);
      if (!skill?.isFile() || !skill.size) {
        console.warn('Target Skill unavailable. Existing Skill links will work again with a release that includes it.');
      }
      await activate(p, resolved, adapter, { rollback: true });
      console.log(`Rolled back to ${resolved}`);
      return;
    }
    if (!current) throw new Error('No installed release. Run npm run deploy:local first.');
    await adapter.preflight(current);
    if (command === 'restart') await adapter.stop();
    if (!(await jobStatus(p)).loaded) await adapter.start();
    await enableService(p);
    await adapter.check(current);
    console.log(`Running ${current} at ${config.host}:${config.port}`);
  });
}

try { await main(); } catch (error) {
  console.error(`[cloudcli] ${error.message}`);
  process.exitCode = 1;
}
