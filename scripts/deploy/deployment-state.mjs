import fs from 'node:fs/promises';
import path from 'node:path';

export async function writeStatus(directory, data) {
  const file = path.join(directory, 'status.json');
  const temporary = `${file}.${process.pid}.next`;
  await fs.writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(temporary, file);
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
// macOS background submission. Do not inherit an arbitrary boolean environment flag.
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
