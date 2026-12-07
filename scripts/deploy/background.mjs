import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FORWARDED_DEPLOYMENT_ENV, submitBackgroundDeployment } from './background-submit.mjs';
import { userBusEnvironment } from './systemd.mjs';

const exec = promisify(execFile);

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
