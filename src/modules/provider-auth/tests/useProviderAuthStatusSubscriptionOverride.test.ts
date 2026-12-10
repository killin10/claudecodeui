import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  resetProviderAuthStatusStoreForTests,
  useProviderAuthStatus,
} from '@/modules/provider-auth/hooks/useProviderAuthStatus';
import { setActiveAuthUserKey } from '@/shared/authToken';

// Issue #568: the server reports `subscriptionOverride` on the Claude auth
// status when an API key is bypassing a valid `claude /login` subscription. The
// hook rebuilds the status object field by field, so this pins down that the
// field survives the trip — and stays absent when the server omits it.

const payloads: Record<string, unknown> = {};
let customAuthStatusHandler: ((provider: string) => Promise<Response>) | null = null;

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      authStatus: async (provider: string) => {
        if (customAuthStatusHandler) {
          return customAuthStatusHandler(provider);
        }
        return new Response(
          JSON.stringify({ success: true, data: payloads[provider] ?? {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  },
}));

beforeEach(() => {
  customAuthStatusHandler = null;
  for (const key of Object.keys(payloads)) {
    delete payloads[key];
  }
  setActiveAuthUserKey(null);
  resetProviderAuthStatusStoreForTests();
});

afterEach(() => {
  customAuthStatusHandler = null;
  setActiveAuthUserKey(null);
  resetProviderAuthStatusStoreForTests();
});

describe('useProviderAuthStatus subscription override', () => {
  it('keeps the override the server reports for Claude', async () => {
    payloads.claude = {
      installed: true,
      provider: 'claude',
      authenticated: true,
      email: 'API Key Auth',
      method: 'api_key',
      subscriptionOverride: { variable: 'ANTHROPIC_API_KEY', source: 'process_env', subscriptionEmail: null },
    };

    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));
    await act(async () => {
      await result.current.checkProviderAuthStatus('claude');
    });

    expect(result.current.providerAuthStatus.claude).toEqual({
      authenticated: true,
      installed: true,
      email: 'API Key Auth',
      method: 'api_key',
      error: null,
      loading: false,
      subscriptionOverride: { variable: 'ANTHROPIC_API_KEY', source: 'process_env', subscriptionEmail: null },
    });
  });

  it('leaves the field out when the server does not send one', async () => {
    payloads.claude = {
      installed: true,
      provider: 'claude',
      authenticated: true,
      email: 'someone@example.com',
      method: 'credentials_file',
    };

    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));
    await act(async () => {
      await result.current.checkProviderAuthStatus('claude');
    });

    expect(result.current.providerAuthStatus.claude).toEqual({
      authenticated: true,
      installed: true,
      email: 'someone@example.com',
      method: 'credentials_file',
      error: null,
      loading: false,
    });
    expect('subscriptionOverride' in result.current.providerAuthStatus.claude).toBe(false);
  });
});

// Issue #1529: the auth status also carries the CLI's installed version, which
// Settings -> Agents -> Account shows until the CLI status request answers.
describe('useProviderAuthStatus installed version', () => {
  it('keeps the version the server reports, including an unknown one', async () => {
    payloads.claude = {
      installed: true,
      provider: 'claude',
      installedVersion: '2.1.295',
      authenticated: true,
      email: 'someone@example.com',
      method: 'credentials_file',
    };
    payloads.cursor = {
      installed: true,
      provider: 'cursor',
      installedVersion: null,
      authenticated: false,
      email: null,
      method: null,
    };

    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));
    await act(async () => {
      await result.current.checkProviderAuthStatus('claude');
      await result.current.checkProviderAuthStatus('cursor');
    });

    expect(result.current.providerAuthStatus.claude.installedVersion).toBe('2.1.295');
    expect(result.current.providerAuthStatus.cursor.installedVersion).toBeNull();
    expect('installedVersion' in result.current.providerAuthStatus.cursor).toBe(true);
  });
});

describe('useProviderAuthStatus stale-response race guard', () => {
  it('ignores an earlier slower probe that resolves after a newer post-login auth check', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    customAuthStatusHandler = () => new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });

    try {
      const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));

      let firstPromise!: Promise<unknown>;
      let secondPromise!: Promise<unknown>;
      act(() => {
        firstPromise = result.current.checkProviderAuthStatus('antigravity');
        secondPromise = result.current.checkProviderAuthStatus('antigravity');
      });

      expect(resolvers.length).toBe(2);

      // Newer post-login probe resolves first as authenticated.
      await act(async () => {
        resolvers[1](new Response(
          JSON.stringify({
            success: true,
            data: { installed: true, authenticated: true, email: 'user@example.com', method: 'oauth' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ));
        await secondPromise;
      });
      expect(result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
      expect(result.current.providerAuthStatus.antigravity.email).toBe('user@example.com');

      // Earlier slower probe resolves later with stale unauthenticated status -> must NOT overwrite.
      await act(async () => {
        resolvers[0](new Response(
          JSON.stringify({
            success: true,
            data: { installed: true, authenticated: false, email: null, error: 'Sign in required' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ));
        await firstPromise;
      });
      expect(result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
      expect(result.current.providerAuthStatus.antigravity.email).toBe('user@example.com');
      expect(result.current.providerAuthStatus.antigravity.error).toBeNull();
    } finally {
      customAuthStatusHandler = null;
    }
  });

  it('propagates post-login auth updates across two mounted hook instances while preserving stale-response ordering', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    customAuthStatusHandler = () => new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });

    const settingsHook = renderHook(() => useProviderAuthStatus({ initialLoading: true }));
    const executionSelectHook = renderHook(() => useProviderAuthStatus({ initialLoading: false }));

    // Unchecked providers preserve each caller's initialLoading preference.
    expect(settingsHook.result.current.providerAuthStatus.claude.loading).toBe(true);
    expect(executionSelectHook.result.current.providerAuthStatus.claude.loading).toBe(false);

    // Instance 1 starts an earlier slow probe, then instance 2 runs a post-login check.
    let slowProbe!: Promise<unknown>;
    let postLoginProbe!: Promise<unknown>;
    act(() => {
      slowProbe = settingsHook.result.current.checkProviderAuthStatus('antigravity');
      postLoginProbe = executionSelectHook.result.current.checkProviderAuthStatus('antigravity');
    });

    expect(resolvers.length).toBe(2);
    expect(settingsHook.result.current.providerAuthStatus.antigravity.loading).toBe(true);
    expect(executionSelectHook.result.current.providerAuthStatus.antigravity.loading).toBe(true);

    // Post-login check from ExecutionSelect resolves first -> both mounted hooks update immediately.
    await act(async () => {
      resolvers[1](new Response(
        JSON.stringify({
          success: true,
          data: { installed: true, authenticated: true, email: 'shared@example.com', method: 'oauth' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await postLoginProbe;
    });

    expect(executionSelectHook.result.current.providerAuthStatus.antigravity).toMatchObject({
      authenticated: true,
      email: 'shared@example.com',
      method: 'oauth',
      loading: false,
      error: null,
    });
    expect(settingsHook.result.current.providerAuthStatus.antigravity).toMatchObject({
      authenticated: true,
      email: 'shared@example.com',
      method: 'oauth',
      loading: false,
      error: null,
    });

    // Earlier slower probe from Settings resolves late with stale unauthenticated status -> ignored by both hooks.
    await act(async () => {
      resolvers[0](new Response(
        JSON.stringify({
          success: true,
          data: { installed: true, authenticated: false, email: null, error: 'Sign in required' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await slowProbe;
    });

    expect(settingsHook.result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
    expect(settingsHook.result.current.providerAuthStatus.antigravity.email).toBe('shared@example.com');
    expect(executionSelectHook.result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
    expect(executionSelectHook.result.current.providerAuthStatus.antigravity.error).toBeNull();
  });

  it('clears shared auth status and discards in-flight probes on account switch', async () => {
    setActiveAuthUserKey('user-a');
    payloads.claude = {
      installed: true,
      authenticated: true,
      email: 'user-a@example.com',
      method: 'oauth',
    };

    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));
    await act(async () => {
      await result.current.checkProviderAuthStatus('claude');
    });
    expect(result.current.providerAuthStatus.claude.email).toBe('user-a@example.com');

    // Start an in-flight probe for user-a, then switch to user-b before it resolves.
    let resolvePriorAccount!: (response: Response) => void;
    customAuthStatusHandler = () => new Promise<Response>((resolve) => {
      resolvePriorAccount = resolve;
    });

    let priorProbe!: Promise<unknown>;
    act(() => {
      priorProbe = result.current.checkProviderAuthStatus('codex');
    });

    act(() => {
      setActiveAuthUserKey('user-b');
    });

    expect(result.current.providerAuthStatus.claude.authenticated).toBe(false);
    expect(result.current.providerAuthStatus.claude.email).toBeNull();
    expect(result.current.providerAuthStatus.codex.loading).toBe(false);

    // Resolving user-a's in-flight probe must not populate user-b's store.
    await act(async () => {
      resolvePriorAccount(new Response(
        JSON.stringify({
          success: true,
          data: { installed: true, authenticated: true, email: 'leaked@example.com', method: 'oauth' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ));
      await priorProbe;
    });

    expect(result.current.providerAuthStatus.codex.authenticated).toBe(false);
    expect(result.current.providerAuthStatus.codex.email).toBeNull();
  });
});
