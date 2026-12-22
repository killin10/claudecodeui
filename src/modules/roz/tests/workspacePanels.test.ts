import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const open = async () => (await import('@/modules/roz/utils/workspacePanels')).workspacePanels;
const file = { kind: 'file', projectId: 'p', path: '/p/a', line: 8, editorWidth: 470, editorExpanded: true } as const;
const task = { kind: 'task', taskId: 'one', role: 'executor' } as const;

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('preserves an explicit native pin on reload without converting automatic role records', async () => {
  const cache = await open();
  cache.set('roz:1', { ...task, pinnedSessionId: 'historic' });
  cache.set('roz:2', { ...task, pinnedSessionId: '' });
  vi.resetModules();
  const restored = await open();
  expect(restored.get('roz:1')).toEqual({ ...task, pinnedSessionId: 'historic' });
  expect(restored.get('roz:2')).toEqual(task);
});

it('hydrates v1 roles, drops malformed entries and shares one eviction order with files', async () => {
  sessionStorage.setItem('workspace:panels:v1', JSON.stringify([
    ['roz:1', { ...task, role: 'reviewer', extra: 'discard' }],
    ['roz:2', { ...task, taskId: 1 }], ['roz:3', { ...task, role: 'unknown' }],
  ]));
  const cache = await open();
  expect(cache.get('roz:2')).toBeUndefined();
  expect(cache.get('roz:3')).toBeUndefined();
  for (let i = 0; i < 49; i++) cache.set(String(i), file);
  expect(cache.get('roz:1')).toEqual({ ...task, role: 'reviewer' });
  cache.set('49', file);
  vi.resetModules();
  const restored = await open();
  expect(restored.get('0')).toBeUndefined();
  expect(restored.get('1')).toEqual(file);
  expect(restored.get('roz:1')).toEqual({ ...task, role: 'reviewer' });
});

it.each(['reload', 'disabled', 'quota'])('replaces a file with an inspector and back: %s', async mode => {
  if (mode === 'disabled') vi.stubGlobal('sessionStorage', undefined);
  if (mode === 'quota') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error(); });
  const visit = async () => {
    if (mode === 'reload') vi.resetModules();
    return import('@/modules/roz/utils/workspacePanels');
  };
  const first = await visit();
  first.workspaceFiles.set('session:a', file);
  first.workspaceFiles.set('roz:1', file);
  first.workspacePanels.set('roz:1', task);
  const second = await visit();
  expect(second.workspaceFiles.get('roz:1')).toBeUndefined();
  expect(second.workspacePanels.get('roz:1')).toEqual(task);
  second.workspaceFiles.set('roz:1', file);
  const third = await visit();
  expect(third.workspacePanels.get('roz:1')).toEqual(file);
  third.workspaceFiles.delete('roz:1');
  const last = await visit();
  expect(last.workspacePanels.get('roz:1')).toBeUndefined();
  expect(last.workspaceFiles.get('session:a')).toEqual(file);
});
