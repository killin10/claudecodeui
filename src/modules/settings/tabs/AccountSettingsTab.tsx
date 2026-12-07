import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/modules/auth';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

type PasswordNotice = {
  key: string;
  kind: 'error' | 'success';
};

/** Local account password form in the Settings dialog. */
export default function AccountSettingsTab() {
  const { t } = useTranslation('settings');
  const { user } = useAuth();
  // Locks inputs and submit while the password update request is in flight.
  const [pending, setPending] = useState(false);
  // Displays validation/API error or completion status for the last submission.
  const [notice, setNotice] = useState<PasswordNotice | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get('newPassword'));
    if (password !== data.get('confirmPassword')) {
      setNotice({ key: 'account.mismatch', kind: 'error' });
      return;
    }
    setPending(true);
    setNotice(null);
    try {
      await readApiJson(await api.auth.changePassword(String(data.get('currentPassword')), password));
      form.reset();
      setNotice({ key: 'account.passwordChanged', kind: 'success' });
    } catch (error) {
      const errors: Record<string, string> = {
        AUTH_PASSWORD_LENGTH: 'account.passwordLength',
        AUTH_PASSWORD_INCORRECT: 'account.incorrect',
      };
      setNotice({
        key: (error instanceof ApiRequestError && errors[error.code ?? '']) || 'account.passwordFailed',
        kind: 'error',
      });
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
