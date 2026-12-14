import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import '@/modules/i18n';
import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import { api } from '@/shared/api';
import { ALL_PROVIDERS } from '@/shared/constants';
import { useProviderModelCatalogEntry } from '@/shared/hooks/useProviderModelCatalog';
import type { ProviderAuthStatusMap } from '@/shared/types';

vi.mock('@/modules/settings/tabs/agents-settings/sections/content/AccountContent', () => ({ default: () => null }));

test('agent models search, batched edits and exit flush update already-mounted model pickers', async () => {
  const native = [{ value: 'alpha', label: 'Fast' }, { value: 'beta', label: 'Deep' }, { value: 'gamma', label: 'Small' }];
  const catalog = (ids: string[]) => ({ DEFAULT: ids[0] ?? 'alpha', OPTIONS: native.filter(o => !ids.length || ids.includes(o.value)), BUILTIN_OPTIONS: native, VISIBLE_BUILTIN_MODELS: ids });
  vi.spyOn(api.providers, 'capabilities').mockResolvedValue(Response.json({ success: true, data: { providers: [] } }));
  vi.spyOn(api.providers, 'models').mockImplementation(async () => Response.json({ success: true, data: { models: catalog([]) } }));
  vi.spyOn(api.roz, 'models').mockImplementation(async () => Response.json(catalog([])));
  const save = vi.spyOn(api.providers, 'setVisibleBuiltinModels').mockImplementation(async (_p, ids) => Response.json({ success: true, data: { models: catalog(ids) } }));
  const codex = renderHook(() => useProviderModelCatalogEntry('providers', 'codex'));
  const roz = renderHook(() => useProviderModelCatalogEntry('roz', 'claude'));
  const settings = render(<AgentsSettingsTab providerAuthStatus={Object.fromEntries(ALL_PROVIDERS.map(p => [p, {}])) as ProviderAuthStatusMap}
    projects={[]} onProviderLogin={vi.fn()} claudePermissions={{} as never} cursorPermissions={{} as never} codexPermissionMode="default"
    onClaudePermissionsChange={vi.fn()} onCursorPermissionsChange={vi.fn()} onCodexPermissionModeChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('tab', { name: 'Models' }));
  const search = await screen.findByRole('searchbox');
  const input = (value: string) => fireEvent.change(search, { target: { value } });
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('checkbox', { name }));
  input('ALP'); pick(/Fast/);
  input('DEE'); pick(/Deep/);
  input('missing'); expect(screen.getByText('No matching models.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(save).not.toHaveBeenCalled();
  await waitFor(() => expect(roz.result.current.catalog?.OPTIONS).toHaveLength(2));
  expect(roz.result.current.catalog?.OPTIONS).toEqual(native.slice(0, 2));
  expect(save.mock.calls).toEqual([['claude', ['alpha', 'beta'], undefined]]);
  fireEvent.click(screen.getByRole('button', { name: 'Show all models' }));
  fireEvent.click(screen.getByRole('button', { name: /Codex/ }));
  expect(save.mock.calls.at(-1)).toEqual(['claude', [], undefined]);
  await waitFor(() => expect(roz.result.current.catalog?.OPTIONS).toHaveLength(3));
  pick(/Small/); settings.unmount();
  expect(save.mock.calls.at(-1)).toEqual(['codex', ['gamma'], undefined]);
  await waitFor(() => expect(codex.result.current.catalog?.DEFAULT).toBe('gamma'));
});
