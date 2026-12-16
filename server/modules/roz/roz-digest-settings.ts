import path from 'node:path';

import { supportsDigestDraft } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';

import {
  DEFAULT_ROZ_CONSOLIDATION,
  DEFAULT_ROZ_DIGEST,
  rozProviders,
  type RozDigestSettings,
} from '../../../shared/roz.js';

import { RozError } from './roz-i18n.js';

/** Settings writes validate the merged pair, including a digest-only disable. */
export function validateConsolidationSettings(input: unknown, previous = DEFAULT_ROZ_CONSOLIDATION, digest = DEFAULT_ROZ_DIGEST) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !Object.hasOwn(DEFAULT_ROZ_CONSOLIDATION, key)))) {
    throw new RozError('invalidField', 400, { name: 'consolidation', max: 23 });
  }
  const { enabled, hour } = { ...previous, ...input as Partial<typeof previous> };
  if (typeof enabled !== 'boolean' || !Number.isInteger(hour) || hour < 0 || hour > 23)
    throw new RozError('invalidField', 400, { name: 'consolidation.enabled / hour', max: 23 });
  if (enabled && (!digest.enabled || !digest.model || !supportsDigestDraft(digest.provider)))
    throw new RozError('consolidationRequires', 400);
  return { enabled, hour };
}

/** Validates a partial settings edit without enabling old installations or accepting arbitrary adapter IDs. */
export async function validateDigestSettings(
  input: unknown,
  previous = DEFAULT_ROZ_DIGEST,
  workspace?: string,
): Promise<RozDigestSettings> {
  const invalid = (name: string): never => {
    throw new RozError('invalidField', 400, { name: 'digest.' + name, max: 500 });
  };
  if (input !== undefined && (!input || Array.isArray(input) || typeof input !== 'object')) invalid('settings');
  const next = { ...DEFAULT_ROZ_DIGEST, ...previous, ...(input as Partial<RozDigestSettings>) };
  for (const field of ['enabled', 'includeTaskSessions', 'excludeScheduledSessions'] as const)
    if (typeof next[field] !== 'boolean') invalid(field);
  for (const [key, min, max] of [
    ['idleMinutes', 5, 240],
    ['maxPerHour', 1, 120],
    ['backfillDays', 1, 365],
  ] as const) {
    if (!Number.isSafeInteger(next[key]) || next[key] < min || next[key] > max) invalid(key);
  }
  if (!Array.isArray(next.excludedProjects) || next.excludedProjects.length > 256 ||
    next.excludedProjects.some(p => typeof p !== 'string' || p.length > 4096 || p.includes('\0') || !path.isAbsolute(p))) invalid('excludedProjects');
  next.excludedProjects = [...new Set(next.excludedProjects.map(p => path.resolve(p)))];
  if (!Object.hasOwn(rozProviders, next.provider)) invalid('provider');
  for (const key of ['model', 'effort'] as const)
    if (typeof next[key] !== 'string' || next[key].length > 500) invalid(key);
  if (Object.keys(next).some((key) => !Object.hasOwn(DEFAULT_ROZ_DIGEST, key))) invalid('settings');
  if (next.enabled) {
    if (!supportsDigestDraft(next.provider)) invalid('provider');
    next.model = await sessionControlService.validateModel(
      next.provider,
      workspace,
      next.model || undefined,
      next.effort,
    );
    if (!next.model) invalid('model');
  }
  return next;
}
