import assert from 'node:assert/strict';

import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ModelLibraryPanel from '@/shared/ui/ModelLibraryPanel';
import { resetUserPreferences } from '@/shared/userSettings';
import type {
  CustomProviderModelInput,
  LLMProvider,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types';

/**
 * Custom models used to carry no effort metadata, so the composer hid its
 * Reasoning section for them (#1294). These tests pin both halves of the fix
 * on the client: the Model Library form declares effort levels (the ones the
 * catalog's `EFFORT_LEVELS` allows), and a catalog entry that carries them
 * drives the composer's effort options.
 */

const CUSTOM_CLAUDE_MODEL: ProviderModelOption = {
  value: 'my-custom-model',
  label: 'My Custom Model',
  recordId: 7,
  isCustom: true,
  effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }] },
};

const CATALOG: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {
  claude: {
    OPTIONS: [
      {
        value: 'default',
        label: 'Default',
        isCustom: false,
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
        },
      },
      {
        value: 'opus',
        label: 'Opus',
        isCustom: false,
        effort: {
          default: 'high',
          values: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }],
        },
      },
      CUSTOM_CLAUDE_MODEL,
    ],
    DEFAULT: 'default',
    EFFORT_LEVELS: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  },
  cursor: {
    OPTIONS: [{ value: 'auto', label: 'Auto', isCustom: false }],
    DEFAULT: 'auto',
    EFFORT_LEVELS: [],
  },
  // What OpenCode serves on a machine with only OpenCode Zen connected: none of
  // the visible built-in models declares effort, yet the provider supports it.
  opencode: {
    OPTIONS: [{ value: 'opencode/gpt-5.5', label: 'GPT 5.5', isCustom: false }],
    DEFAULT: 'opencode/gpt-5.5',
    EFFORT_LEVELS: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
  },
};

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: (provider: LLMProvider) => okJson({
        success: true,
        data: CATALOG[provider] ? { models: CATALOG[provider] } : null,
      }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
    },
  },
}));

const createActions = () => {
  const created: Array<{ provider: LLMProvider; input: CustomProviderModelInput }> = [];
  const updated: Array<{ provider: LLMProvider; input: CustomProviderModelInput }> = [];
  const actions: ProviderModelActions = {
    create: async (provider, input) => {
      created.push({ provider, input });
    },
    update: async (provider, _existing, input) => {
      updated.push({ provider, input });
    },
    remove: async () => {},
    setCustomModelsOnly: async () => {},
    setVisibleBuiltinModels: async () => {},
    refresh: async () => {},
  };
  return { actions, created, updated };
};

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
});

test('the model library declares effort levels for a new custom model', async () => {
  const { actions, created } = createActions();
  render(<ModelLibraryPanel initialProvider="claude" providerModelCatalog={CATALOG} actions={actions} />);

  // Every level the catalog allows is offered, in the server's order.
  const levelButtons = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'].map((level) => (
    screen.getByRole('button', { name: level, pressed: false })
  ));
  assert.equal(levelButtons.length, 6);

  fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'Gateway Claude' } });
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'gateway-claude' } });
  // Ticked out of order on purpose: the payload follows the display order.
  fireEvent.click(screen.getByRole('button', { name: 'max' }));
  fireEvent.click(screen.getByRole('button', { name: 'low' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));

  await waitFor(() => assert.equal(created.length, 1));
  assert.deepEqual(created[0], {
    provider: 'claude',
    input: {
      model: 'Gateway Claude',
      id: 'gateway-claude',
      effort: { values: ['low', 'max'] },
    },
  });
});

test('the model library accepts a model id that contains spaces, but not a tab', async () => {
  const { actions, created } = createActions();
  render(<ModelLibraryPanel initialProvider="claude" providerModelCatalog={CATALOG} actions={actions} />);

  fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'Gateway Sonnet' } });
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'Claude\tSonnet 5.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
  await screen.findByText('Model IDs cannot contain line breaks or tabs.');
  assert.equal(created.length, 0);

  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'Claude Sonnet 5.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
  await waitFor(() => assert.equal(created.length, 1));
  assert.equal(created[0]?.input.id, 'Claude Sonnet 5.5');
});

test('editing a custom model keeps its default level and can clear its levels', async () => {
  const { actions, updated } = createActions();
  render(<ModelLibraryPanel initialProvider="claude" providerModelCatalog={CATALOG} actions={actions} />);

  screen.getByText('Reasoning: low · high');
  fireEvent.click(screen.getByRole('button', { name: 'Edit My Custom Model' }));
  screen.getByRole('button', { name: 'low', pressed: true });
  screen.getByRole('button', { name: 'high', pressed: true });

  fireEvent.click(screen.getByRole('button', { name: 'max' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => assert.equal(updated.length, 1));
  assert.deepEqual(updated[0]?.input.effort, { values: ['low', 'high', 'max'], default: 'high' });

  fireEvent.click(screen.getByRole('button', { name: 'Edit My Custom Model' }));
  fireEvent.click(screen.getByRole('button', { name: 'low' }));
  fireEvent.click(screen.getByRole('button', { name: 'high' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => assert.equal(updated.length, 2));
  assert.equal(updated[1]?.input.effort, null);
});

test('editing a native-discovered custom label preserves its stored effort metadata', async () => {
  const { actions, updated } = createActions();
  const option = { ...CUSTOM_CLAUDE_MODEL, effortReadOnly: true, effort: { values: [{ value: 'deep' }] } };
  render(<ModelLibraryPanel initialProvider="opencode" providerModelCatalog={{ opencode: {
    OPTIONS: [option], DEFAULT: option.value, EFFORT_LEVELS: ['low', 'high'],
  } }} actions={actions} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit My Custom Model' }));
  screen.getByText("Reasoning levels follow this project's OpenCode configuration.");
  assert.equal(screen.queryByRole('button', { name: 'high' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => assert.equal(updated.length, 1));
  assert.equal(Object.prototype.hasOwnProperty.call(updated[0].input, 'effort'), false);
});

test('OpenCode offers its effort levels even when no visible built-in model declares any', async () => {
  const { actions, created } = createActions();
  render(<ModelLibraryPanel initialProvider="opencode" providerModelCatalog={CATALOG} actions={actions} />);

  screen.getByText('Reasoning levels');
  fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'Router model' } });
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'openrouter/router-model' } });
  fireEvent.click(screen.getByRole('button', { name: 'high' }));
  fireEvent.click(screen.getByRole('button', { name: 'none' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));

  await waitFor(() => assert.equal(created.length, 1));
  assert.deepEqual(created[0]?.input.effort, { values: ['none', 'high'] });
});

test('providers without effort support show no effort levels and send none', async () => {
  const { actions, created } = createActions();
  render(<ModelLibraryPanel initialProvider="cursor" providerModelCatalog={CATALOG} actions={actions} />);

  assert.equal(screen.queryByText('Reasoning levels'), null);
  fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'Cursor Custom' } });
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'cursor-custom' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));

  await waitFor(() => assert.equal(created.length, 1));
  assert.equal('effort' in (created[0]?.input ?? {}), false);
});

test('the composer offers exactly the declared levels for a selected custom model', async () => {
  localStorage.setItem('claude-model', 'my-custom-model');
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({ selectedSession: null, selectedProject: null }));

  await waitFor(() => assert.equal(result.current.providerModelsLoading, false));
  assert.equal(result.current.provider, 'claude');
  assert.equal(result.current.currentProviderModel, 'my-custom-model');
  assert.deepEqual(result.current.currentProviderEffortOptions, [{ value: 'low' }, { value: 'high' }]);
});

test('Antigravity model library only offers native model IDs and saves the chosen label', async () => {
  const { actions, created } = createActions();
  const entry = { value: 'neon', label: 'Gemini Neon' };
  render(<ModelLibraryPanel initialProvider="antigravity" providerModelCatalog={{ antigravity: {
    OPTIONS: [entry], DEFAULT: entry.value, NATIVE_MODEL_LIBRARY: { available: [entry], saved: [] },
  } }} actions={actions} />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Model ID' }), { target: { value: entry.value } });
  fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'Daily' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
  await waitFor(() => assert.deepEqual(created, [{ provider: 'antigravity', input: { id: 'neon', model: 'Daily' } }]));
});

test('Pi model library omits redundant parenthetical value when label matches value', () => {
  const { actions } = createActions();
  const sameLabelEntry = { value: 'anthropic/claude-sonnet-4-5', label: 'anthropic/claude-sonnet-4-5' };
  const namedEntry = { value: 'openai/gpt-5', label: 'GPT 5' };
  render(<ModelLibraryPanel initialProvider="pi" providerModelCatalog={{ pi: {
    OPTIONS: [sameLabelEntry, namedEntry],
    DEFAULT: sameLabelEntry.value,
    NATIVE_MODEL_LIBRARY: { available: [sameLabelEntry, namedEntry], saved: [] },
  } }} actions={actions} />);

  const options = Array.from(screen.getByRole('combobox', { name: 'Model ID' }).querySelectorAll('option'))
    .map((option) => option.textContent);
  assert.equal(options.includes('anthropic/claude-sonnet-4-5'), true);
  assert.equal(options.includes('anthropic/claude-sonnet-4-5 (anthropic/claude-sonnet-4-5)'), false);
  assert.equal(options.includes('GPT 5 (openai/gpt-5)'), true);
});

test('ModelLibraryPanel excludes CLI-default sentinels from base-model select and hides sentinel monospace subtitles', () => {
  const { actions } = createActions();
  const sentinel = { value: 'acp-default', label: 'Antigravity CLI default' };
  const concrete = { value: 'neon', label: 'Gemini Neon' };
  render(
    <ModelLibraryPanel
      initialProvider="antigravity"
      providerModelCatalog={{
        antigravity: {
          OPTIONS: [sentinel, concrete],
          DEFAULT: 'acp-default',
          NATIVE_MODEL_LIBRARY: { available: [sentinel, concrete], saved: [] },
        },
      }}
      actions={actions}
    />,
  );

  const selectValues = Array.from(screen.getByRole('combobox', { name: 'Model ID' }).querySelectorAll('option'))
    .map((option) => (option as HTMLOptionElement).value);
  assert.deepEqual(selectValues, ['', 'neon']);
  screen.getByText('Antigravity CLI default');
  assert.equal(screen.queryByText('acp-default'), null);
});
