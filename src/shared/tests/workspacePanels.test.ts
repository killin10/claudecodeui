import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createSessionLru, parseWorkspaceFile } from '@/shared/utils';

const open = () => createSessionLru('test:files', parseWorkspaceFile);
const file = { kind: 'file', projectId: 'p', path: '/p/a', line: 8, editorWidth: 470, editorExpanded: true } as const;

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('retains only metadata in recency order across reloads and removes closed panels', () => {
  const cache = open();
  const extra = { ...file, content: 'draft', diffInfo: { new_string: 'snapshot' } };
  for (let i = 0; i < 50; i++) cache.set(String(i), extra);
  cache.get('0');
  cache.set('50', file);
  expect(JSON.stringify(sessionStorage)).not.toMatch(/draft|snapshot/);
  const restored = open();
  expect(restored.get('0')).toEqual(file);
  expect(restored.get('1')).toBeUndefined();
  expect(restored.get('50')).toEqual(file);
  restored.delete('0');
  expect(open().get('0')).toBeUndefined();
});

it.each(['disabled', 'quota', 'bad json', 'bad entry'])('keeps the memory cache usable: %s', failure => {
  if (failure === 'disabled') vi.stubGlobal('sessionStorage', undefined);
  if (failure === 'quota') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error(); });
  if (failure.startsWith('bad')) vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(
    failure === 'bad json' ? '{' : JSON.stringify([['a', { ...file, line: -1 }], ['b', { ...file, editorWidth: 0 }]]),
  );
  const cache = open();
  expect(cache.get('a')).toBeUndefined();
  expect(cache.get('b')).toBeUndefined();
  cache.set('a', file);
  expect(cache.get('a')).toEqual(file);
  cache.delete('a');
  expect(cache.get('a')).toBeUndefined();
});
