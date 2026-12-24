import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SessionOptions from '@/modules/sidebar/SessionOptions';

const policy = vi.hoisted(() => ({
  digestExclusion: vi.fn(async () => Response.json({excluded:true,reason:'project',override:null})),
  digestExclude: vi.fn(async () => Response.json({excluded:false,reason:null,override:false})),
}));

vi.mock('@/shared/api', () => ({
  readApiJson: (res: Response) => res.json(),
  api: {
    roz: policy,
    providerSessionId: async () => ({
      ok: true,
      json: async () => ({ data: { sessionId: 'native-session-1' } }),
    }),
    providers: {
      capabilities: async () => ({
        json: async () => ({ success: true, data: { providers: [] } }),
      }),
    },
  },
}));

const t = ((key: string) => key) as TFunction;
const noop = () => {};

const optionsProps = (
  overrides: Partial<ComponentProps<typeof SessionOptions>> = {},
): ComponentProps<typeof SessionOptions> => ({
  sessionId: 'session-1',
  sessionName: 'Session one',
  provider: 'claude',
  projectId: 'project-1',
  isProcessing: false,
  isEditing: false,
  renameDraft: '',
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onArchiveSession: noop,
  onDeleteSession: noop,
  t,
  ...overrides,
});

const openMenu = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Session options for Session one' }));
  });
};

test('reads policy only on open and overrides an excluded project on restore', async () => {
  policy.digestExclusion.mockClear();
  render(<SessionOptions {...optionsProps()} />);
  assert.equal(policy.digestExclusion.mock.calls.length,0);
  await openMenu();
  assert.equal(policy.digestExclusion.mock.calls.length,1);
  await act(async () => fireEvent.click(screen.getByRole('menuitem',{name:'roz:digestIncludeSession'})));
  assert.deepEqual(policy.digestExclude.mock.calls,[['session-1',false]]);
  assert.ok(screen.getByRole('menuitem',{name:'roz:digestExcludeSession'}));
});

test('rename keeps the whole panel interactive, including the space between controls', async () => {
  const rename = {
    onStartEditingSession: vi.fn(), onRenameDraftChange: vi.fn(),
    onSaveEditingSession: vi.fn(), onCancelEditingSession: vi.fn(),
  };
  const props = optionsProps(rename);
  const { rerender } = render(<SessionOptions {...props} />);
  await openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename session' }));
  assert.deepEqual(rename.onStartEditingSession.mock.calls, [['project-1', 'session-1', 'Session one']]);

  rerender(<SessionOptions {...props} isEditing renameDraft="Session one" />);
  const input = screen.getByRole('textbox');
  const panel = input.parentElement!;
  assert.ok(panel.classList.contains('pointer-events-auto'));
  assert.ok(!panel.classList.contains('pointer-events-none'));
  fireEvent.mouseDown(panel);
  fireEvent.change(input, { target: { value: 'Renamed' } });
  assert.deepEqual(rename.onRenameDraftChange.mock.calls, [['Renamed']]);
  rerender(<SessionOptions {...props} isEditing renameDraft="Renamed" />);
  fireEvent.click(screen.getByTitle('tooltips.save'));
  assert.deepEqual(rename.onSaveEditingSession.mock.calls, [['project-1', 'session-1', 'Renamed', 'claude']]);
  assert.equal(rename.onCancelEditingSession.mock.calls.length, 0);
  fireEvent.click(screen.getByTitle('tooltips.cancel'));
  assert.equal(rename.onCancelEditingSession.mock.calls.length, 1);
});

test('the desktop menu offers archive and delete as separate items', async () => {
  render(<SessionOptions {...optionsProps()} />);
  await openMenu();

  const archive = screen.getByRole('menuitem', { name: /Archive session/ });
  const remove = screen.getByRole('menuitem', { name: /Delete session/ });
  assert.equal(screen.queryByRole('menuitem', { name: /Archive or delete/ }), null);
  // Only delete is styled as destructive.
  assert.ok(!/red/.test(archive.className));
  assert.ok(/red/.test(remove.className));
});

test('archive archives directly and delete asks for the permanent delete', async () => {
  const onArchiveSession = vi.fn();
  const onDeleteSession = vi.fn();
  render(<SessionOptions {...optionsProps({ onArchiveSession, onDeleteSession })} />);

  await openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: /Archive session/ }));
  assert.deepEqual(onArchiveSession.mock.calls, [['session-1']]);
  assert.equal(onDeleteSession.mock.calls.length, 0);

  await openMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: /Delete session/ }));
  assert.deepEqual(onDeleteSession.mock.calls, [['session-1', 'Session one']]);
  assert.equal(onArchiveSession.mock.calls.length, 1);
});

test('a running session offers neither archive nor delete', async () => {
  render(<SessionOptions {...optionsProps({ isProcessing: true })} />);
  await openMenu();

  assert.equal(screen.queryByRole('menuitem', { name: /Archive session/ }), null);
  assert.equal(screen.queryByRole('menuitem', { name: /Delete session/ }), null);
});
