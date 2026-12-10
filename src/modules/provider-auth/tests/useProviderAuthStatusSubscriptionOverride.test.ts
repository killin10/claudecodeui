import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useProviderAuthStatus } from '@/modules/provider-auth/hooks/useProviderAuthStatus';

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
});
