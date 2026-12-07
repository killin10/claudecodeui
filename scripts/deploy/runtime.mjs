import fs from 'node:fs/promises';
import path from 'node:path';
import { userBusEnvironment } from './systemd.mjs';
import { assertOwned, exists, readConfig, resolveRelease } from './layout.mjs';

const INSTALLED_RUNTIME_SCRIPTS = [
  'activation.mjs',
  'cli.mjs',
  'cloudcli.mjs',
  'launch.mjs',
  'launchd.mjs',
  'layout.mjs',
  'managed-service.mjs',
  'release.mjs',
  'runtime.mjs',
  'service-health.mjs',
  'service-manager.mjs',
  'systemd-unit.mjs',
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
    const temp = `${destination}.next`;
    await fs.copyFile(path.join(source, name), temp);
    await fs.rename(temp, destination);
  }
  for (const [name, script] of [['cloudcli-service', 'cli.mjs'], ['launch.sh', 'launch.mjs'], ['cloudcli', 'cloudcli.mjs']]) {
    const temp = path.join(p.bin, `${name}.next`);
    await fs.writeFile(temp, shellLauncher(runtime.node, path.join(p.bin, script), p.home), { mode: 0o700 });
    await fs.rename(temp, path.join(p.bin, name));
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
  const env = {
    HOME: p.home, PATH: runtime.path,
    USER: path.basename(p.home), LOGNAME: path.basename(p.home),
    LANG: p.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8', TMPDIR: process.env.TMPDIR || '/tmp',
    // Keep access to the login session's SSH agent, not arbitrary terminal secrets.
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
    ...(p.platform === 'linux' ? linuxSessionEnvironment() : {}),
    ...environment, HOST: host, SERVER_PORT: String(port), DATABASE_PATH: database,
  };
  // Do not permit server.env to move the process away from its configured user/runtime.
  env.HOME = p.home;
  env.PATH = runtime.path;
  env.CLOUDCLI_BROWSER_USE_MCP_COMMAND = path.join(p.home, '.local/bin/cloudcli');
  process.chdir(release);
  process.execve(runtime.node, [runtime.node, path.join(release, 'dist-server/server/index.js')], env);
}


async function checkCliLink(p) {
  const file = path.join(p.home, '.local/bin/cloudcli');
  if (!await exists(file)) return;
  const stat = await fs.lstat(file);
  if (!stat.isSymbolicLink() || path.resolve(path.dirname(file), await fs.readlink(file)) !== path.join(p.bin, 'cloudcli')) {
    throw new Error(`Refusing to overwrite existing command: ${file}`);
  }
}

async function installCliLink(p) {
  await checkCliLink(p);
  const directory = path.join(p.home, '.local/bin');
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'cloudcli');
  if (!await exists(file)) await fs.symlink(path.join(p.bin, 'cloudcli'), file);
}

function linuxSessionEnvironment() {
  const env = userBusEnvironment();
  return { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS };
}
