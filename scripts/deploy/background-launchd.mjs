import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertOwned, exists } from './layout.mjs';
import { latestDeployment, writeStatus } from './deployment-state.mjs';

const exec = promisify(execFile);
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const string = value => `<string>${xml(value)}</string>`;
const forwardedEnvironment = ['PATH', 'SSH_AUTH_SOCK', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS'];

export function renderDeploymentPlist({ label, directory, node, worker, source, args, home, env }) {
  const environment = { HOME: home, ...Object.fromEntries(forwardedEnvironment.filter(key => env[key]).map(key => [key, env[key]])) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${string(label)}
  <key>ProgramArguments</key><array>${[node, worker, directory, source, ...args].map(string).join('')}</array>
  <key>WorkingDirectory</key>${string(source)}
  <key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${key}</key>${string(value)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key>${string(path.join(directory, 'deploy.log'))}
  <key>StandardErrorPath</key>${string(path.join(directory, 'deploy.log'))}
</dict></plist>
`;
}

async function submit(p, source, node, args, execute) {
  const previous = await latestDeployment(p);
  if (previous && !['succeeded', 'failed'].includes(previous.state)) {
    throw new Error(`Deployment already pending or requires inspection: ${previous.directory}/status.json (${previous.state}). Do not resubmit.`);
  }
  if (await exists(path.join(p.run, 'operation.lock'))) {
    throw new Error('Another service operation is locked; inspect operation.lock before deploying.');
  }
  const directory = await fs.mkdtemp(path.join(p.logs, 'deploy-'));
  const label = `local.cloudcli.deploy-${path.basename(directory).slice(7)}`;
  const status = { state: 'queued', label, source, at: new Date().toISOString() };
  await writeStatus(directory, status);
  const latest = path.join(p.run, 'deployment-latest');
  await fs.writeFile(`${latest}.next`, directory, { mode: 0o600 });
  await fs.rename(`${latest}.next`, latest);
  const plist = path.join(directory, 'job.plist');
  const worker = path.join(source, 'scripts/deploy/background-worker.mjs');
  await fs.writeFile(plist, renderDeploymentPlist({ label, directory, node, worker, source, args, home: p.home, env: process.env }), { mode: 0o600 });
  try {
    await execute('/usr/bin/plutil', ['-lint', plist], { timeout: 10000 });
    await execute('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], { timeout: 30000 });
  } catch (error) {
    // A timed-out bootstrap may still have started the worker. Never overwrite
    // its state or automatically resubmit an operation with an uncertain outcome.
    await fs.writeFile(path.join(directory, 'submission-error.txt'), error.stack || String(error), { mode: 0o600 });
    throw new Error(`Deployment submission could not be confirmed; inspect ${directory}/status.json and submission-error.txt before retrying.`, { cause: error });
  }
  console.log(`Deployment submitted (not yet complete).\nStatus: ${directory}/status.json\nLog: ${directory}/deploy.log\nJob: gui/${process.getuid()}/${label}`);
  return directory;
}

export async function startLaunchdDeployment(p, source, node, args, execute = exec) {
  await assertOwned(p);
  // Separate from operation.lock: the worker must be able to acquire that lock
  // immediately, even before bootstrap returns to the submitting process.
  const lock = path.join(p.run, 'deployment-submit.lock');
  try {
    await fs.mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Deployment submission is locked: ${lock}`);
    throw error;
  }
  try {
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    return await submit(p, source, node, args, execute);
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}
