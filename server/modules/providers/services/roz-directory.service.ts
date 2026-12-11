import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { IProvider } from '@/shared/interfaces.js';

function resolveOptionalProvider(provider: string): IProvider | undefined {
  return providerRegistry.listProviders().find((entry) => entry.id === provider);
}

/** Reports whether a provider's native history is still present when an external store can be pruned. Used by Roz. */
export function isProviderNativeHistoryAvailable(
  provider: string,
  providerSessionId: string | null | undefined,
): boolean {
  if (!providerSessionId) return true;
  const resolved = resolveOptionalProvider(provider);
  return resolved?.roz?.isNativeHistoryAvailable?.(providerSessionId) ?? true;
}

/** Cancels provider-managed background automations owned by an assistant session. Used by Roz task deletion. */
export async function cancelProviderRozAutomations(
  provider: string,
  providerSessionId: string | null | undefined,
): Promise<void> {
  if (!providerSessionId) return;
  const resolved = resolveOptionalProvider(provider);
  await resolved?.roz?.cancelAutomations?.(providerSessionId);
}

/** The assistant migrator retains a native session only after the executor confirms its new location. Used by Roz. */
export async function relocateRozThread(provider: string, thread: string, directory: string): Promise<boolean> {
  if (!thread) return true;
  const resolved = resolveOptionalProvider(provider);
  return resolved?.roz?.relocateThread?.({ thread, directory }) ?? false;
}

/**
 * Keeps provider-managed background hosts alive for providers with active
 * tool-reporting assistant tasks, and tears them down on shutdown.
 * Used by Roz's background worker via `providers/index.ts`.
 */
export function maintainRozBackgroundHosts(activeProviders: ReadonlySet<string>, forceStop = false): void {
  for (const provider of providerRegistry.listProviders()) {
    void provider.roz?.maintainBackgroundHost?.(!forceStop && activeProviders.has(provider.id), forceStop);
  }
}
