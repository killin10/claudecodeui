import { useCallback, useState } from 'react';

import { api, ApiRequestError, readApiJson } from '@/shared/api';

type PasswordNotice = {
  key: string;
  kind: 'error' | 'success';
};

/** Used by `AccountSettingsTab` to submit local password updates and translate API error codes. */
export function useChangePassword() {
  // Locks inputs and submit while the password update request is in flight.
  const [pending, setPending] = useState(false);
  // Displays validation/API error or completion status for the last submission.
  const [notice, setNotice] = useState<PasswordNotice | null>(null);

  const changePassword = useCallback(async (currentPassword: string, newPassword: string, confirmPassword: string): Promise<boolean> => {
    if (newPassword !== confirmPassword) {
      setNotice({ key: 'account.mismatch', kind: 'error' });
      return false;
    }
    setPending(true);
    setNotice(null);
    try {
      await readApiJson(await api.auth.changePassword(currentPassword, newPassword));
      setNotice({ key: 'account.passwordChanged', kind: 'success' });
      return true;
    } catch (error) {
      const errors: Record<string, string> = {
        AUTH_PASSWORD_LENGTH: 'account.passwordLength',
        AUTH_PASSWORD_INCORRECT: 'account.incorrect',
      };
      setNotice({
        key: (error instanceof ApiRequestError && errors[error.code ?? '']) || 'account.passwordFailed',
        kind: 'error',
      });
      return false;
    } finally {
      setPending(false);
    }
  }, []);

  return { pending, notice, changePassword };
}
