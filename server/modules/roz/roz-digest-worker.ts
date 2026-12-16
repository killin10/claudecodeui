import { digestQueueDb } from '@/modules/database/index.js';

import { rozConsolidation } from './roz-consolidation.service.js';
import { validateDigestSettings } from './roz-digest-settings.js';
import { setDigestDeadline, rozDigestService, sweepDigests } from './roz-digest.service.js';
import { RozError } from './roz-i18n.js';
import { rozService } from './roz.service.js';

const PERIOD = 15 * 60_000;
const waiting = new Map<number, { days?: number; retryFailed?: boolean }>();
const consolidations = new Set<number>();
const targets = new Map<number, Set<string>>();
const continuations = new Map<number, ReturnType<typeof setTimeout>>();
let timer: ReturnType<typeof setInterval> | undefined;
let work: Promise<void> | undefined;
let periodic = false;
let controller: AbortController | undefined;
let lastOwner = 0;

function cancelContinuation(owner: number) {
  clearTimeout(continuations.get(owner));
  continuations.delete(owner);
  setDigestDeadline(null, owner);
}

async function scan(owner: number, batch: number, days?: number, target?: string) {
  cancelContinuation(owner);
  const signal = controller?.signal;
  const processed = await sweepDigests(owner, days, undefined, () => !!timer && !signal?.aborted, batch, signal, target);
  if (timer && !signal?.aborted && processed && rozDigestService.canContinue(owner, days)) {
    setDigestDeadline(Date.now() + 30_000, owner);
    continuations.set(owner, setTimeout(() => {
      cancelContinuation(owner);
      rozDigestWorker.backfill(owner, days);
    }, 30_000).unref());
  }
  return processed;
}

async function drain() {
  while (timer && (consolidations.size || targets.size || periodic || waiting.size)) {
    if (consolidations.size) {
      const owner = consolidations.values().next().value!;
      consolidations.delete(owner);
      await rozConsolidation.run(owner, undefined, controller?.signal);
    } else if (targets.size) {
      const [owner, ids] = targets.entries().next().value!;
      const id = ids.values().next().value!;
      ids.delete(id);
      if (!ids.size) targets.delete(owner);
      await scan(owner, 1, undefined, id);
    } else if (periodic) {
      periodic = false;
      let remaining = 3;
      const owners = digestQueueDb.owners().sort((a,b) => Number(b.owner>lastOwner)-Number(a.owner>lastOwner) || a.owner-b.owner);
      for (const {owner} of owners) {
        if (!timer || remaining <= 0) break;
        lastOwner = owner;
        remaining -= await scan(owner, remaining);
      }
      // The digest batch budget must not prevent other owners' daily checks.
      for (const { owner } of owners) {
        if (!timer) break;
        try {
          if (!consolidations.has(owner) && rozConsolidation.due(owner))
            await rozConsolidation.run(owner, undefined, controller?.signal, true);
        } catch { console.warn(`[Consolidation] owner=${owner} outcome=failed`); }
      }
    } else {
      const [owner, requested] = waiting.entries().next().value!;
      waiting.delete(owner);
      if (requested.retryFailed) digestQueueDb.retry(owner);
      await scan(owner, 3, requested.days);
    }
  }
}

function wake() {
  if (!work) work = Promise.resolve().then(drain).catch(() => console.warn('[Digest] outcome=sweep_failed'))
    .finally(() => {
      work = undefined;
      if (timer && (consolidations.size || targets.size || periodic || waiting.size)) wake();
    });
}

/** Owned by rozWorker; immediate requests and continuations share the serial model-call lane. */
export const rozDigestWorker = {
  start() {
    if (timer) return;
    controller = new AbortController();
    setDigestDeadline(Date.now() + PERIOD);
    timer = setInterval(() => {
      setDigestDeadline(Date.now() + PERIOD);
      periodic = true;
      wake();
    }, PERIOD).unref();
  },
  consolidationStatus(owner: number) {
    return rozConsolidation.status(owner,consolidations.has(owner));
  },
  async runNow(owner: number) {
    const model = rozConsolidation.requireModel(owner);
    await validateDigestSettings(undefined, model);
    if (JSON.stringify(model) !== JSON.stringify(rozConsolidation.requireModel(owner)))
      throw new RozError('contextConflict',409);
    if (!timer) throw new RozError('toolsOffline',503);
    if (this.consolidationStatus(owner).running) throw new RozError('waitStop',409);
    consolidations.add(owner);
    wake();
  },
  rerun(owner: number, id: string) {
    if (rozDigestService.exclusion(owner,id).excluded) throw new RozError('digestRestoreFirst',400);
    if (!timer) throw new RozError('toolsOffline',503);
    if (!rozService.preferences(owner).digest?.enabled) throw new RozError('actionUnavailable',400);
    rozDigestService.control(owner,id,'rerun');
    if (!targets.has(owner)) targets.set(owner,new Set());
    targets.get(owner)!.add(id);
    wake();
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
    setDigestDeadline(null);
    for (const owner of continuations.keys()) cancelContinuation(owner);
    waiting.clear(); targets.clear(); consolidations.clear();
    periodic = false;
  },
  async drain() { await work; },
};
