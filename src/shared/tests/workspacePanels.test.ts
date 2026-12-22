import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const open = async () => (await import('@/shared/utils')).workspacePanels;
const file = { kind: 'file', projectId: 'p', path: '/p/a', line: 8, editorWidth: 470, editorExpanded: true } as const;

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retains only metadata in recency order across reloads and removes closed panels', async () => {
  const cache = await open();
  const extra = { ...file, content: 'draft', diffInfo: { new_string: 'snapshot' } };
  for (let i = 0; i < 50; i++) cache.set(String(i), extra);
  cache.get('0');
  cache.set('roz:1', { kind: 'task', taskId: 't', role: 'reviewer' });
  expect(JSON.stringify(sessionStorage)).not.toMatch(/draft|snapshot/);
  vi.resetModules();
  const restored = await open();
  expect(restored.get('0')).toEqual(file);
  expect(restored.get('1')).toBeUndefined();
  expect(restored.get('roz:1')).toEqual({ kind: 'task', taskId: 't', role: 'reviewer' });
  restored.delete('0');
  vi.resetModules();
  expect((await open()).get('0')).toBeUndefined();
});

it('preserves an explicit native pin on reload without converting automatic role records', async () => {
  const cache = await open();
  const panel = { kind: 'task', taskId: 'one', role: 'executor' } as const;
  cache.set('roz:1', { ...panel, pinnedSessionId: 'historic' });
  cache.set('roz:2', { ...panel, pinnedSessionId: '' });
  vi.resetModules();
  const restored = await open();
  expect(restored.get('roz:1')).toEqual({ ...panel, pinnedSessionId: 'historic' });
  expect(restored.get('roz:2')).toEqual(panel);
});

it.each(['disabled', 'quota', 'bad json', 'bad entry'])('keeps the memory cache usable: %s', async failure => {
  if (failure === 'disabled') vi.stubGlobal('sessionStorage', undefined);
  if (failure === 'quota') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error(); });
  if (failure.startsWith('bad')) vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(
    failure === 'bad json' ? '{' : JSON.stringify([['a', { ...file, line: -1 }], ['b', { kind: 'task', taskId: 1 }]]),
  );
  const cache = await open();
  expect(cache.get('a')).toBeUndefined();
  expect(cache.get('b')).toBeUndefined();
  cache.set('a', file);
  expect(cache.get('a')).toEqual(file);
  cache.delete('a');
  expect(cache.get('a')).toBeUndefined();
});
