import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import '@/modules/i18n';
import AccountSettingsTab from '@/modules/settings/tabs/AccountSettingsTab';
import { api } from '@/shared/api';

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({ user: { username: 'test-account' } }),
}));

it('shows the username as text between the password heading and the first password field', () => {
  render(<AccountSettingsTab />);
  const heading = screen.getByRole('heading', { name: 'Change Password' });
  const username = screen.getByRole('definition');
  expect(username.textContent).toBe('test-account');
  expect(heading.nextElementSibling).toBe(username.closest('dl'));
  expect(username.compareDocumentPosition(screen.getByLabelText('Current password')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Username' })).toBeNull();
});

it('requires matching passwords and clears all fields after a successful change', async () => {
  const change = vi.spyOn(api.auth, 'changePassword').mockResolvedValue(Response.json({ success: true }));
  try {
    render(<AccountSettingsTab />);
    const current = screen.getByLabelText('Current password') as HTMLInputElement;
    const next = screen.getByLabelText('New password') as HTMLInputElement;
    const confirmation = screen.getByLabelText('Confirm new password') as HTMLInputElement;
    fireEvent.change(current, { target: { value: 'original' } });
    fireEvent.change(next, { target: { value: 'updated' } });
    fireEvent.change(confirmation, { target: { value: 'mistyped' } });
    const submit = screen.getByRole('button', { name: 'Change Password' });
    fireEvent.click(submit);
    expect(await screen.findByText('Passwords do not match')).toBeTruthy();
    expect(change).not.toHaveBeenCalled();
    fireEvent.change(confirmation, { target: { value: 'updated' } });
    fireEvent.click(submit);
    expect(await screen.findByText('Password updated')).toBeTruthy();
    expect(change).toHaveBeenCalledWith('original', 'updated');
    expect([current.value, next.value, confirmation.value]).toEqual(['', '', '']);
  } finally {
    change.mockRestore();
  }
});
