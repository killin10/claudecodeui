import { tmpdir } from 'node:os';

import { DIGEST_PROVIDERS, type RozAuxiliary } from '../../../../shared/roz.js';
import { providerRegistry } from '../provider.registry.js';

/** Main settings validation and worker share the stricter, stateless draft capability. */
export function supportsDigestDraft(provider: RozAuxiliary['provider']) {
  return (
    DIGEST_PROVIDERS.includes(provider) && Boolean(providerRegistry.resolveProvider(provider).generateDraft)
  );
}

/** Roz summaries, memory and Follow-ups use a neutral cwd without project instructions. */
export async function generateDigestDraft(settings: RozAuxiliary, prompt: string, signal?: AbortSignal) {
  if (!supportsDigestDraft(settings.provider)) throw new Error('Stateless draft generation unavailable.');
  const adapter = providerRegistry.resolveProvider(settings.provider);
  return adapter.generateDraft!({
    cwd: tmpdir(),
    model: settings.model,
    effort: settings.effort,
    prompt,
    signal,
  });
}
