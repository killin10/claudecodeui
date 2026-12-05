import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import ProviderLoginModal from '@/modules/provider-auth/ProviderLoginModal';

vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: ({ command }: { command: string }) => <output>{command}</output>,
}));

it('opens the Antigravity terminal login command', () => {
  render(<ProviderLoginModal isOpen onClose={() => {}} provider="antigravity" />);
  expect(screen.getByRole('heading').textContent).toBe('Antigravity CLI Login');
  expect(screen.getByRole('status').textContent).toBe('agy acp --login');
});
