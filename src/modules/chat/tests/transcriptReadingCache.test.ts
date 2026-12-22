import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const position = { anchor: 'user:m-1', timestamp: '1', anchorOffset: -13, visibleMessageCount: 120, scrollTop: 738 };
const open = async () => (await import('@/modules/chat/utils/transcriptReadingCache')).transcriptReadingCache;

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('persists only 50 most recently used positions across a reload', async () => {
  const cache = await open();
  for (let i = 0; i < 50; i++) cache.set(String(i), position);
  cache.get('0');
  cache.set('50', position);
  vi.resetModules();
  const restored = await open();
  expect(restored.get('0')).toEqual(position);
  expect(restored.get('1')).toBeUndefined();
  expect(restored.get('50')).toEqual(position);
  restored.delete('0');
  vi.resetModules();
  expect((await open()).get('0')).toBeUndefined();
});

it.each(['disabled', 'quota', 'bad json', 'bad entry'])('keeps working in memory: %s', async (failure) => {
  if (failure === 'disabled') vi.stubGlobal('sessionStorage', undefined);
  if (failure === 'quota') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error(); });
  if (failure.startsWith('bad')) vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(
    failure === 'bad json' ? '{' : JSON.stringify([['x', { ...position, scrollTop: null }]]),
  );
  const cache = await open();
  expect(cache.get('x')).toBeUndefined();
  cache.set('x', position);
  expect(cache.get('x')).toEqual(position);
  cache.delete('x');
  expect(cache.get('x')).toBeUndefined();
});
