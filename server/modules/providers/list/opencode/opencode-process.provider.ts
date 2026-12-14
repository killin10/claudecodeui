import { execFile } from 'node:child_process';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const stateDirectory = () => path.join(os.homedir(), '.cloudcli', 'opencode-hosts');
type ManagedHost = { owner: number; port: number; instance: string };

function forget(file: string) {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[OpenCode] Cannot remove host record:', error);
  }
}

/** The server launcher records only non-secret identity fields, never argv, credentials or config. */
export function recordDarwinHost(pid: number, port: number, instance: string) {
  const root = stateDirectory();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, [pid, process.pid, port, instance].join('-'));
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  return () => forget(file);
}

/** Startup sweep: compare argv separately because Darwin ps -E appends the environment as flat text. */
export function darwinOrphanOwner(command: string, expanded: string, record: ManagedHost | undefined,
  alive: (pid: number) => boolean): number | null {
  const match = /^(?:\/\S+\/)?opencode serve --hostname=127\.0\.0\.1 --port=([1-9]\d{0,4})$/.exec(command);
  if (!match || Number(match[1]) > 65535 || !expanded.startsWith(command + ' ')) return null;
  const env = expanded.slice(command.length + 1);
  const owners = [...env.matchAll(/(?:^| )CLOUDCLI_OPENCODE_OWNER_PID=([^ ]+)/g)];
  if (owners.length !== 1 || !/^[1-9]\d*$/.test(owners[0][1])) return null;
  const owner = Number(owners[0][1]);
  if (owner <= 1 || owner > 0x7fffffff || owner === process.pid) return null;
  if (record) {
    if (record.owner !== owner || record.port !== Number(match[1])
      || !env.split(' ').includes('CLOUDCLI_OPENCODE_INSTANCE=' + record.instance)) return null;
  } else {
    // Pre-registry servers used the same random 24-byte password in both variables.
    // Never downgrade an instance-marked process to the historical check.
    const password = /(?:^| )OPENCODE_PASSWORD=([\w-]{32})(?= |$)/.exec(env)?.[1];
    if (!password || env.includes('CLOUDCLI_OPENCODE_INSTANCE=')
      || !env.split(' ').includes('OPENCODE_SERVER_PASSWORD=' + password)
      || !(' ' + env + ' ').includes(' HOME=' + os.homedir() + ' ')) return null;
  }
  return alive(owner) ? null : owner;
}

/** Runtime startup uses this only on macOS. Restrict legacy discovery to this user's reparented opencode binaries. */
export async function reapDarwinOpenCodeServers(alive: (pid: number) => boolean): Promise<number> {
  const root = stateDirectory();
  const records = new Map<number, ManagedHost>();
  for (const file of await readdir(root).catch(() => [] as string[])) {
    const match = /^(\d+)-(\d+)-(\d+)-([a-f0-9]{32})$/.exec(file);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) continue;
    if (!alive(pid)) forget(path.join(root, file));
    else records.set(pid, { port: Number(match[3]), owner: Number(match[2]), instance: match[4] });
  }
  const uid = process.getuid!();
  const candidates = await run('/usr/bin/pgrep', ['-u', String(uid), '-P', '1', '-x', 'opencode'],
    { timeout: 2000 }).then(({ stdout }) => stdout.trim().split(/\s+/)).catch(() => []);
  let reaped = 0;
  for (const id of candidates) {
    const pid = Number(id);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      const ps = async (flags: string) => (await run('/bin/ps', [flags, '-p', id, '-o', 'command='],
        { timeout: 1500 })).stdout.trimEnd();
      const command = await ps('-ww');
      if (!command.includes(' serve --hostname=127.0.0.1 --port=') || command.includes('--service')) continue;
      if (!darwinOrphanOwner(command, await ps('-Eww'), records.get(pid), alive)) continue;
      process.kill(pid, 'SIGTERM');
      reaped++;
    } catch {
      // Gone, unreadable or ambiguous. Never log ps output (it can contain secrets).
    }
  }
  return reaped;
}
