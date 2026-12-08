import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ensurePortFree, rotateLogs } from './service-health.mjs';
import { exists, LABEL, noSymlink, readConfig, writeFileAtomic } from './layout.mjs';
import { createManagedAdapter } from './managed-service.mjs';
import { FORWARDED_DEPLOYMENT_ENV, submitBackgroundDeployment } from './background-submit.mjs';

const exec = promisify(execFile);
const domain = () => `gui/${process.getuid()}`;
const job = () => `${domain()}/${LABEL}`;
const launchctl = (args) => exec('/bin/launchctl', args, { encoding: 'utf8' });

// Exclude NODE_OPTIONS from launchd plists: caller shell loader/inspector flags can break detached Node jobs.
const forwardedDeploymentEnvironment = ['PATH', ...FORWARDED_DEPLOYMENT_ENV.filter(key => key !== 'NODE_OPTIONS')];

export function escapeXml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

const xmlString = value => `<string>${escapeXml(value)}</string>`;

function renderPlistBody(p, { includeManagedEnv = true } = {}) {
  const managedEnv = includeManagedEnv
    ? `\n  <key>EnvironmentVariables</key><dict><key>CLOUDCLI_MANAGED_SERVICE</key>${xmlString(LABEL)}</dict>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${xmlString(LABEL)}
  <key>ProgramArguments</key><array><string>/bin/sh</string>${xmlString(path.join(p.bin, 'launch.sh'))}</array>${managedEnv}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key>${xmlString(path.join(p.logs, 'stdout.log'))}
  <key>StandardErrorPath</key>${xmlString(path.join(p.logs, 'stderr.log'))}
</dict></plist>
`;
}

export function renderPlist(p) {
  return renderPlistBody(p, { includeManagedEnv: true });
}

export async function verifyPlist(p) {
  await noSymlink(p.plist);
  if (!await exists(p.plist)) return;
  const content = await fs.readFile(p.plist, 'utf8');
  if (content !== renderPlist(p) && content !== renderPlistBody(p, { includeManagedEnv: false })) {
    throw new Error(`LaunchAgent is not managed or was edited: ${p.plist}`);
  }
}

export { verifyPlist as verifyServiceFile };

export async function checkEnvironment() {}

export async function jobStatus(p, control = launchctl) {
  await verifyPlist(p);
  let output;
  try { output = (await control(['print', job()])).stdout; } catch (error) {
    if (`${error.stderr}`.includes('Could not find service')) return { loaded: false, pid: null };
    throw error;
  }
  if (!output.includes(path.join(p.bin, 'launch.sh'))) throw new Error('Loaded local.cloudcli belongs to another installation');
  const pid = Number(output.match(/\bpid = (\d+)/)?.[1]) || null;
  return { loaded: true, pid };
}

async function readParentPid(pid) {
  try {
    const { stdout } = await exec('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    const parent = Number(stdout.trim());
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  } catch {
    return null;
  }
}

export async function insideService(p, {
  control = launchctl,
  env = process.env,
  pid = process.pid,
  getParentPid = readParentPid,
  status,
} = {}) {
  if (env.XPC_SERVICE_NAME === LABEL || env.CLOUDCLI_MANAGED_SERVICE === LABEL) return true;
  if (!p) return false;
  let resolvedStatus = status;
  if (!resolvedStatus) {
    if (control === launchctl && process.platform !== 'darwin') return false;
    try {
      resolvedStatus = await jobStatus(p, control);
    } catch {
      return false;
    }
  }
  if (!resolvedStatus.loaded || !resolvedStatus.pid) return false;
  let current = pid;
  const visited = new Set();
  while (current && current > 1 && !visited.has(current)) {
    if (current === resolvedStatus.pid) return true;
    visited.add(current);
    current = await getParentPid(current);
  }
  return false;
}

export async function assertOutsideService(p, options) {
  if (await insideService(p, options)) {
    throw new Error('This command would stop its own launchd service. Run it from an external terminal, or use npm run deploy:local to deploy from a CloudCLI session.');
  }
}

function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function createLaunchdAdapter(p, control = launchctl, options = {}) {
  const {
    lintPlist = file => exec('/usr/bin/plutil', ['-lint', file]),
    isProcessAlive = defaultProcessAlive,
    pollIntervalMs = 100,
    stopTimeoutMs = 35000,
    env = process.env,
    pid = process.pid,
    getParentPid = readParentPid,
    checkPort = ensurePortFree,
  } = options;
  const config = await readConfig(p);
  return createManagedAdapter(p, {
    status: () => jobStatus(p, control),
    async stop() {
      const current = await jobStatus(p, control);
      await assertOutsideService(p, { control, env, pid, getParentPid, status: current });
      if (!current.loaded) return;
      await control(['bootout', job()]);
      if (current.pid) {
        const deadline = Date.now() + stopTimeoutMs;
        while (await isProcessAlive(current.pid)) {
          if (Date.now() >= deadline) {
            throw new Error(`Owned service PID ${current.pid} did not exit; refusing to modify its database`);
          }
          await delay(pollIntervalMs);
        }
      }
    },
    async start() {
      await checkPort(config.host, config.port);
      await verifyPlist(p);
      await rotateLogs(p);
      await writeFileAtomic(p.plist, renderPlist(p), { mode: 0o600 });
      await lintPlist(p.plist);
      await control(['enable', job()]);
      await control(['bootstrap', domain(), p.plist]);
    },
  });
}

export { createLaunchdAdapter as createServiceAdapter };

export async function enableService(_p, control = launchctl) { await control(['enable', job()]); }

export async function disableService(_p, control = launchctl) { await control(['disable', job()]); }

export async function removeService(p) {
  await verifyPlist(p);
  await fs.rm(p.plist, { force: true });
}

export async function shouldRunInBackground() { return true; }

export function sessionEnvironment(env = process.env) {
  return {
    LANG: 'en_US.UTF-8',
    ...(env.CLOUDCLI_MANAGED_SERVICE === LABEL || env.XPC_SERVICE_NAME === LABEL
      ? { CLOUDCLI_MANAGED_SERVICE: LABEL }
      : {}),
  };
}

export function defaultServicePath(p, nodePath) {
  return [...new Set([
    path.dirname(nodePath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(p.home, '.local/bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ])].join(':');
}

export function renderDeploymentPlist({ label, directory, node, worker, source, args, home, env }) {
  const environment = { HOME: home, ...Object.fromEntries(forwardedDeploymentEnvironment.filter(key => env[key]).map(key => [key, env[key]])) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${xmlString(label)}
  <key>ProgramArguments</key><array>${[node, worker, directory, source, ...args].map(xmlString).join('')}</array>
  <key>WorkingDirectory</key>${xmlString(source)}
  <key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${key}</key>${xmlString(value)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key>${xmlString(path.join(directory, 'deploy.log'))}
  <key>StandardErrorPath</key>${xmlString(path.join(directory, 'deploy.log'))}
</dict></plist>
`;
}

export async function startLaunchdDeployment(p, source, node, args, execute = exec) {
  return submitBackgroundDeployment(p, source, {
    statusFields: directory => ({ label: `local.cloudcli.deploy-${path.basename(directory).slice(7)}` }),
    cleanupPrevious: async (previous) => {
      // Unload the prior terminal one-shot job so gui/<uid> does not accumulate dead deploy labels.
      if (previous.label) {
        await execute('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${previous.label}`], { timeout: 10000 });
      }
    },
    launch: async ({ directory, worker, label }) => {
      const plist = path.join(directory, 'job.plist');
      await writeFileAtomic(plist, renderDeploymentPlist({ label, directory, node, worker, source, args, home: p.home, env: process.env }), { mode: 0o600 });
      await execute('/usr/bin/plutil', ['-lint', plist], { timeout: 10000 });
      await execute('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], { timeout: 30000 });
    },
    formatSubmitted: ({ directory, label }) =>
      `Deployment submitted (not yet complete).\nStatus: ${directory}/status.json\nLog: ${directory}/deploy.log\nJob: gui/${process.getuid()}/${label}`,
  });
}

export { startLaunchdDeployment as startBackgroundDeployment };
