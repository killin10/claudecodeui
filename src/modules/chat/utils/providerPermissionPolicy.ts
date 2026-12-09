import type { LLMProvider, PendingPermissionRequest, PermissionMode, ProviderCapabilities } from '@/shared/types';
import { readUserPreference } from '@/shared/userSettings';

/**
 * Reports whether a pending permission request carries an OpenCode structured
 * form payload, shared by the composer and permission banner so both route it
 * to the interactive form panel consistently.
 */
export function isOpenCodeFormPermissionRequest(
  request: Pick<PendingPermissionRequest, 'input'>,
): boolean {
  return Boolean((request.input as { form?: unknown } | undefined)?.form);
}

/**
 * Reports whether a provider only exposes native effort levels (no editable
 * per-model custom effort list), falling back to Antigravity and Pi until the
 * capability matrix loads.
 */
export function usesNativeEffortLevelsOnly(
  provider: LLMProvider,
  capabilities: Partial<Record<LLMProvider, ProviderCapabilities>> | null,
): boolean {
  return capabilities?.[provider]?.nativeEffortLevelsOnly ?? (provider === 'antigravity' || provider === 'pi');
}

/**
 * Resolves the displayed permission mode for an existing OpenCode session by
 * combining its stored approval policy with the session's native agent name.
 * Used by `useChatProviderState` and `resolveEffectivePermissionMode`.
 */
export function resolveOpenCodeSessionMode(
  savedMode: string | null | undefined,
  nativeAgent: string | null,
  validModes: readonly PermissionMode[],
): PermissionMode {
  const restoredMode = validModes.find((mode) => mode === savedMode) ?? 'default';
  if (nativeAgent === null) return restoredMode;
  return nativeAgent === 'plan' ? 'plan' : restoredMode === 'plan' ? 'default' : restoredMode;
}

/**
 * Reads the account-level default permission mode preference for a provider.
 * Used by `useChatProviderState` inside `useSyncExternalStore`.
 */
export function readProviderConfiguredPermissionMode(provider: LLMProvider): string {
  if (provider === 'codex') {
    return readUserPreference<{ permissionMode?: string } | null>('codexPermissions', null)?.permissionMode ?? '';
  }
  if (provider === 'antigravity' || provider === 'opencode' || provider === 'pi') {
    return readUserPreference<string>(`${provider}DefaultMode`, '');
  }
  return '';
}

/**
 * Reports whether picking a permission mode in the composer should record an
 * explicit scope choice so late reloads or native agent reads do not revert it.
 */
export function shouldTrackExplicitPermissionChoice(
  provider: LLMProvider,
  hasComposerSession: boolean,
): boolean {
  return provider === 'codex' || provider === 'opencode' || provider === 'pi' || (provider === 'antigravity' && !hasComposerSession);
}

/**
 * Reports whether the provider falls back to its sticky per-provider localStorage
 * key when no session/project/account default exists yet.
 */
export function supportsLastPermissionModeFallback(provider: LLMProvider): boolean {
  return provider !== 'codex';
}

/**
 * Computes whether the composer's current permission mode should be forwarded as
 * an explicit override on send (`permissionModeExplicit`).
 */
export function isPermissionModeExplicit(input: {
  provider: LLMProvider;
  hasExplicitScopeChoice: boolean;
  hasComposerSession: boolean;
  hasProjectPermissionMode: boolean;
  configuredMode: string;
  permissionMode: PermissionMode;
}): boolean {
  const {
    provider,
    hasExplicitScopeChoice,
    hasComposerSession,
    hasProjectPermissionMode,
    configuredMode,
    permissionMode,
  } = input;
  if (provider === 'codex' || provider === 'pi') {
    return hasExplicitScopeChoice;
  }
  if (provider === 'opencode') {
    const useConfiguredMode = !hasComposerSession && !hasProjectPermissionMode && configuredMode === permissionMode;
    return hasExplicitScopeChoice || useConfiguredMode;
  }
  return false;
}

/**
 * Pure priority resolver combining explicit user picks, persisted session/project
 * selections, account defaults, sticky last-mode, and OpenCode native agent state.
 */
export function resolveEffectivePermissionMode(input: {
  provider: LLMProvider;
  selectedSessionId?: string | null;
  validModes: readonly PermissionMode[];
  hasExplicitScopeChoice: boolean;
  explicitChoiceMode?: PermissionMode;
  sessionSavedMode?: string | null;
  openCodeNativeAgent: string | null;
  projectPermissionMode?: string | null;
  configuredMode?: string;
  lastMode?: string | null;
  defaultMode: PermissionMode;
}): PermissionMode {
  const {
    provider,
    selectedSessionId,
    validModes,
    hasExplicitScopeChoice,
    explicitChoiceMode,
    sessionSavedMode,
    openCodeNativeAgent,
    projectPermissionMode,
    configuredMode,
    lastMode,
    defaultMode,
  } = input;

  if (provider === 'opencode' && selectedSessionId) {
    // Native OpenCode agent state owns passive resume; an explicit user pick
    // for this scope takes precedence over any late native read or row reload.
    if (hasExplicitScopeChoice && explicitChoiceMode) {
      return explicitChoiceMode;
    }
    return resolveOpenCodeSessionMode(sessionSavedMode, openCodeNativeAgent, validModes);
  }

  const effectiveLastMode = supportsLastPermissionModeFallback(provider) ? lastMode : null;
  const savedMode = [
    explicitChoiceMode,
    sessionSavedMode,
    projectPermissionMode,
    configuredMode,
    effectiveLastMode,
  ].find((mode): mode is PermissionMode => Boolean(mode && validModes.includes(mode as PermissionMode)));

  return savedMode ?? defaultMode;
}
