import assert from 'node:assert/strict';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { CODEX_PREDEFINED_MODELS } from '@/modules/providers/list/codex/codex-models.provider.js';
import { CURSOR_PREDEFINED_MODELS } from '@/modules/providers/list/cursor/cursor-models.provider.js';
import { piModels, resetPiModelCatalogCache } from '@/modules/providers/list/pi/pi-models.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types.js';

/**
 * Providers with curated catalogs. OpenCode variants are tested against its
 * native catalog in opencode-models.test.ts, including nonstandard variant IDs.
 */
const CURATED_CATALOGS: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {
  claude: CLAUDE_PREDEFINED_MODELS,
  codex: CODEX_PREDEFINED_MODELS,
  cursor: CURSOR_PREDEFINED_MODELS,
};

test('capability effort levels cover every level a curated model declares', () => {
  // Custom models may declare only these levels, so a level added to a curated
  // model has to be added here too, or users could not give it to their own.
  for (const [provider, catalog] of Object.entries(CURATED_CATALOGS) as Array<[LLMProvider, ProviderModelsDefinition]>) {
    const { effortLevels, supportsEffort } = providerCapabilitiesService.getProviderCapabilities(provider);

    assert.equal(supportsEffort, effortLevels.length > 0, `${provider}: supportsEffort disagrees with effortLevels`);
    assert.equal(new Set(effortLevels).size, effortLevels.length, `${provider}: effortLevels lists a level twice`);

    const declaredLevels = new Set(
      catalog.OPTIONS.flatMap((option) => option.effort?.values.map((level) => level.value) ?? []),
    );
    const missingLevels = [...declaredLevels].filter((level) => !effortLevels.includes(level));
    assert.deepEqual(missingLevels, [], `${provider}: effortLevels misses curated levels`);
  }
});


test('only Codex and OpenCode retain background work on a new turn', () => {
  const expected: Record<LLMProvider, boolean> = {
    codex: true, opencode: true, claude: false, pi: false, antigravity: false, cursor: false,
  };
  for (const entry of providerCapabilitiesService.listAllProviderCapabilities()) {
    assert.equal(entry.preservesBackgroundWorkOnNewTurn, expected[entry.provider], entry.provider);
  }
});

test('side question availability matches each provider runtime', () => {
  // Cursor has no headless way to ask on the side; its menu then offers only
  // Queue · Stop / Send anyway.
  const expected: Record<LLMProvider, boolean> = {
    antigravity: true,
    pi: true,
    claude: true,
    codex: true,
    cursor: false,
    opencode: true,
  };
  for (const [provider, supported] of Object.entries(expected) as Array<[LLMProvider, boolean]>) {
    const capabilities = providerCapabilitiesService.getProviderCapabilities(provider) as unknown as Record<string, unknown>;
    assert.equal(capabilities.supportsSideQuestions, supported, `${provider}: supportsSideQuestions`);
  }
});

test('capabilities expose declarative catalogPolicy flags for native-backed providers', () => {
  const byProvider = new Map(
    providerCapabilitiesService.listAllProviderCapabilities().map((entry) => [entry.provider, entry]),
  );

  assert.deepEqual(byProvider.get('antigravity')?.catalogPolicy, {
    usesNativeOptions: true,
    nativeAliasOnly: true,
    allowsCliDefault: true,
  });
  assert.deepEqual(byProvider.get('pi')?.catalogPolicy, {
    usesNativeOptions: true,
    nativeAliasOnly: true,
    allowsCliDefault: true,
  });
  assert.deepEqual(byProvider.get('opencode')?.catalogPolicy, {
    usesNativeOptions: true,
    projectScopedCatalog: true,
  });
  assert.equal(byProvider.get('claude')?.catalogPolicy, undefined);
  assert.equal(byProvider.get('codex')?.catalogPolicy, undefined);
  assert.equal(byProvider.get('cursor')?.catalogPolicy, undefined);
});

test('Pi default model option carries isCliDefault: true', async (t) => {
  const previousPath = process.env.PATH;
  process.env.PATH = '';
  resetPiModelCatalogCache();
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    resetPiModelCatalogCache();
  });

  const catalog = await piModels.getSupportedModels();
  const defaultOption = catalog.OPTIONS.find((option) => option.value === 'pi-default');
  assert.ok(defaultOption);
  assert.equal(defaultOption.isCliDefault, true);
});
