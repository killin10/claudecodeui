import { describe, expect, it } from 'vitest';

import { usesNativeEffortLevelsOnly } from '@/shared/hooks/useProviderCapabilities';

import {
  isPermissionModeExplicit,
  resolveEffectivePermissionMode,
  shouldTrackExplicitPermissionChoice,
  supportsLastPermissionModeFallback,
} from '@/modules/chat/utils/providerPermissionPolicy';

describe('providerPermissionPolicy', () => {
  it('resolves explicit user choice ahead of native OpenCode agent on existing sessions', () => {
    expect(
      resolveEffectivePermissionMode({
        provider: 'opencode',
        selectedSessionId: 'sess-1',
        validModes: ['default', 'plan', 'acceptEdits', 'bypassPermissions'],
        hasExplicitScopeChoice: true,
        explicitChoiceMode: 'bypassPermissions',
        sessionSavedMode: 'default',
        openCodeNativeAgent: 'plan',
        defaultMode: 'default',
      }),
    ).toBe('bypassPermissions');

    expect(
      resolveEffectivePermissionMode({
        provider: 'opencode',
        selectedSessionId: 'sess-1',
        validModes: ['default', 'plan', 'acceptEdits', 'bypassPermissions'],
        hasExplicitScopeChoice: false,
        sessionSavedMode: 'default',
        openCodeNativeAgent: 'plan',
        defaultMode: 'default',
      }),
    ).toBe('plan');
  });

  it('ignores sticky last-mode fallback for Codex while honoring it for other providers', () => {
    expect(supportsLastPermissionModeFallback('codex')).toBe(false);
    expect(supportsLastPermissionModeFallback('claude')).toBe(true);
    expect(
      resolveEffectivePermissionMode({
        provider: 'codex',
        validModes: ['default', 'acceptEdits', 'bypassPermissions'],
        hasExplicitScopeChoice: false,
        openCodeNativeAgent: null,
        lastMode: 'bypassPermissions',
        defaultMode: 'default',
      }),
    ).toBe('default');
    expect(
      resolveEffectivePermissionMode({
        provider: 'antigravity',
        validModes: ['default', 'plan', 'acceptEdits', 'bypassPermissions'],
        hasExplicitScopeChoice: false,
        openCodeNativeAgent: null,
        lastMode: 'plan',
        defaultMode: 'default',
      }),
    ).toBe('plan');
  });

  it('tracks explicit permission flags according to provider rules', () => {
    expect(shouldTrackExplicitPermissionChoice('codex', true)).toBe(true);
    expect(shouldTrackExplicitPermissionChoice('pi', true)).toBe(true);
    expect(shouldTrackExplicitPermissionChoice('opencode', true)).toBe(true);
    expect(shouldTrackExplicitPermissionChoice('antigravity', false)).toBe(true);
    expect(shouldTrackExplicitPermissionChoice('antigravity', true)).toBe(false);
    expect(
      isPermissionModeExplicit({
        provider: 'pi',
        hasExplicitScopeChoice: true,
        hasComposerSession: true,
        hasProjectPermissionMode: false,
        configuredMode: 'default',
        permissionMode: 'plan',
      }),
    ).toBe(true);
    expect(
      isPermissionModeExplicit({
        provider: 'pi',
        hasExplicitScopeChoice: false,
        hasComposerSession: true,
        hasProjectPermissionMode: false,
        configuredMode: 'default',
        permissionMode: 'plan',
      }),
    ).toBe(false);
    expect(
      isPermissionModeExplicit({
        provider: 'opencode',
        hasExplicitScopeChoice: false,
        hasComposerSession: false,
        hasProjectPermissionMode: false,
        configuredMode: 'plan',
        permissionMode: 'plan',
      }),
    ).toBe(true);
    expect(
      isPermissionModeExplicit({
        provider: 'claude',
        hasExplicitScopeChoice: true,
        hasComposerSession: false,
        hasProjectPermissionMode: false,
        configuredMode: '',
        permissionMode: 'plan',
      }),
    ).toBe(false);
  });

  it('falls back to native-effort-only for Pi and Antigravity before capabilities hydrate', () => {
    expect(usesNativeEffortLevelsOnly('pi', null)).toBe(true);
    expect(usesNativeEffortLevelsOnly('antigravity', null)).toBe(true);
    expect(usesNativeEffortLevelsOnly('claude', null)).toBe(false);
    expect(usesNativeEffortLevelsOnly('pi', { pi: { nativeEffortLevelsOnly: false } as never })).toBe(false);
  });
});
