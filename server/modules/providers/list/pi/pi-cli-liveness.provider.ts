import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  findPiSessionFileByNativeId,
  getPiNativeSessionDir,
} from './pi-environment.js';

const execFileAsync = promisify(execFile);
const TAIL_BYTES = 512 * 1024;
const ACTIVE_TURN_MAX_AGE_MS = 10 * 60 * 1000;

type PiProcessCandidate = {
  pid: number;
  sessionTarget?: string;
};

const SESSION_FLAG_PATTERN = /(?:^|\s)--session(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/;
const PI_BINARY_PATTERN = /(?:^|\/|\s)pi(?:\s|$)/;
const PI_NON_INTERACTIVE_SUBCOMMAND_PATTERN = /(?:^|\/|\s)pi\s+(?:auth|update)(?:\s|$)/;

/**
 * Extracts interactive `pi` CLI process candidates from `ps -eo pid=,args=` output,
 * skipping managed `--mode rpc` turns, `-p`/`--print` one-shot invocations, and
 * `pi auth` / `pi update` subcommands without false-matching prompt words.
 * Used by `pi-cli-liveness.provider.ts` and Pi unit tests.
 */
export function parseInteractivePiProcesses(psOutput: string): PiProcessCandidate[] {
  const candidates: PiProcessCandidate[] = [];
  for (const rawLine of psOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (!Number.isFinite(pid) || pid <= 0) continue;
    // Skip CloudCLI's own managed RPC turns and non-interactive print/auth/update subcommands.
    if (/(?:^|\s)--mode(?:\s+|=)rpc(?:\s|$)/.test(command)) continue;
    if (/(?:^|\s)(?:-p|--print)(?:\s|$)/.test(command)) continue;
    if (PI_NON_INTERACTIVE_SUBCOMMAND_PATTERN.test(command)) continue;
    if (!PI_BINARY_PATTERN.test(command)) continue;

    const sessionMatch = SESSION_FLAG_PATTERN.exec(command);
    const sessionTarget = sessionMatch?.[1] ?? sessionMatch?.[2] ?? sessionMatch?.[3];
    candidates.push({ pid, ...(sessionTarget ? { sessionTarget } : {}) });
  }
  return candidates;
}

async function listProcessCwds(pids: number[]): Promise<Map<number, string>> {
  const cwds = new Map<number, string>();
  if (pids.length === 0) return cwds;
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-n', '-P', '-a', '-d', 'cwd', '-Fp', '-Fn', '-p', pids.join(',')],
      { timeout: 2_000, maxBuffer: 2 * 1024 * 1024 },
    );
    let currentPid: number | null = null;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('p')) {
        const parsed = Number(line.slice(1));
        currentPid = Number.isFinite(parsed) ? parsed : null;
      } else if (line.startsWith('n') && currentPid !== null) {
        cwds.set(currentPid, line.slice(1));
      }
    }
  } catch {
    // Ignore when lsof cannot inspect process cwds.
  }
  return cwds;
}

async function findMostRecentJsonl(directory: string): Promise<string | null> {
  if (!existsSync(directory)) return null;
  let newest: { file: string; mtimeMs: number } | null = null;
  const entries = await readdir(directory);
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(directory, name);
    try {
      const info = await stat(full);
      if (!newest || info.mtimeMs > newest.mtimeMs) {
        newest = { file: full, mtimeMs: info.mtimeMs };
      }
    } catch {
      // Ignore transient files.
    }
  }
  return newest?.file ?? null;
}

async function nativeCandidateTranscripts(): Promise<string[]> {
  if (process.platform === 'win32') return [];
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], {
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch {
    return [];
  }

  const processes = parseInteractivePiProcesses(stdout);
  if (processes.length === 0) return [];

  const files = new Set<string>();
  const pidsNeedingCwd: number[] = [];

  for (const proc of processes) {
    if (proc.sessionTarget) {
      if (proc.sessionTarget.endsWith('.jsonl') && existsSync(proc.sessionTarget)) {
        files.add(path.resolve(proc.sessionTarget));
        continue;
      }
      const resolved = await findPiSessionFileByNativeId(proc.sessionTarget);
      if (resolved) {
        files.add(resolved);
        continue;
      }
    }
    pidsNeedingCwd.push(proc.pid);
  }

  if (pidsNeedingCwd.length > 0) {
    const cwds = await listProcessCwds(pidsNeedingCwd);
    for (const cwd of cwds.values()) {
      const latest = await findMostRecentJsonl(getPiNativeSessionDir(cwd));
      if (latest) files.add(latest);
    }
  }

  return [...files].slice(0, 64);
}

async function readBusyPiTurn(filePath: string, now = Date.now()): Promise<number | null> {
  const file = await open(filePath, 'r');
  try {
    const info = await file.stat();
    if (now - info.mtimeMs > ACTIVE_TURN_MAX_AGE_MS) {
      return null;
    }
    const start = Math.max(0, info.size - TAIL_BYTES);
    const bytes = Buffer.alloc(info.size - start);
    await file.read(bytes, 0, bytes.length, start);
    const lines = bytes.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let row: { type?: string; timestamp?: string; message?: { role?: string; stopReason?: string } };
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.type !== 'message' || !row.message?.role) continue;
      const role = row.message.role;
      if (role === 'system') continue;
      if (role === 'assistant') {
        if (row.message.stopReason === 'toolUse') {
          const ts = Date.parse(row.timestamp ?? '');
          return Number.isFinite(ts) ? ts : info.mtimeMs;
        }
        return null;
      }
      if (role === 'user' || role === 'toolResult') {
        const ts = Date.parse(row.timestamp ?? '');
        return Number.isFinite(ts) ? ts : info.mtimeMs;
      }
    }
    return null;
  } finally {
    await file.close();
  }
}

/**
 * Read-only observer for externally running `pi` CLI processes (e.g. Terminal Tab or standalone terminal).
 * Combines live process evidence (`ps`/`lsof`) with open-turn JSONL tail inspection.
 * Used by `list/pi/pi.provider.ts` (`externalCliLiveness`).
 */
export function createPiCliLivenessReader(
  listCandidateFiles: () => Promise<string[]> = nativeCandidateTranscripts,
  nowProvider: () => number = () => Date.now(),
) {
  let pending: Promise<Array<{ providerSessionId: string; startedAt: number }>> | undefined;
  return () => {
    pending ??= (async () => {
      const result: Array<{ providerSessionId: string; startedAt: number }> = [];
      const candidates = await listCandidateFiles();
      const now = nowProvider();
      for (const filePath of candidates) {
        const id = /_([a-f0-9-]{8,})\.jsonl$/i.exec(path.basename(filePath))?.[1];
        if (!id) continue;
        try {
          const startedAt = await readBusyPiTurn(filePath, now);
          if (startedAt !== null) {
            result.push({ providerSessionId: id, startedAt });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn('[Pi] Cannot inspect live transcript:', error);
          }
        }
      }
      return result;
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/** Running Sessions combines this evidence with app-owned Pi RPC runs. Used by `list/pi/pi.provider.ts`. */
export const listBusyPiCliSessions = createPiCliLivenessReader();
