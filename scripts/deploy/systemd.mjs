import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { exists, noSymlink, readConfig, writeFileAtomic } from './layout.mjs';
import { ensurePortFree, rotateLogs } from './service-health.mjs';
import { createManagedAdapter } from './managed-service.mjs';
import { FORWARDED_DEPLOYMENT_ENV, submitBackgroundDeployment } from './background-submit.mjs';

const UNIT = 'local.cloudcli.service';
const exec = promisify(execFile);

export function userBusEnvironment(env = process.env, uid = process.getuid()) {
  const directory = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return { ...env, XDG_RUNTIME_DIR: directory, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${directory}/bus` };
}

const systemctl = (args) => exec('/usr/bin/systemctl', ['--user', ...args], {
  encoding: 'utf8', env: userBusEnvironment(), timeout: 60000,
});

function unitPath(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('Service paths must not contain control characters');
  return value.replaceAll('%', '%%');
}

// systemd parses its own quoting and specifiers; this is not shell quoting.
export function unitQuote(value, { command = false } = {}) {
  const escaped = unitPath(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `"${command ? escaped.replaceAll('$', () => '$$') : escaped}"`;
}

export function renderUnit(p) {
  return `[Unit]
Description=CloudCLI local deployment
StartLimitIntervalSec=0

[Service]
Type=exec
ExecStart=/bin/sh ${unitQuote(path.join(p.bin, 'launch.sh'), { command: true })}
Restart=always
RestartSec=15
# Let the main process save interrupted sessions before killing remaining children.
KillMode=mixed
TimeoutStopSec=45
UMask=0077
StandardOutput=append:${unitPath(path.join(p.logs, 'stdout.log'))}
StandardError=append:${unitPath(path.join(p.logs, 'stderr.log'))}

[Install]
WantedBy=default.target
`;
}

export async function verifyUnit(p) {
  await noSymlink(p.unit);
  if (await exists(p.unit) && await fs.readFile(p.unit, 'utf8') !== renderUnit(p)) {
    throw new Error(`Systemd unit is not managed or was edited: ${p.unit}`);
  }
}

export { verifyUnit as verifyServiceFile };

export async function checkSystemdEnvironment(control = systemctl, execute = exec, uid = process.getuid(), arch = process.arch) {
  if (!['arm64', 'x64'].includes(arch)) throw new Error('Linux deployment requires a 64-bit OS and Node (arm64 or x64)');
  if (uid === 0) throw new Error('Run local deployment as a regular user, not root');
  await control(['show-environment']).catch(error => {
    throw new Error('Cannot contact the systemd user manager. Log in via SSH as the deployment user and enable linger with: sudo loginctl enable-linger "$USER"', { cause: error });
  });
  const result = await execute('/usr/bin/loginctl', ['show-user', String(uid), '--property=Linger', '--value'], { encoding: 'utf8', timeout: 10000 });
  if (result.stdout.trim() !== 'yes') {
    throw new Error('Enable boot startup before deploying: sudo loginctl enable-linger "$USER"');
  }
}

export { checkSystemdEnvironment as checkEnvironment };

function properties(output) {
  return Object.fromEntries(output.trim().split('\n').map(line => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
}

export async function jobStatus(p, control = systemctl) {
  await verifyUnit(p);
  let result;
  try {
    result = await control(['show', UNIT, '--property=LoadState,ActiveState,MainPID,FragmentPath,DropInPaths,NeedDaemonReload']);
  } catch (error) {
    if (properties(error.stdout || '').LoadState === 'not-found') return { loaded: false, pid: null };
    throw error;
  }
  const state = properties(result.stdout);
  if (state.LoadState === 'not-found') return { loaded: false, pid: null };
  if (state.LoadState !== 'loaded' || state.FragmentPath !== p.unit || state.DropInPaths) {
    throw new Error('Loaded local.cloudcli.service belongs to another installation or has overrides');
  }
  if (state.NeedDaemonReload === 'yes') throw new Error('Service definition changed: inspect it and run systemctl --user daemon-reload before retrying');
  const loaded = ['active', 'activating', 'deactivating', 'reloading'].includes(state.ActiveState);
  return { loaded, pid: Number(state.MainPID) || null };
}

export async function insideService(read) {
  const reader = typeof read === 'function' ? read : null;
  if (!reader && process.platform !== 'linux') return false;
  const cgroup = await (reader ? reader() : fs.readFile('/proc/self/cgroup', 'utf8'));
  return cgroup.split('\n').some(line => line.split('/').includes(UNIT));
}

export async function assertOutsideService(read) {
  if (await insideService(read)) {
    throw new Error('This command would stop its own service cgroup. Run it from SSH, or use npm run deploy:local -- --background to deploy from a CloudCLI session.');
  }
}

export async function createSystemdAdapter(p, control = systemctl, { readCgroup, checkPort = ensurePortFree } = {}) {
  const config = await readConfig(p);
  return createManagedAdapter(p, {
    status: () => jobStatus(p, control),
    async stop() {
      await assertOutsideService(readCgroup);
      const current = await jobStatus(p, control);
      if (!current.loaded && !current.pid) return;
      // systemctl waits for the entire stop job, including remaining children.
      await control(['stop', UNIT]);
      const after = await jobStatus(p, control);
      if (after.loaded || after.pid) throw new Error('Service has not stopped; refusing to modify its database');
    },
    async start() {
      await jobStatus(p, control);
      await checkPort(config.host, config.port);
      await verifyUnit(p);
      await rotateLogs(p);
      await writeFileAtomic(p.unit, renderUnit(p), { mode: 0o600 });
      await control(['daemon-reload']);
      // A previously absent unit can acquire global drop-ins when first loaded.
      await jobStatus(p, control);
      await control(['enable', '--now', UNIT]);
    },
  });
}

export { createSystemdAdapter as createServiceAdapter };

export async function enableService(_p, control = systemctl) {
  await control(['enable', UNIT]);
}

export async function disableService(p, control = systemctl) {
  const state = await jobStatus(p, control);
  if (!state.loaded && !await exists(p.unit)) return;
  await control(['disable', UNIT]);
}

export async function removeService(p, control = systemctl) {
  await verifyUnit(p);
  await fs.rm(p.unit, { force: true });
  await control(['daemon-reload']);
}

export async function shouldRunInBackground(_p, { background = false } = {}) {
  return background || await insideService();
}

export function sessionEnvironment(env = process.env, uid = process.getuid()) {
  const bus = userBusEnvironment(env, uid);
  return {
    LANG: 'C.UTF-8',
    XDG_RUNTIME_DIR: bus.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: bus.DBUS_SESSION_BUS_ADDRESS,
  };
}

export function defaultServicePath(p, nodePath) {
  return [...new Set([
    path.dirname(nodePath),
    '/usr/local/bin',
    path.join(p.home, '.local/bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ])].join(':');
}

export function backgroundArguments({ unit, directory, node, worker, source, args, env }) {
  // D-Bus values are literal (unlike unit files' % specifiers). ExecStart argv
  // still expands environment variables on systemd 252, so escape dollars.
  const literal = value => value.replaceAll('$', () => '$$');
  return [
    '--user', '--collect', `--unit=${unit}`, '--property=Type=exec', '--property=UMask=0077',
    `--property=StandardOutput=append:${directory}/deploy.log`,
    `--property=StandardError=append:${directory}/deploy.log`,
    '--setenv=PATH',
    // Forward selected variables by name so proxy credentials never enter argv/errors.
    ...FORWARDED_DEPLOYMENT_ENV.filter(key => env[key]).map(key => `--setenv=${key}`),
    '--', node, ...[worker, directory, source, ...args].map(literal),
  ];
}

export async function startBackgroundDeployment(p, source, node, args, execute = exec) {
  return submitBackgroundDeployment(p, source, {
    statusFields: directory => ({ unit: `cloudcli-deploy-${path.basename(directory).slice(7)}` }),
    launch: async ({ directory, worker, unit }) => {
      await execute('/usr/bin/systemd-run', backgroundArguments({ unit, directory, node, worker, source, args, env: process.env }), {
        encoding: 'utf8', env: { ...userBusEnvironment(), PATH: process.env.PATH || '/usr/bin:/bin' }, timeout: 30000,
      });
    },
    formatSubmitted: ({ directory, unit }) =>
      `Deployment submitted (not yet complete).\nStatus: ${path.join(directory, 'status.json')}\nLog: ${path.join(directory, 'deploy.log')}\nUnit: ${unit}.service`,
  });
}
