import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { ANTIGRAVITY_PERMISSION_MODES } from '@/shared/constants';
import { readUserPreference, subscribeToUserPreferences, writeUserPreference } from '@/shared/userSettings';

const readMode = () => readUserPreference<string>('antigravityDefaultMode', '');

/** Account preference used when a chat has no session or project mode yet. */
export default function AntigravityPermissionsContent() {
  const { t } = useTranslation('settings');
  const mode = useSyncExternalStore(subscribeToUserPreferences, readMode);
  return (
    <label className="flex max-w-md flex-col gap-2 text-sm font-medium">
      {t('antigravityDefaultMode')}
      <select className="rounded-md border border-input bg-background p-2" value={mode}
        onChange={(event) => writeUserPreference('antigravityDefaultMode', event.target.value)}>
        <option value="">{t('antigravityLastMode')}</option>
        {ANTIGRAVITY_PERMISSION_MODES.map((value) => (
          <option key={value} value={value}>{t(`chat:codex.modes.${value}`)}</option>
        ))}
      </select>
    </label>
  );
}
