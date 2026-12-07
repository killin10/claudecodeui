import fs from 'node:fs/promises';
import path from 'node:path';
import { assertOwned, exists } from './layout.mjs';
import { latestDeployment, writeStatus } from './deployment-state.mjs';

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

async function submitLocked(p, source, { statusFields, launch, formatSubmitted }) {
  const previous = await latestDeployment(p);
  if (previous && !['succeeded', 'failed'].includes(previous.state)) {
    throw new Error(`Deployment already pending or requires inspection: ${previous.directory}/status.json (${previous.state}). Do not resubmit.`);
  }
  if (await exists(path.join(p.run, 'operation.lock'))) {
    throw new Error('Another service operation is locked; inspect operation.lock before deploying.');
  }
  const directory = await fs.mkdtemp(path.join(p.logs, 'deploy-'));
  const fields = statusFields(directory);
  await writeStatus(directory, { state: 'queued', ...fields, source, at: new Date().toISOString() });
  const latest = path.join(p.run, 'deployment-latest');
  const nextLatest = `${latest}.${process.pid}.next`;
  await fs.writeFile(nextLatest, directory, { mode: 0o600 });
  await fs.rename(nextLatest, latest);
  const worker = path.join(source, 'scripts/deploy/background-worker.mjs');
  try {
    await launch({ directory, worker, ...fields });
  } catch (error) {
    // A timed-out or interrupted submission may still have started the worker.
    // Never overwrite status.json or permit automatic resubmission with an uncertain outcome.
    await fs.writeFile(path.join(directory, 'submission-error.txt'), error.stack || String(error), { mode: 0o600 });
    throw new Error(`Deployment submission could not be confirmed; inspect ${directory}/status.json and submission-error.txt before retrying.`, { cause: error });
  }
  console.log(formatSubmitted({ directory, ...fields }));
  return directory;
}

export async function submitBackgroundDeployment(p, source, handlers) {
  await assertOwned(p);
  // Separate from operation.lock: the worker must be able to acquire that lock
  // immediately, even before submission returns to the calling process.
  const lock = path.join(p.run, 'deployment-submit.lock');
  try {
    await fs.mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Deployment submission is locked: ${lock}`);
    throw error;
  }
  try {
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    return await submitLocked(p, source, handlers);
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}
