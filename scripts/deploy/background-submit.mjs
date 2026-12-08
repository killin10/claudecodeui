import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, withLock, writeFileAtomic } from './layout.mjs';

export const FORWARDED_DEPLOYMENT_ENV = [
  'SSH_AUTH_SOCK',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
];

const MAX_TERMINAL_DEPLOY_LOGS = 10;

export async function writeStatus(directory, data) {
  await writeFileAtomic(path.join(directory, 'status.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
}

export async function latestDeployment(p) {
  let directory;
  try {
    directory = (await fs.readFile(path.join(p.run, 'deployment-latest'), 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (path.dirname(directory) !== p.logs || !path.basename(directory).startsWith('deploy-')) {
    throw new Error('Invalid deployment record directory');
  }
  const status = JSON.parse(await fs.readFile(path.join(directory, 'status.json'), 'utf8'));
  return { ...status, directory, log: path.join(directory, 'deploy.log') };
}

// Only the child of a worker holding its permanent execution claim may bypass
// background submission. Do not inherit an arbitrary boolean environment flag.
export async function isDeploymentWorker(env = process.env, parentPid = process.ppid) {
  if (!env.CLOUDCLI_DEPLOY_WORKER) return false;
  const directory = env.CLOUDCLI_DEPLOY_WORKER;
  const claim = JSON.parse(await fs.readFile(path.join(directory, 'started.json'), 'utf8'));
  const status = JSON.parse(await fs.readFile(path.join(directory, 'status.json'), 'utf8'));
  if (claim.pid !== parentPid || status.pid !== parentPid || status.state !== 'running') {
    throw new Error('Invalid deployment worker claim');
  }
  return true;
}

async function pruneOldDeploymentLogs(p, keepDirectory) {
  try {
    const entries = await fs.readdir(p.logs, { withFileTypes: true });
    const terminal = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('deploy-')) continue;
      const dir = path.join(p.logs, entry.name);
      if (dir === keepDirectory) continue;
      try {
        const status = JSON.parse(await fs.readFile(path.join(dir, 'status.json'), 'utf8'));
        if (['succeeded', 'failed'].includes(status.state)) {
          terminal.push({ dir, at: status.finishedAt || status.at || '' });
        }
      } catch {
        // Keep unreadable or incomplete directories for operator inspection.
      }
    }
    terminal.sort((a, b) => b.at.localeCompare(a.at));
    for (const { dir } of terminal.slice(MAX_TERMINAL_DEPLOY_LOGS)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Log pruning is best-effort and must never fail a submission.
  }
}

async function submitLocked(p, source, { statusFields, launch, formatSubmitted, cleanupPrevious }) {
  const previous = await latestDeployment(p);
  if (previous && !['succeeded', 'failed'].includes(previous.state)) {
    throw new Error(`Deployment already pending or requires inspection: ${previous.directory}/status.json (${previous.state}). Do not resubmit.`);
  }
  if (await exists(path.join(p.run, 'operation.lock'))) {
    throw new Error('Another service operation is locked; inspect operation.lock before deploying.');
  }
  if (previous && cleanupPrevious) {
    await cleanupPrevious(previous).catch(() => {});
  }
  const directory = await fs.mkdtemp(path.join(p.logs, 'deploy-'));
  const fields = statusFields(directory);
  await writeStatus(directory, { state: 'queued', ...fields, source, at: new Date().toISOString() });
  await writeFileAtomic(path.join(p.run, 'deployment-latest'), directory, { mode: 0o600 });
  const worker = path.join(source, 'scripts/deploy/background-worker.mjs');
  try {
    await launch({ directory, worker, ...fields });
  } catch (error) {
    // A timed-out or interrupted submission may still have started the worker.
    // Never overwrite status.json or permit automatic resubmission with an uncertain outcome.
    await writeFileAtomic(path.join(directory, 'submission-error.txt'), error.stack || String(error), { mode: 0o600 });
    throw new Error(`Deployment submission could not be confirmed; inspect ${directory}/status.json and submission-error.txt before retrying.`, { cause: error });
  }
  await pruneOldDeploymentLogs(p, directory);
  console.log(formatSubmitted({ directory, ...fields }));
  return directory;
}

export async function submitBackgroundDeployment(p, source, handlers) {
  // Separate from operation.lock: the worker must be able to acquire that lock
  // immediately, even before submission returns to the calling process.
  return withLock(p, () => submitLocked(p, source, handlers), {
    name: 'deployment-submit.lock',
    lockedMessage: lock => `Deployment submission is locked: ${lock}`,
  });
}
