import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import PiPermissionsContent from '@/modules/settings/tabs/agents-settings/sections/content/PiPermissionsContent';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    api: {
      ...(actual.api ?? {}),
      providers: {
        ...(actual.api?.providers ?? {}),
        piSettingsPermissions: () => mocks.list(),
        addPiSettingsPermission: (rule: string) => mocks.add(rule),
        removePiSettingsPermission: (rule: string) => mocks.remove(rule),
      },
    },
  };
});

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('PiPermissionsContent', () => {
  beforeEach(() => {
    mocks.list.mockReset();
    mocks.add.mockReset();
    mocks.remove.mockReset();
  });

  test('loads, adds, and removes saved Pi approval rules', async () => {
    mocks.list.mockResolvedValue(jsonResponse({ rules: ['Bash(git status:*)'] }));
    mocks.add.mockResolvedValue(jsonResponse({ rules: ['Bash(git status:*)', 'Edit'] }));
    mocks.remove.mockResolvedValue(jsonResponse({ rules: ['Bash(git status:*)'] }));

    const view = render(<PiPermissionsContent />);
    await waitFor(() => expect(view.getByText('Bash(git status:*)')).toBeTruthy());

    const input = view.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Edit' } });
    fireEvent.click(view.getByRole('button', { name: /Add|添加/i }));

    await waitFor(() => expect(mocks.add).toHaveBeenCalledWith('Edit'));
    await waitFor(() => expect(view.getByText('Edit')).toBeTruthy());

    fireEvent.click(view.getByRole('button', { name: /Remove rule Edit|删除规则 Edit/i }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('Edit'));
    await waitFor(() => expect(view.queryByText('Edit')).toBeNull());
  });
});
