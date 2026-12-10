import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import AgentConnectionCard from '@/modules/onboarding/AgentConnectionCard';
import type { ProviderAuthStatus } from '@/shared/types';

const baseStatus = (overrides: Partial<ProviderAuthStatus> = {}): ProviderAuthStatus => ({
  authenticated: false,
  installed: true,
  email: null,
  method: null,
  error: null,
  loading: false,
  ...overrides,
});

describe('AgentConnectionCard', () => {
  it('shows localized CLI-not-installed message and omits Login button when installed is false', () => {
    render(
      <AgentConnectionCard
        provider="antigravity"
        title="Antigravity"
        status={baseStatus({ installed: false, authenticated: false, error: 'agy not found' })}
        connectedClassName="connected"
        iconContainerClassName="icon"
        loginButtonClassName="login"
        onLogin={vi.fn()}
      />,
    );

    expect(screen.getByText('Antigravity CLI is not installed on the server.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('sets type="button" on the Login button when installed and disconnected', () => {
    render(
      <AgentConnectionCard
        provider="pi"
        title="Pi Coding Agent"
        status={baseStatus({ installed: true, authenticated: false })}
        connectedClassName="connected"
        iconContainerClassName="icon"
        loginButtonClassName="login"
        onLogin={vi.fn()}
      />,
    );

    const loginButton = screen.getByRole('button', { name: 'Login' }) as HTMLButtonElement;
    expect(loginButton.type).toBe('button');
  });
});
