import path from 'node:path';

import { supportsDigestDraft } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';

import {
  DEFAULT_ROZ_AUXILIARY,
  DEFAULT_ROZ_CONSOLIDATION,
  DEFAULT_ROZ_DIGEST,
  hasAuxiliaryModel,
  type RozAuxiliary,
  type RozDigestSettings,
} from '../../../shared/roz.js';

import { RozError } from './roz-i18n.js';

/** All three draft consumers must fail closed if the adapter no longer supports tool-free calls. */
export function availableAuxiliary(value?: RozAuxiliary): value is RozAuxiliary {
  return hasAuxiliaryModel(value) && supportsDigestDraft(value.provider);
}

/** Settings writes and manual memory runs validate explicit models, never resolving a provider default. */
export async function validateAuxiliary(input: unknown, previous = DEFAULT_ROZ_AUXILIARY, workspace?: string) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !Object.hasOwn(DEFAULT_ROZ_AUXILIARY, key)))) {
    throw new RozError('invalidField', 400, { name: 'auxiliary', max: 500 });
  }
  const next = { ...previous, ...input as Partial<RozAuxiliary> };
  if (!supportsDigestDraft(next.provider))
    throw new RozError('invalidField', 400, { name: 'auxiliary.provider', max: 500 });
  for (const key of ['model', 'effort'] as const)
    if (typeof next[key] !== 'string' || next[key].length > 500)
      throw new RozError('invalidField', 400, { name: 'auxiliary.' + key, max: 500 });
  next.model = next.model.trim();
  if (next.model) {
    next.model = await sessionControlService.validateModel(next.provider, workspace, next.model, next.effort);
    if (!next.model) throw new RozError('auxiliaryRequired', 400);
  }
  return next;
}

/** Roz settings validate the daily schedule independently of session indexing. */
export function validateConsolidationSettings(input: unknown, previous = DEFAULT_ROZ_CONSOLIDATION) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !Object.hasOwn(DEFAULT_ROZ_CONSOLIDATION, key)))) {
    throw new RozError('invalidField', 400, { name: 'consolidation', max: 23 });
  }
  const { enabled, hour } = { ...previous, ...input as Partial<typeof previous> };
  if (typeof enabled !== 'boolean' || !Number.isInteger(hour) || hour < 0 || hour > 23)
    throw new RozError('invalidField', 400, { name: 'consolidation.enabled / hour', max: 23 });
  return { enabled, hour };
}

/** Roz settings validate only summary scope and scheduling here; drafts share one selection. */
export function validateDigestSettings(input: unknown, previous = DEFAULT_ROZ_DIGEST): RozDigestSettings {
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
  if (Object.keys(next).some((key) => !Object.hasOwn(DEFAULT_ROZ_DIGEST, key))) invalid('settings');
  return next;
}
