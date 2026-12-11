import { digestQueueDb } from '@/modules/database/index.js';

import { sweepDigests } from './agent-digest.service.js';

const waiting = new Map<number, { days?: number; retryFailed?: boolean }>();
let timer: ReturnType<typeof setInterval> | undefined;
let work: Promise<void> | undefined;
let periodic = false;
let controller: AbortController | undefined;
let lastOwner = 0;

async function drain() {
  while (timer && (periodic || waiting.size)) {
    if (periodic) {
      periodic = false;
      let remaining = 3;
      const owners = digestQueueDb
        .owners()
        .sort((a, b) => Number(b.owner > lastOwner) - Number(a.owner > lastOwner) || a.owner - b.owner);
      for (const { owner } of owners) {
        if (!timer || remaining <= 0) break;
        lastOwner = owner;
        remaining -= await sweepDigests(
          owner,
          undefined,
          undefined,
          () => Boolean(timer),
          remaining,
          controller?.signal,
        );
      }
    } else {
      const [owner, requested] = waiting.entries().next().value!;
      waiting.delete(owner);
      if (requested.retryFailed) digestQueueDb.retry(owner);
      await sweepDigests(owner, requested.days, undefined, () => Boolean(timer), 3, controller?.signal);
    }
  }
}

function wake() {
  if (!work)
    work = Promise.resolve()
      .then(drain)
      .catch((error) => console.warn('[Digest] Sweep failed:', error))
      .finally(() => {
        work = undefined;
        if (timer && (periodic || waiting.size)) wake();
      });
}

/** Owned by agentWorker's startup/shutdown; backfills coalesce without a concurrent model turn. */
export const agentDigestWorker = {
  start() {
    if (timer) return;
    controller = new AbortController();
    timer = setInterval(() => {
      periodic = true;
      wake();
    }, 15 * 60_000);
    timer.unref();
  },
  backfill(owner: number, days?: number, retryFailed = false) {
    if (!timer) throw new Error('Digest worker is offline.');
    const prior = waiting.get(owner);
    waiting.set(owner, { days: days ?? prior?.days, retryFailed: retryFailed || prior?.retryFailed });
    wake();
  },
  stop() {
    controller?.abort();
    clearInterval(timer);
    timer = undefined;
    waiting.clear();
    periodic = false;
  },
  async drain() {
    await work;
  },
};
