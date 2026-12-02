import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/modules/auth';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

/** Local account password form in the Settings dialog. */
export default function AccountSettingsTab() {
  const { t } = useTranslation('settings');
  const { user } = useAuth();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get('newPassword'));
    if (password !== data.get('confirmPassword')) {
      setNotice('account.mismatch');
      return;
    }
    setPending(true);
    setNotice('');
    try {
      await readApiJson(await api.auth.changePassword(String(data.get('currentPassword')), password));
      form.reset();
      setNotice('account.passwordChanged');
    } catch (error) {
      const errors: Record<string, string> = {
        AUTH_PASSWORD_LENGTH: 'account.passwordLength',
        AUTH_PASSWORD_INCORRECT: 'account.incorrect',
      };
      setNotice((error instanceof ApiRequestError && errors[error.code ?? '']) || 'account.passwordFailed');
    } finally {
      setPending(false);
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
      <p role="status" className="text-sm">{notice && t(notice)}</p>
    </form>
  );
}
