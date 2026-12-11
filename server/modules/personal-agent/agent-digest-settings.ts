import { supportsDigestDraft } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';

import {
  DEFAULT_AGENT_DIGEST,
  assistantProviders,
  type AgentDigestSettings,
} from '../../../shared/personal-agent.js';

import { AssistantError } from './agent-i18n.js';

/** Validates a partial settings edit without enabling old installations or accepting arbitrary adapter IDs. */
export async function validateDigestSettings(
  input: unknown,
  previous = DEFAULT_AGENT_DIGEST,
  workspace?: string,
): Promise<AgentDigestSettings> {
  const invalid = (name: string): never => {
    throw new AssistantError('invalidField', 400, { name: 'digest.' + name, max: 500 });
  };
  if (input !== undefined && (!input || Array.isArray(input) || typeof input !== 'object')) invalid('settings');
  const next = { ...previous, ...(input as Partial<AgentDigestSettings>) };
  for (const field of ['enabled', 'includeTaskSessions'] as const)
    if (typeof next[field] !== 'boolean') invalid(field);
  for (const [key, min, max] of [
    ['idleMinutes', 5, 240],
    ['maxPerHour', 1, 120],
    ['backfillDays', 1, 365],
  ] as const) {
    if (!Number.isSafeInteger(next[key]) || next[key] < min || next[key] > max) invalid(key);
  }
  if (!Object.hasOwn(assistantProviders, next.provider)) invalid('provider');
  for (const key of ['model', 'effort'] as const)
    if (typeof next[key] !== 'string' || next[key].length > 500) invalid(key);
  if (Object.keys(next).some((key) => !Object.hasOwn(DEFAULT_AGENT_DIGEST, key))) invalid('settings');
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
