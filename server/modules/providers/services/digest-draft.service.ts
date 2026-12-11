import { tmpdir } from 'node:os';

import { DIGEST_PROVIDERS, type RozDigestSettings } from '../../../../shared/roz.js';
import { providerRegistry } from '../provider.registry.js';

/** Main settings validation and worker share the stricter, stateless draft capability. */
export function supportsDigestDraft(provider: RozDigestSettings['provider']) {
  return (
    DIGEST_PROVIDERS.includes(provider) && Boolean(providerRegistry.resolveProvider(provider).generateDraft)
  );
}

/** Digest worker uses a neutral cwd, never a project with its own runtime instructions. */
export async function generateDigestDraft(settings: RozDigestSettings, prompt: string, signal?: AbortSignal) {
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
