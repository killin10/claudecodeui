import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnProcess } from './layout.mjs';
import { writeStatus } from './background-submit.mjs';

const [directory, source, ...args] = process.argv.slice(2);
const startedAt = new Date().toISOString();
let initial = {};
try {
  initial = JSON.parse(await fs.readFile(path.join(directory, 'status.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
try {
  await fs.writeFile(path.join(directory, 'started.json'), JSON.stringify({ pid: process.pid, startedAt }), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('Deployment task already claimed; refusing to execute it again.');
  process.exit(1);
}
async function record(data) {
  await writeStatus(directory, { ...initial, source, startedAt, ...data });
}

await record({ state: 'running', pid: process.pid });
try {
  const result = await spawnProcess(process.execPath, [path.join(source, 'scripts/deploy/deploy.mjs'), ...args], {
    cwd: source,
    env: { ...process.env, CLOUDCLI_DEPLOY_WORKER: directory },
  });
  await record({ state: result.code === 0 ? 'succeeded' : 'failed', ...result, finishedAt: new Date().toISOString() });
  process.exitCode = result.code === 0 ? 0 : 1;
} catch (error) {
  await record({ state: 'failed', error: error.message, finishedAt: new Date().toISOString() });
  process.exitCode = 1;
}
