import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertOwned, exists, inspectCliLink, paths, readConfig, resolveRelease, writeFileAtomic } from './layout.mjs';
import { sessionEnvironment } from './service-manager.mjs';

export const INSTALLED_LAUNCHERS = [
  ['cloudcli-service', 'cli.mjs'],
  ['launch.sh', 'runtime.mjs'],
  ['cloudcli', 'cloudcli.mjs'],
];

export const INSTALLED_RUNTIME_SCRIPTS = [
  'activation.mjs',
  'background-submit.mjs',
  'cli.mjs',
  'cloudcli.mjs',
  'launchd.mjs',
  'layout.mjs',
  'managed-service.mjs',
  'runtime.mjs',
  'service-health.mjs',
  'service-manager.mjs',
  'systemd.mjs',
];

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
export function shellLauncher(node, script, home) {
  return `#!/bin/sh\nset -eu\nexec ${quote(node)} ${quote(script)} ${quote(home)} "$@"\n`;
}

export async function installCommands(p, source) {
  await checkCliLink(p);
  const { runtime } = await readConfig(p);
  for (const name of INSTALLED_RUNTIME_SCRIPTS) {
    const destination = path.join(p.bin, name);
    await writeFileAtomic(destination, await fs.readFile(path.join(source, name)));
  }
  for (const [name, script] of INSTALLED_LAUNCHERS) {
    await writeFileAtomic(
      path.join(p.bin, name),
      shellLauncher(runtime.node, path.join(p.bin, script), p.home),
      { mode: 0o700 },
    );
  }
  await installCliLink(p);
}

export async function launch(p) {
  await assertOwned(p);
  const activationFile = path.join(p.run, 'activation.json');
  if (await exists(activationFile) && JSON.parse(await fs.readFile(activationFile, 'utf8')).state === 'manual-recovery-required') {
    throw new Error(`Service requires manual database recovery; inspect ${activationFile} before restarting.`);
  }
  const { environment, runtime, host, port, database } = await readConfig(p);
  const release = await resolveRelease(p);
  if (!release) throw new Error('No active release. Run the deployment command first.');
  const metadata = JSON.parse(await fs.readFile(path.join(release, 'release.json'), 'utf8'));
  if (process.version !== runtime.nodeVersion || process.version !== metadata.nodeVersion) {
    throw new Error(`Node version mismatch: running ${process.version}, configured ${runtime.nodeVersion}, release ${metadata.nodeVersion}. Re-deploy with the selected runtime.`);
  }
  if (await fs.realpath(process.execPath) !== await fs.realpath(runtime.node)) throw new Error('Node executable does not match service.json');
  const platformEnv = sessionEnvironment(p);
  const env = {
    HOME: p.home, PATH: runtime.path,
    USER: path.basename(p.home), LOGNAME: path.basename(p.home),
    TMPDIR: process.env.TMPDIR || '/tmp',
    // Keep access to the login session's SSH agent, not arbitrary terminal secrets.
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
    ...platformEnv,
    ...environment, HOST: host, SERVER_PORT: String(port), DATABASE_PATH: database,
  };
  // Do not permit server.env to move the process away from its configured user/runtime.
  env.HOME = p.home;
  env.PATH = runtime.path;
  if (platformEnv.CLOUDCLI_MANAGED_SERVICE) {
    env.CLOUDCLI_MANAGED_SERVICE = platformEnv.CLOUDCLI_MANAGED_SERVICE;
  }
  env.CLOUDCLI_BROWSER_USE_MCP_COMMAND = p.cliLink;
  process.chdir(release);
  process.execve(runtime.node, [runtime.node, path.join(release, 'dist-server/server/index.js')], env);
}

async function checkCliLink(p) {
  const link = await inspectCliLink(p);
  if (link.exists && !link.owned) throw new Error(`Refusing to overwrite existing command: ${link.file}`);
  return link;
}

async function installCliLink(p) {
  const link = await checkCliLink(p);
  await fs.mkdir(path.dirname(link.file), { recursive: true });
  if (!link.exists) await fs.symlink(link.target, link.file);
}

if (process.argv[1] && path.basename(process.argv[1]) === 'runtime.mjs') {
  const [entry, self] = await Promise.all([
    fs.realpath(process.argv[1]).catch(() => null),
    fs.realpath(fileURLToPath(import.meta.url)).catch(() => null),
  ]);
  if (entry && entry === self) {
    try {
      await launch(paths(process.argv[2]));
    } catch (error) {
      console.error(`[cloudcli] ${error.message}`);
      process.exitCode = 1;
    }
  }
}
