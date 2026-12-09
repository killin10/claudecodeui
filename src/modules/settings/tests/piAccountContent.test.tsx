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
  it('displays authStatus.method when email is absent instead of generic Authenticated User', () => {
    render(<AccountContent agent="pi" authStatus={makeStatus({ method: 'oauth' })} onLogin={() => {}} />);

    expect(screen.getByText('oauth')).toBeTruthy();
    expect(screen.queryByText(/authenticated user/i)).toBeNull();
  });

  it('displays api_key method for Pi API-key authentication when email is absent', () => {
    render(<AccountContent agent="pi" authStatus={makeStatus({ method: 'api_key' })} onLogin={() => {}} />);

    expect(screen.getByText('api_key')).toBeTruthy();
    expect(screen.queryByText(/logged in as/i)).toBeNull();
  });
});
