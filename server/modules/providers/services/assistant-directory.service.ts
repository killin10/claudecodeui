import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { IProvider } from '@/shared/interfaces.js';

function resolveOptionalProvider(provider: string): IProvider | undefined {
  return providerRegistry.listProviders().find((entry) => entry.id === provider);
}

/** Reports whether a provider's native history is still present when an external store can be pruned. Used by Personal Agent. */
export function isProviderNativeHistoryAvailable(
  provider: string,
  providerSessionId: string | null | undefined,
): boolean {
  if (!providerSessionId) return true;
  const resolved = resolveOptionalProvider(provider);
  return resolved?.assistant?.isNativeHistoryAvailable?.(providerSessionId) ?? true;
}

/** Cancels provider-managed background automations owned by an assistant session. Used by Personal Agent task deletion. */
export async function cancelProviderAssistantAutomations(
  provider: string,
  providerSessionId: string | null | undefined,
): Promise<void> {
  if (!providerSessionId) return;
  const resolved = resolveOptionalProvider(provider);
  await resolved?.assistant?.cancelAutomations?.(providerSessionId);
}

/** The assistant migrator retains a native session only after the executor confirms its new location. Used by Personal Agent. */
export async function relocateAssistantThread(provider: string, thread: string, directory: string): Promise<boolean> {
  if (!thread) return true;
  const resolved = resolveOptionalProvider(provider);
  return resolved?.assistant?.relocateThread?.({ thread, directory }) ?? false;
}

/**
 * Keeps provider-managed background hosts alive for providers with active
 * tool-reporting assistant tasks, and tears them down on shutdown.
 * Used by Personal Agent's background worker via `providers/index.ts`.
 */
export function maintainAssistantBackgroundHosts(activeProviders: ReadonlySet<string>, forceStop = false): void {
  for (const provider of providerRegistry.listProviders()) {
    void provider.assistant?.maintainBackgroundHost?.(!forceStop && activeProviders.has(provider.id), forceStop);
  }
}
