import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import type { ProviderAuthStatus } from '@/shared/types';

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: { providers: { cliStatus: () => new Promise<Response>(() => {}) } },
  };
});

const makeStatus = (overrides: Partial<ProviderAuthStatus> = {}): ProviderAuthStatus => ({
  authenticated: true,
  email: null,
  method: 'oauth',
  error: null,
  loading: false,
  ...overrides,
});

describe('AccountContent for Pi', () => {
  it('formats oauth authStatus.method nicely when email is absent instead of generic Authenticated User', () => {
    render(<AccountContent agent="pi" authStatus={makeStatus({ method: 'oauth' })} onLogin={() => {}} />);

    expect(screen.getByText('OAuth')).toBeTruthy();
    expect(screen.queryByText(/authenticated user/i)).toBeNull();
  });

  it('formats api_key authStatus.method nicely for Pi API-key authentication when email is absent', () => {
    render(<AccountContent agent="pi" authStatus={makeStatus({ method: 'api_key' })} onLogin={() => {}} />);

    expect(screen.getByText('API Key')).toBeTruthy();
    expect(screen.queryByText('api_key')).toBeNull();
    expect(screen.queryByText(/logged in as/i)).toBeNull();
  });

  it('falls back to raw authStatus.method for unrecognized Pi methods and prefers email when present', () => {
    const { rerender } = render(
      <AccountContent agent="pi" authStatus={makeStatus({ method: 'custom_sso' })} onLogin={() => {}} />,
    );
    expect(screen.getByText('custom_sso')).toBeTruthy();

    rerender(
      <AccountContent agent="pi" authStatus={makeStatus({ email: 'dev@example.com', method: 'oauth' })} onLogin={() => {}} />,
    );
    expect(screen.getByText('dev@example.com')).toBeTruthy();
  });

  it('shows the localized CLI-not-installed message and hides the Login button when installed is false', () => {
    render(
      <AccountContent
        agent="pi"
        authStatus={makeStatus({ authenticated: false, installed: false, method: null, error: 'pi not found' })}
        onLogin={() => {}}
      />,
    );

    expect(screen.getByText('Pi CLI is not installed on the server.')).toBeTruthy();
    expect(screen.getByText('Not installed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();
  });
});
