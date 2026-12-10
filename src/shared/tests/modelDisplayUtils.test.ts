import { describe, expect, it } from 'vitest';

import { ALL_PROVIDERS } from '@/shared/constants';
import {
  isProjectScopedCatalog,
  usesNativeAliasOnly,
  usesNativeOptions,
} from '@/shared/hooks/useProviderCapabilities';
import type { ProviderCapabilitiesMap } from '@/shared/types';
import { formatModelDisplayLabel, isCliDefaultOption } from '@/shared/utils';

describe('isCliDefaultOption', () => {
  it('detects declarative isCliDefault flag regardless of value', () => {
    expect(isCliDefaultOption({ value: 'custom-default', isCliDefault: true })).toBe(true);
    expect(isCliDefaultOption({ value: 'claude-sonnet-4-5', isCliDefault: false })).toBe(false);
  });

  it('falls back to legacy CLI-default sentinels when isCliDefault is absent', () => {
    expect(isCliDefaultOption({ value: 'acp-default' })).toBe(true);
    expect(isCliDefaultOption({ value: 'pi-default' })).toBe(true);
    expect(isCliDefaultOption({ value: ' acp-default ' })).toBe(true);
    expect(isCliDefaultOption({ value: 'gpt-5.6-sol' })).toBe(false);
    expect(isCliDefaultOption(null)).toBe(false);
    expect(isCliDefaultOption(undefined)).toBe(false);
  });
});

describe('formatModelDisplayLabel', () => {
  it('prefers matching catalog option label over sentinel fallback and raw value', () => {
    const options = [
      { value: 'acp-default', label: 'Antigravity Default (Catalog)', isCliDefault: true },
      { value: 'custom-default', label: 'Provider Managed Default', isCliDefault: true },
      { value: 'neon', label: 'Gemini Neon' },
    ];

    expect(formatModelDisplayLabel('acp-default', options)).toBe('Antigravity Default (Catalog)');
    expect(formatModelDisplayLabel('custom-default', options)).toBe('Provider Managed Default');
    expect(formatModelDisplayLabel('neon', options)).toBe('Gemini Neon');
  });

  it('falls back to canonical sentinel labels when catalog options are missing or unlabeled', () => {
    expect(formatModelDisplayLabel('acp-default')).toBe('Antigravity CLI default');
    expect(formatModelDisplayLabel('pi-default', [])).toBe('Pi CLI default');
    expect(formatModelDisplayLabel('pi-default', [{ value: 'pi-default', label: '' }])).toBe('Pi CLI default');
  });

  it('returns raw model id for ordinary models and empty string for nullish values', () => {
    expect(formatModelDisplayLabel('claude-sonnet-4-5')).toBe('claude-sonnet-4-5');
    expect(formatModelDisplayLabel('claude-sonnet-4-5', [{ value: 'neon', label: 'Gemini Neon' }])).toBe('claude-sonnet-4-5');
    expect(formatModelDisplayLabel(null)).toBe('');
    expect(formatModelDisplayLabel(undefined)).toBe('');
    expect(formatModelDisplayLabel('')).toBe('');
  });
});

describe('catalogPolicy capability predicates', () => {
  it('provides safe fallback defaults before capabilities load', () => {
    expect(ALL_PROVIDERS).toEqual(['claude', 'cursor', 'codex', 'opencode', 'antigravity', 'pi']);

    expect(usesNativeOptions('opencode', null)).toBe(true);
    expect(usesNativeOptions('antigravity', null)).toBe(true);
    expect(usesNativeOptions('pi', null)).toBe(true);
    expect(usesNativeOptions('claude', null)).toBe(false);

    expect(usesNativeAliasOnly('antigravity', null)).toBe(true);
    expect(usesNativeAliasOnly('pi', null)).toBe(true);
    expect(usesNativeAliasOnly('opencode', null)).toBe(false);
    expect(usesNativeAliasOnly('claude', null)).toBe(false);

    expect(isProjectScopedCatalog('opencode', null)).toBe(true);
    expect(isProjectScopedCatalog('pi', null)).toBe(false);
    expect(isProjectScopedCatalog('claude', null)).toBe(false);
  });

  it('honors declarative catalogPolicy overrides from capabilities', () => {
    const capabilities: ProviderCapabilitiesMap = {
      claude: {
        provider: 'claude',
        permissionModes: ['default'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: true,
        supportsTokenUsage: true,
        catalogPolicy: {
          usesNativeOptions: true,
          nativeAliasOnly: true,
          projectScopedCatalog: true,
        },
      },
      pi: {
        provider: 'pi',
        permissionModes: ['default'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: true,
        supportsTokenUsage: true,
        catalogPolicy: {
          usesNativeOptions: false,
          nativeAliasOnly: false,
          projectScopedCatalog: false,
        },
      },
    };

    expect(usesNativeOptions('claude', capabilities)).toBe(true);
    expect(usesNativeAliasOnly('claude', capabilities)).toBe(true);
    expect(isProjectScopedCatalog('claude', capabilities)).toBe(true);

    expect(usesNativeOptions('pi', capabilities)).toBe(false);
    expect(usesNativeAliasOnly('pi', capabilities)).toBe(false);
    expect(isProjectScopedCatalog('pi', capabilities)).toBe(false);
  });
});
