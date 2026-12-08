import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FORWARDED_DEPLOYMENT_ENV, submitBackgroundDeployment } from './background-submit.mjs';

const exec = promisify(execFile);
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const string = value => `<string>${xml(value)}</string>`;
// Exclude NODE_OPTIONS from launchd plists: caller shell loader/inspector flags can break detached Node jobs.
const forwardedEnvironment = ['PATH', ...FORWARDED_DEPLOYMENT_ENV.filter(key => key !== 'NODE_OPTIONS')];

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
      await fs.writeFile(plist, renderDeploymentPlist({ label, directory, node, worker, source, args, home: p.home, env: process.env }), { mode: 0o600 });
      await execute('/usr/bin/plutil', ['-lint', plist], { timeout: 10000 });
      await execute('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist], { timeout: 30000 });
    },
    formatSubmitted: ({ directory, label }) =>
      `Deployment submitted (not yet complete).\nStatus: ${directory}/status.json\nLog: ${directory}/deploy.log\nJob: gui/${process.getuid()}/${label}`,
  });
}
