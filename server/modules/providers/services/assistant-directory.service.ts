import { providerRegistry } from '@/modules/providers/provider.registry.js';

function resolveAssistantLifecycle(provider: string) {
  try {
    return providerRegistry.resolveProvider(provider).assistantLifecycle;
  } catch {
    return undefined;
  }
}

/** Reports whether a provider's native history is still present when an external store can be pruned. Used by Personal Agent. */
export function isProviderNativeHistoryAvailable(
  provider: string,
  providerSessionId: string | null | undefined,
): boolean {
  if (!providerSessionId) return true;
  const check = resolveAssistantLifecycle(provider)?.isNativeHistoryAvailable;
  return check ? check(providerSessionId) : true;
}

/** Cancels provider-managed background automations owned by an assistant session. Used by Personal Agent task deletion. */
export async function cancelProviderAssistantAutomations(
  provider: string,
  providerSessionId: string | null | undefined,
): Promise<void> {
  if (!providerSessionId) return;
  await resolveAssistantLifecycle(provider)?.cancelAutomations?.(providerSessionId);
}

/** The assistant migrator retains a native binding only after the executor confirms its new location. Used by Personal Agent. */
export async function relocateAssistantThread(provider: string, thread: string, directory: string): Promise<boolean> {
  if (!thread) return true;
  const relocate = resolveAssistantLifecycle(provider)?.relocateThread;
  return relocate ? relocate(thread, directory) : false;
}
