import { relocateCodexAssistantThread } from '@/modules/providers/list/codex/codex-assistant.provider.js';
import { relocateOpenCodeAssistantThread } from '@/modules/providers/list/opencode/assistant-host.provider.js';
import { relocatePiAssistantThread } from '@/modules/providers/list/pi/pi-assistant.provider.js';
import { piHistoryExists } from '@/modules/providers/list/pi/pi-environment.js';
import { maintainOpenCodeBackgroundHost } from '@/modules/providers/list/opencode/opencode-server.provider.js';
import {
  cancelAssistantAutomations,
  openCodeHistoryExists,
} from '@/modules/providers/list/opencode/opencode-sessions.provider.js';

/** Reports whether a provider's native history is still present when an external store can be pruned. Used by Personal Agent. */
export function isProviderNativeHistoryAvailable(
  provider: string,
  providerSessionId: string | null | undefined,
): boolean {
  if (!providerSessionId) return true;
  if (provider === 'opencode') return openCodeHistoryExists(providerSessionId);
  if (provider === 'pi') return piHistoryExists(providerSessionId);
  return true;
}

/** Cancels provider-managed background automations owned by an assistant session. Used by Personal Agent task deletion. */
export async function cancelProviderAssistantAutomations(
  provider: string,
  providerSessionId: string | null | undefined,
): Promise<void> {
  if (!providerSessionId) return;
  if (provider === 'opencode') {
    await cancelAssistantAutomations(providerSessionId);
  }
}

/** The assistant migrator retains a native session only after the executor confirms its new location. Used by Personal Agent. */
export async function relocateAssistantThread(provider: string, thread: string, directory: string): Promise<boolean> {
  if (!thread) return true;
  if (provider === 'codex') return relocateCodexAssistantThread(thread, directory);
  if (provider === 'opencode') return relocateOpenCodeAssistantThread(thread, directory);
  if (provider === 'pi') return relocatePiAssistantThread(thread, directory);
  return false;
}

/**
 * Keeps provider-managed background hosts alive for providers with active
 * tool-reporting assistant tasks, and tears them down on shutdown.
 * Used by Personal Agent's background worker via `providers/index.ts`.
 */
export function maintainAssistantBackgroundHosts(activeProviders: ReadonlySet<string>, forceStop = false): void {
  maintainOpenCodeBackgroundHost(!forceStop && activeProviders.has('opencode'), forceStop);
}
