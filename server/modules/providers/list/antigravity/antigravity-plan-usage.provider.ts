import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';

import { AcpClient } from '@/modules/providers/acp/acp-client.js';
import { deleteNativeSession, launch } from './antigravity-cli.js';
import type { SubscriptionUsage, SubscriptionUsageWindow } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

const run = promisify(execFile);

/** Converts account quota groups from agy usage into the Token Usage panel's used percentages. */
export function mapAntigravityPlanUsage(payload: unknown, observedAt: string): SubscriptionUsage {
  const response = readObjectRecord(payload);
  const groups = response?.command?.data?.groups;
  if (response?.status !== 'SUCCESS' || !Array.isArray(groups)) {
    throw new Error('Antigravity CLI did not return account quotas.');
  }

  const windows: SubscriptionUsageWindow[] = [];
  for (const group of groups) {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket.id !== 'string') continue;
      const period = bucket.window === '5h' ? 'five_hour' : bucket.window;
      if (period !== 'five_hour' && period !== 'weekly' && period !== 'monthly') continue;
      const remaining = bucket.remaining_fraction;
      const reset = Date.parse(bucket.reset_time);
      windows.push({
        key: JSON.stringify([group.name, bucket.id]),
        period,
        scope: group.name,
        usedPercent: Number.isFinite(remaining) && remaining >= 0 && remaining <= 1 ? 100 * (1 - remaining) : null,
        // agy returns the Unix epoch when the group has no scheduled reset.
        resetsAt: reset > 0 ? new Date(reset).toISOString() : null,
      });
    }
  }
  return { provider: 'antigravity', status: 'ok', observedAt, plan: null, windows };
}

/** Reads the signed-in account's quotas without starting a chat or exposing CLI diagnostics. */
export async function fetchAntigravityPlanUsage(logFile?: string): Promise<SubscriptionUsage> {
  let stdout: string;
  try {
    const args = logFile ? ['--log-file', logFile, 'usage', '--json'] : ['usage', '--json'];
    const lookup = run('agy', args, { cwd: logFile ? path.dirname(logFile) : os.homedir(), timeout: 30_000, windowsHide: true });
    lookup.child.stdin?.end();
    ({ stdout } = await lookup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { provider: 'antigravity', status: 'unavailable', plan: null, observedAt: null, windows: [],
        message: 'Antigravity CLI (agy) was not found on the server.' };
    }
    const diagnostic = error as { stdout?: string; stderr?: string };
    if (/please sign in to view account usage/i.test([diagnostic.stdout, diagnostic.stderr].join('\n'))) {
      throw new AppError('Sign in to Antigravity to view account usage.', { code: 'AGY_SIGN_IN_REQUIRED', statusCode: 401 });
    }
    throw new Error('Could not read Antigravity quotas. Check agy usage --json on the server.');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error('Antigravity CLI returned an invalid usage response.');
  }
  return mapAntigravityPlanUsage(payload, new Date().toISOString());
}

type TierCache = { name: string | null; expires: number; pending?: Promise<string | null> };
const accounts = new WeakMap<SubscriptionUsage, TierCache>();
let activeAccount: { identity: string; tier: TierCache } | undefined;

// The quota JSON omits the account. Read only this invocation's authenticated
// identity from its private log; never expose the log or identity in the API.
async function accountIdentity(logFile: string) {
  const log = await readFile(logFile, 'utf8').catch(() => '');
  return /applyAuthResult: email=([^,\s]+@[^,\s]+)/.exec(log)?.[1] ?? '';
}

export async function fetchAntigravitySubscriptionQuota(): Promise<SubscriptionUsage> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-usage-'));
  const logFile = path.join(directory, 'usage.log');
  try {
    const usage = await fetchAntigravityPlanUsage(logFile);
    const identity = await accountIdentity(logFile);
    if (!identity || identity !== activeAccount?.identity || usage.status !== 'ok') {
      activeAccount = { identity, tier: { name: null, expires: 0 } };
    }
    accounts.set(usage, activeAccount.tier);
    return usage;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function withAntigravityTier(usage: SubscriptionUsage, wait: boolean): Promise<SubscriptionUsage> {
  const cache = accounts.get(usage);
  if (!cache || cache !== activeAccount?.tier || usage.status !== 'ok') return usage;
  if (cache.expires > Date.now()) return { ...usage, plan: cache.name };
  if (!wait) return usage;
  cache.pending ??= lookupTier(activeAccount.identity).then(name => {
    cache.name = name;
    cache.expires = Date.now() + (name ? 30 * 60_000 : 60_000);
    return name;
  }).finally(() => { cache.pending = undefined; });
  const name = await cache.pending;
  return { ...usage, plan: cache === activeAccount?.tier ? name : null };
}

async function lookupTier(identity: string): Promise<string | null> {
  let client: AcpClient | undefined;
  let probeId: string | undefined;
  let cwd: string | undefined;
  try {
    const { executable } = launch();
    cwd = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-tier-'));
    const logFile = path.join(cwd, 'tier.log');
    client = new AcpClient(executable, ['--log-file', logFile, 'acp', '--sandbox'], cwd, {
      update: () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const { agentCapabilities } = await client.initialize();
    if (readObjectRecord(agentCapabilities?._meta?.antigravity)?.tier === true) {
      const session = await client.newSession();
      probeId = session.sessionId;
      const name = readObjectRecord(session._meta?.antigravity)?.tier?.name;
      if (typeof name === 'string' && name.trim() && (!identity || identity === await accountIdentity(logFile))) return name.trim();
    }
  } catch {
    // Tier lookup is optional; keep the CLI's independently reported quota windows.
  } finally {
    await client?.close();
    if (probeId) {
      await deleteNativeSession(probeId).catch(() => console.warn('Could not clean up the Antigravity tier lookup session.'));
    }
    if (cwd) {
      await rm(cwd, { recursive: true, force: true }).catch(() => console.warn('Could not remove the Antigravity tier lookup directory.'));
    }
  }
  return null;
}
