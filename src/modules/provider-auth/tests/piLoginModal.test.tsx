import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import enCommon from '@/modules/i18n/locales/en/common.json';
import zhCNCommon from '@/modules/i18n/locales/zh-CN/common.json';
import ProviderLoginModal from '@/modules/provider-auth/ProviderLoginModal';

vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: ({ command }: { command: string }) => <output>{command}</output>,
}));

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

it('shows the localized Pi login hint banner, dialog ARIA attributes, and portals into document.body', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    const piEn = render(<ProviderLoginModal isOpen onClose={() => {}} provider="pi" />, { container: host });
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.parentElement).toBe(document.body);
    expect(host.children.length).toBe(0);
    expect(screen.getByRole('heading').textContent).toBe('Pi CLI Login');
    expect(screen.getByRole('status').textContent).toBe('pi');
    expect(screen.getByRole('note').textContent).toContain(enCommon.misc.piLoginHint);
    piEn.unmount();

    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    const piZh = render(<ProviderLoginModal isOpen onClose={() => {}} provider="pi" />);
    expect(screen.getByRole('heading').textContent).toBe('Pi CLI 登录');
    expect(screen.getByRole('note').textContent).toContain(zhCNCommon.misc.piLoginHint);
    piZh.unmount();

    render(<ProviderLoginModal isOpen onClose={() => {}} provider="claude" />);
    expect(screen.getByRole('heading').textContent).toBe('Claude CLI 登录');
    expect(screen.queryByRole('note')).toBeNull();
  } finally {
    host.remove();
  }
});
