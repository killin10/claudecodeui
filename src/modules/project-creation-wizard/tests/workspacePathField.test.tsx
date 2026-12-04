import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import WorkspacePathField from '@/modules/project-creation-wizard/WorkspacePathField';
import { browseFilesystemFolders } from '@/modules/project-creation-wizard/utils/workspaceApi';

vi.mock('@/modules/project-creation-wizard/utils/workspaceApi', () => ({ browseFilesystemFolders: vi.fn() }));

const folders = {
  path: '/tmp',
  suggestions: [
    { name: 'work', path: '/tmp/work' },
    { name: 'workspaces', path: '/tmp/workspaces' },
  ],
};

function Field() {
  const [value, setValue] = useState('/tmp/work');
  return <WorkspacePathField value={value} onChange={setValue} onAdvanceToConfirm={() => {}} />;
}

const finishDebounce = () => act(() => vi.advanceTimersByTimeAsync(200));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(browseFilesystemFolders).mockReset();
});

test('only typing requests suggestions, including after selecting a matching prefix', async () => {
  vi.useFakeTimers();
  vi.mocked(browseFilesystemFolders).mockResolvedValue(folders);
  render(<Field />);
  const input = screen.getByRole('textbox');
  await finishDebounce();
  expect(browseFilesystemFolders).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: '/tmp/wo' } });
  await finishDebounce();
  fireEvent.click(screen.getByRole('button', { name: 'work /tmp/work' }));
  await finishDebounce();
  expect(screen.getByDisplayValue('/tmp/work')).toBe(input);
  expect(browseFilesystemFolders).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('workspaces')).toBeNull();
});

test('Escape dismisses a pending lookup and typing again re-enables suggestions', async () => {
  vi.useFakeTimers();
  let finishLookup!: (result: typeof folders) => void;
  const lookup = new Promise<typeof folders>((resolve) => { finishLookup = resolve; });
  vi.mocked(browseFilesystemFolders).mockReturnValueOnce(lookup).mockResolvedValue(folders);
  render(<Field />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '/tmp/wo' } });
  await finishDebounce();
  expect(browseFilesystemFolders).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(input, { key: 'Escape' });
  await act(async () => finishLookup(folders));
  expect(screen.queryByText('workspaces')).toBeNull();

  fireEvent.change(input, { target: { value: '/tmp/wor' } });
  await finishDebounce();
  expect(screen.getByText('workspaces')).toBeTruthy();
  fireEvent.blur(input);
  expect(screen.queryByText('workspaces')).toBeNull();
});
