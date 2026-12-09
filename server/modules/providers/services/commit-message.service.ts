import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import type { LLMProvider } from '@/shared/types.js';

/** Used by Git to generate a draft without adding a turn to the user's conversation. */
export async function generateProviderCommitMessage(
  provider: LLMProvider,
  prompt: string,
  cwd: string,
  sessionId?: string,
  defaultModel?: string,
): Promise<string> {
  const requestedModel = sessionId
    ? defaultModel
    : providerModelsService.resolveProjectSelection(provider, cwd).model ?? defaultModel;
  const { model, effort } = await providerModelsService.resolveSessionModel(provider, { sessionId, requestedModel });
  if (!model) throw new Error('No model selected for commit message generation.');
  const adapter = providerRegistry.resolveProvider(provider);
  if (!adapter.generateDraft) {
    throw new Error(`Provider "${provider}" does not support commit message generation.`);
  }
  return adapter.generateDraft({ prompt, cwd, model, effort });
}
