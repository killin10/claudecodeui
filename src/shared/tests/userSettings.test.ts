import assert from 'node:assert/strict';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

/**
 * The store that replaced a dozen hand-rolled localStorage readers with one
 * server-backed copy. What matters here is the two behaviours the move must not
 * get wrong: an existing install's settings survive the migration, and a read
 * stays synchronous so the first paint is not a flash of defaults.
 *
 * Each test loads a fresh module copy because the store reads its localStorage
 * mirror once at module scope.
 */

type SavedPayload = Record<string, unknown>;

const saved: SavedPayload[] = [];
let serverPreferences: Record<string, unknown> = {};
let preferencesRequestFailed = false;

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: async () => {
        if (preferencesRequestFailed) {
          throw new Error('offline');
        }
        return new Response(JSON.stringify({ success: true, preferences: serverPreferences }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      savePreferences: async (updates: SavedPayload) => {
        saved.push(updates);
        return Response.json({ success: true, preferences: { ...serverPreferences, ...updates } });
      },
    },
  },
}));

const loadStore = async () => {
  vi.resetModules();
  return import('@/shared/userSettings');
};

beforeEach(() => {
  localStorage.clear();
  saved.length = 0;
  serverPreferences = {};
  preferencesRequestFailed = false;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('a write is readable synchronously and reaches the server after the debounce', async () => {
  const store = await loadStore();

  store.writeUserPreference('theme', 'dark');

  assert.equal(store.readUserPreference('theme', 'light'), 'dark');
  assert.deepEqual(saved, [], 'the request must not fire on every keystroke');

  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, [{ theme: 'dark' }]);
});

test('a burst of writes collapses into one request carrying every change', async () => {
  const store = await loadStore();

  store.writeUserPreference('theme', 'dark');
  store.writeUserPreference('userLanguage', 'de');
  store.writeUserPreference('tasksEnabled', true);

  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, [{ theme: 'dark', userLanguage: 'de', tasksEnabled: true }]);
});

test('writing the value a preference already has sends nothing and notifies nobody', async () => {
  const store = await loadStore();
  store.writeUserPreference('theme', 'dark');
  await vi.advanceTimersByTimeAsync(500);
  saved.length = 0;

  const listener = vi.fn();
  store.subscribeToUserPreferences(listener);
  store.writeUserPreference('theme', 'dark');

  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, []);
  expect(listener).not.toHaveBeenCalled();
});

test('a value written in one page load is readable synchronously in the next', async () => {
  const first = await loadStore();
  first.writeUserPreference('theme', 'dark');

  // No hydrate: this is the very first paint of the next load, before any
  // network request could have resolved.
  const second = await loadStore();
  assert.equal(second.readUserPreference('theme', 'light'), 'dark');
});

test('the manual project is mirrored for first paint and follows a later server change', async () => {
  const store = await loadStore();
  assert.equal(store.readUserPreference('lastNewSessionProjectId', ''), '');
  store.writeUserPreference('lastNewSessionProjectId', 'local');
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, [{ lastNewSessionProjectId: 'local' }]);
  const next = await loadStore();
  assert.equal(next.readUserPreference('lastNewSessionProjectId', ''), 'local');
  const changed = vi.fn();
  window.addEventListener(next.USER_PREFERENCES_CHANGED_EVENT, changed, { once: true });
  serverPreferences = { lastNewSessionProjectId: 'remote' };
  await next.hydrateUserPreferences();
  expect(changed).toHaveBeenCalledOnce();
  assert.equal(next.readUserPreference('lastNewSessionProjectId', ''), 'remote');
});

test.each(['', 'picked'])('a slow initial fetch cannot undo a manual pick (mirror: "%s")', async mirror => {
  localStorage.setItem('user-preferences', JSON.stringify({ lastNewSessionProjectId: mirror }));
  serverPreferences = { lastNewSessionProjectId: 'old' };
  const store = await loadStore();
  const loading = store.hydrateUserPreferences();
  store.writeUserPreference('lastNewSessionProjectId', 'picked');
  await loading;
  assert.equal(store.readUserPreference('lastNewSessionProjectId', ''), 'picked');
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, [{ lastNewSessionProjectId: 'picked' }]);
});

test('hydrate adopts the server copy over the local mirror', async () => {
  const store = await loadStore();
  store.writeUserPreference('theme', 'dark');
  await vi.advanceTimersByTimeAsync(500);

  serverPreferences = { theme: 'light' };
  await store.hydrateUserPreferences();

  assert.equal(store.readUserPreference('theme', 'light'), 'light');
  assert.equal(store.hasHydratedUserPreferences(), true);
});

test('a delayed preferences response cannot undo a newly confirmed permission mode', async () => {
  const store = await loadStore();
  const { api } = await import('@/shared/api');
  let resolveRead!: (response: Response) => void;
  const read = vi.spyOn(api.user, 'preferences').mockImplementationOnce(
    () => new Promise<Response>(resolve => { resolveRead = resolve; }),
  );
  const loading = store.hydrateUserPreferences();
  await store.saveUserPreferenceImmediate('antigravityDefaultMode', 'auto');
  resolveRead(new Response(JSON.stringify({ success: true, preferences: { antigravityDefaultMode: 'default' } })));
  await loading;
  expect(store.readUserPreference('antigravityDefaultMode', '')).toBe('auto');
  read.mockRestore();
});

test.each([new Response(null, { status: 503 }), Response.json({})])(
  'a failed or malformed refresh preserves the confirmed OpenCode mode', async response => {
    const store = await loadStore();
    await store.saveUserPreferenceImmediate('opencodeDefaultMode', 'bypassPermissions');
    const reloaded = await loadStore();
    const { api } = await import('@/shared/api');
    vi.spyOn(api.user, 'preferences').mockResolvedValueOnce(response);
    await reloaded.hydrateUserPreferences();
    expect(reloaded.readUserPreference('opencodeDefaultMode', '')).toBe('bypassPermissions');
  },
);

test('an immediate save cancels an older queued debounced write for the same key', async () => {
  const store = await loadStore();
  store.writeUserPreference('opencodeDefaultMode', 'default');
  await store.saveUserPreferenceImmediate('opencodeDefaultMode', 'plan');
  await vi.advanceTimersByTimeAsync(500);
  expect(saved).toEqual([{ opencodeDefaultMode: 'plan' }]);
  expect(store.readUserPreference('opencodeDefaultMode', '')).toBe('plan');
});

test('hydrate seeds a preference the server has never seen from its legacy key', async () => {
  localStorage.setItem('theme', 'dark');
  localStorage.setItem('tasks-enabled', 'true');
  localStorage.setItem('selected-provider', 'codex');
  localStorage.setItem('uiPreferences', JSON.stringify({ showThinking: false }));

  const store = await loadStore();
  await store.hydrateUserPreferences();

  assert.equal(store.readUserPreference('theme', 'light'), 'dark');
  assert.equal(store.readUserPreference('tasksEnabled', false), true);
  assert.equal(store.readUserPreference('selectedProvider', 'claude'), 'codex');
  assert.deepEqual(store.readUserPreference('uiPreferences', {}), { showThinking: false });

  await vi.advanceTimersByTimeAsync(500);
  assert.equal(saved.length, 1, 'the migrated values are pushed up in one request');
  assert.equal((saved[0] as Record<string, unknown>).theme, 'dark');
});

test('hydrate splits the legacy claude-settings blob into permissions and sort order', async () => {
  localStorage.setItem('claude-settings', JSON.stringify({
    allowedTools: ['Read'],
    disallowedTools: ['Bash'],
    skipPermissions: true,
    projectSortOrder: 'date',
    lastUpdated: '2026-01-01T00:00:00.000Z',
  }));

  const store = await loadStore();
  await store.hydrateUserPreferences();

  assert.deepEqual(store.readUserPreference('claudePermissions', null), {
    allowedTools: ['Read'],
    disallowedTools: ['Bash'],
    skipPermissions: true,
  });
  assert.equal(store.readUserPreference('projectSortOrder', 'name'), 'date');
});

test('hydrate reassembles the four separate code-editor keys into one preference', async () => {
  localStorage.setItem('codeEditorWordWrap', 'true');
  localStorage.setItem('codeEditorShowMinimap', 'false');
  localStorage.setItem('codeEditorFontSize', '16');

  const store = await loadStore();
  await store.hydrateUserPreferences();

  assert.deepEqual(store.readUserPreference('codeEditorSettings', null), {
    wordWrap: true,
    showMinimap: false,
    fontSize: '16',
  });
});

test('a legacy value is never allowed to overwrite what the server already holds', async () => {
  localStorage.setItem('theme', 'dark');
  serverPreferences = { theme: 'light' };

  const store = await loadStore();
  await store.hydrateUserPreferences();

  assert.equal(store.readUserPreference('theme', 'light'), 'light');
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(saved, [], 'nothing was migrated, so nothing is pushed up');
});

test('a failed hydrate keeps the mirrored values instead of snapping back to defaults', async () => {
  const store = await loadStore();
  store.writeUserPreference('theme', 'dark');
  await vi.advanceTimersByTimeAsync(500);

  preferencesRequestFailed = true;
  await store.hydrateUserPreferences();

  assert.equal(store.readUserPreference('theme', 'light'), 'dark');
  assert.equal(store.hasHydratedUserPreferences(), false);
});

test('hydrate cancels a write queued before it, so a second device cannot clobber the server', async () => {
  // The failure this pins, observed end to end: on a device with an empty
  // mirror, ThemeProvider started on the system default and queued
  // `theme: light`; hydrate then delivered the stored `dark` and the component
  // stopped writing because the in-memory value already matched — so the stale
  // `light` flushed a moment later and reset the user's theme for every device.
  serverPreferences = { theme: 'dark' };
  const store = await loadStore();

  store.writeUserPreference('theme', 'light');
  await store.hydrateUserPreferences();
  await vi.advanceTimersByTimeAsync(500);

  assert.deepEqual(saved, [], 'the pre-hydrate write must not reach the server');
  assert.equal(store.readUserPreference('theme', null), 'dark');
});

test('hydrate leaves a queued write for a key the server has no answer for', async () => {
  serverPreferences = { theme: 'dark' };
  const store = await loadStore();

  store.writeUserPreference('userLanguage', 'de');
  await store.hydrateUserPreferences();
  await vi.advanceTimersByTimeAsync(500);

  assert.deepEqual(saved, [{ userLanguage: 'de' }]);
});

test('reset clears the copy so the next user does not inherit the previous one', async () => {
  const store = await loadStore();
  store.writeUserPreference('theme', 'dark');

  store.resetUserPreferences();

  assert.equal(store.readUserPreference('theme', 'light'), 'light');
  assert.equal(localStorage.getItem('user-preferences'), null);
});
