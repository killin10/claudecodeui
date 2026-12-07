import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { SubscriptionUsage, SubscriptionUsageWindow } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

import { findAgy, withSandboxedAcpClient } from './antigravity-cli.js';

const run = promisify(execFile);

const TIER_SUCCESS_TTL_MS = 30 * 60_000;
const TIER_MISS_TTL_MS = 60_000;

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
  const executable = findAgy();
  if (!executable) {
    return {
      provider: 'antigravity',
      status: 'unavailable',
      plan: null,
      observedAt: null,
      windows: [],
      message: 'Antigravity CLI (agy) was not found on the server.',
    };
  }

  let stdout: string;
  try {
    const args = logFile ? ['--log-file', logFile, 'usage', '--json'] : ['usage', '--json'];
    const lookup = run(executable, args, { cwd: logFile ? path.dirname(logFile) : os.homedir(), timeout: 30_000, windowsHide: true });
    lookup.child.stdin?.end();
    ({ stdout } = await lookup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        provider: 'antigravity',
        status: 'unavailable',
        plan: null,
        observedAt: null,
        windows: [],
        message: 'Antigravity CLI (agy) was not found on the server.',
      };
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
const tierCacheByAccount = new Map<string, TierCache>();

// The quota JSON omits the account. Read only this invocation's authenticated
// identity from its private log; never expose the log or identity in the API.
async function accountIdentity(logFile: string) {
  const log = await readFile(logFile, 'utf8').catch(() => '');
  return /applyAuthResult: email=([^,\s]+@[^,\s]+)/.exec(log)?.[1] ?? '';
}

function warmAntigravityTier(identity: string, cache: TierCache): void {
  if (cache.pending) return;
  cache.pending = lookupTier(identity)
    .then((name) => {
      cache.name = name;
      cache.expires = Date.now() + (name ? TIER_SUCCESS_TTL_MS : TIER_MISS_TTL_MS);
      return name;
    })
    .finally(() => {
      cache.pending = undefined;
    });
  void cache.pending;
}

/**
 * Reads Antigravity plan quotas and attaches the cached plan tier name when
 * available, warming the slower ACP tier lookup in the background so quota
 * fetches stay fast. Used by `provider-subscription-usage.service.ts`.
 */
export async function fetchAntigravitySubscriptionQuota(): Promise<SubscriptionUsage> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-usage-'));
  const logFile = path.join(directory, 'usage.log');
  try {
    const usage = await fetchAntigravityPlanUsage(logFile);
    if (usage.status !== 'ok') return usage;
    const identity = await accountIdentity(logFile);
    if (!identity) return usage;
    let cache = tierCacheByAccount.get(identity);
    if (!cache) {
      cache = { name: null, expires: 0 };
      tierCacheByAccount.set(identity, cache);
    }
    if (cache.expires > Date.now()) {
      return { ...usage, plan: cache.name };
    }
    // Warm in the background so quota display is never delayed by spawning ACP.
    warmAntigravityTier(identity, cache);
    return usage;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function lookupTier(identity: string): Promise<string | null> {
  try {
    return await withSandboxedAcpClient(
      {
        tempDirPrefix: 'cloudcli-agy-tier-',
        logFileName: 'tier.log',
        onCleanupError: (kind) => {
          console.warn(
            kind === 'session'
              ? 'Could not clean up the Antigravity tier lookup session.'
              : 'Could not remove the Antigravity tier lookup directory.',
          );
        },
      },
      async ({ client, logFile, trackEphemeralSession }) => {
        const { agentCapabilities } = await client.initialize();
        if (readObjectRecord(agentCapabilities?._meta?.antigravity)?.tier !== true) {
          return null;
        }
        const session = await client.newSession();
        trackEphemeralSession(session.sessionId);
        const name = readObjectRecord(session._meta?.antigravity)?.tier?.name;
        if (
          typeof name === 'string'
          && name.trim()
          && (!identity || !logFile || identity === await accountIdentity(logFile))
        ) {
          return name.trim();
        }
        return null;
      },
    );
  } catch {
    // Tier lookup is optional; keep the CLI's independently reported quota windows.
    return null;
  }
}
