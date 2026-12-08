import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/modules/auth';
import { useChangePassword } from '@/modules/settings/hooks/useChangePassword';
import { Button, Input } from '@/shared/ui';

/** Rendered by `Settings` to let the signed-in user update their local account password. */
export default function AccountSettingsTab() {
  const { t } = useTranslation('settings');
  const { user } = useAuth();
  const { pending, notice, changePassword } = useChangePassword();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const changed = await changePassword(
      String(data.get('currentPassword')),
      String(data.get('newPassword')),
      String(data.get('confirmPassword')),
    );
    if (changed) {
      form.reset();
    }
  }

  return (
    <form className="max-w-sm space-y-4" onSubmit={submit}>
      <h3 className="font-semibold">{t('account.changePassword')}</h3>
      {user && (
        <dl className="flex items-baseline gap-2 text-sm">
          <dt className="shrink-0 text-muted-foreground">{t('account.username')}</dt>
          <dd className="min-w-0 break-all">{user.username}</dd>
        </dl>
      )}
      {(['currentPassword', 'newPassword', 'confirmPassword'] as const).map(name => (
        <label key={name} className="block space-y-1 text-sm">
          <span>{t(`account.${name}`)}</span>
          <Input name={name} type="password" autoComplete={name === 'currentPassword' ? 'current-password' : 'new-password'}
            minLength={name === 'currentPassword' ? undefined : 6} required disabled={pending} />
        </label>
      ))}
      <Button type="submit" disabled={pending}>{t('account.changePassword')}</Button>
      {notice && (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={notice.kind === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
        >
          {t(notice.key)}
        </p>
      )}
    </form>
  );
}
