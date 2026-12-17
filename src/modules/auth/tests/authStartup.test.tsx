import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { AuthProvider } from '@/modules/auth/context/AuthContext';
import ProtectedRoute from '@/modules/auth/ProtectedRoute';
import { getActiveAuthUserKey, setActiveAuthUserKey } from '@/shared/authToken';

// The onboarding module imports the WebGL terminal, which needs a real canvas.
vi.mock('@/modules/onboarding', () => ({ Onboarding: () => <div>onboarding</div> }));

const STATUS = '/api/auth/status';
const USER = '/api/auth/user';
const requests: string[] = [];
let token: string;

function start(intercept: (url: string) => Response | Promise<Response> | undefined) {
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url);
    const reply = intercept(url);
    if (reply) return reply;
    if (url === STATUS) return Response.json({ needsSetup: false });
    if (url === USER) return Response.json({ user: { username: 'mobile' } });
    return Response.json({ hasCompletedOnboarding: true, preferences: {}, drafts: [] });
  });
  return render(<AuthProvider><ProtectedRoute>workspace</ProtectedRoute></AuthProvider>);
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  requests.length = 0;
  const iat = Math.floor(Date.now() / 1000);
  token = `header.${btoa(JSON.stringify({ iat, exp: iat + 3600 })).replace(/=+$/, '')}.signature`;
  localStorage.setItem('auth-token', token);
});

afterEach(() => {
  cleanup();
  setActiveAuthUserKey(null);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

for (const endpoint of [STATUS, USER]) {
  test.each([502, 503, 504, 429, 200])('%s from ' + endpoint + ' with gateway HTML preserves the session', async (status) => {
    start((url) => url === endpoint ? new Response('<html>Gateway</html>', {
      status, headers: { 'X-Auth-Error': 'invalid' },
    }) : undefined);
    await advance(2000);
    expect(localStorage.getItem('auth-token')).toBe(token);
    expect(requests.filter((path) => path === endpoint)).toHaveLength(3);
    if (endpoint === STATUS) expect(requests).not.toContain(USER);
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  test('invalid JSON shape at ' + endpoint + ' is not a rejection', async () => {
    start((url) => url === endpoint ? Response.json({}) : undefined);
    await advance(2000);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(localStorage.getItem('auth-token')).toBe(token);
  });
}

test('a network failure and 503 recover after 500 ms and 1500 ms without showing login', async () => {
  let attempts = 0;
  start((url) => {
    if (url !== USER) return;
    attempts += 1;
    if (attempts === 1) throw new TypeError('offline');
    if (attempts === 2) return Response.json({}, { status: 503 });
  });
  await advance(499);
  expect(attempts).toBe(1);
  expect(screen.getByRole('status')).toBeTruthy();
  await advance(1500);
  expect(attempts).toBe(2);
  expect(screen.getByRole('status')).toBeTruthy();
  await advance(1);
  expect(screen.getByText('workspace')).toBeTruthy();
  expect(localStorage.getItem('auth-token')).toBe(token);
});

test.each(['manual', 'online', 'visible'])('recovers on %s and coalesces concurrent triggers', async (trigger) => {
  let offline = true;
  start((url) => {
    if (url === STATUS && offline) throw new TypeError('offline');
    return undefined;
  });
  await advance(3000);
  const retry = screen.getByRole('button', { name: 'Retry' });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await advance(0);
  expect(requests).toEqual([STATUS, STATUS, STATUS]);
  offline = false;
  visibility.mockReturnValue('visible');
  act(() => {
    if (trigger === 'manual') fireEvent.click(retry);
    if (trigger === 'online') window.dispatchEvent(new Event('online'));
    if (trigger === 'visible') document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  window.dispatchEvent(new Event('online'));
  await advance(0);
  expect(screen.getByText('workspace')).toBeTruthy();
  expect(requests.filter((url) => url === STATUS)).toHaveLength(4);
  expect(localStorage.getItem('auth-token')).toBe(token);
});

test.each([true, false])('user 401 immediately signs out (auth error header: %s)', async (header) => {
  start((url) => url === USER ? Response.json({ error: 'Unauthorized' }, {
    status: 401, headers: header ? { 'X-Auth-Error': 'invalid' } : {},
  }) : undefined);
  await advance(0);
  expect(screen.getByLabelText('Password')).toBeTruthy();
  expect(localStorage.getItem('auth-token')).toBeNull();
  await advance(3000);
  expect(requests).toEqual([STATUS, USER]);
});

test('a non-2xx public status cannot reject the token or start setup even with valid JSON', async () => {
  start(() => Response.json({ needsSetup: true }, { status: 401 }));
  await advance(2000);
  expect(requests).toEqual([STATUS, STATUS, STATUS]);
  expect(localStorage.getItem('auth-token')).toBe(token);
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

test('an unavailable public status without a token waits for manual recovery, not an automatic loop', async () => {
  localStorage.clear();
  start(() => new Response(null, { status: 503 }));
  await advance(3000);
  expect(requests).toEqual([STATUS]);
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

test('an expired token is not retried', async () => {
  vi.advanceTimersByTime(3_700_000);
  start(() => undefined);
  await advance(3000);
  expect(requests).toEqual([STATUS]);
  expect(localStorage.getItem('auth-token')).toBeNull();
  expect(screen.getByLabelText('Password')).toBeTruthy();
});

test('unmount cancels backoff', async () => {
  const view = start(() => new Response(null, { status: 502 }));
  await advance(10);
  view.unmount();
  await advance(3000);
  expect(requests).toEqual([STATUS]);
});

test('an unmounted check cannot expire a session with a late 401', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => { resolve = done; });
  const view = start((url) => url === USER ? pending : undefined);
  await advance(0);
  expect(requests).toEqual([STATUS, USER]);
  view.unmount();
  resolve(new Response(null, { status: 401, headers: { 'X-Auth-Error': 'invalid' } }));
  await advance(0);
  expect(localStorage.getItem('auth-token')).toBe(token);
  expect(getActiveAuthUserKey()).toBeNull();
});
