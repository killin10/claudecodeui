import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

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
export async function fetchAntigravityPlanUsage(): Promise<SubscriptionUsage> {
  let stdout: string;
  try {
    const lookup = run('agy', ['usage', '--json'], { cwd: os.homedir(), timeout: 30_000, windowsHide: true });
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
