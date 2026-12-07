import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import PermissionModeCards from '@/modules/settings/tabs/agents-settings/sections/content/PermissionModeCards';
import { ANTIGRAVITY_PERMISSION_MODES, OPENCODE_PERMISSION_MODES } from '@/shared/constants';
import {
  isUserPreferenceSaving,
  readUserPreference,
  saveUserPreferenceImmediate,
  subscribeToUserPreferences,
} from '@/shared/userSettings';

/** Rendered by AgentCategoryContentSection to set the account fallback mode for OpenCode and Antigravity. */
export default function DefaultPermissionModeContent({ provider }: { provider: 'antigravity' | 'opencode' }) {
  const { t } = useTranslation('settings');
  const key = `${provider}DefaultMode` as const;
  const modes = provider === 'opencode' ? OPENCODE_PERMISSION_MODES : ANTIGRAVITY_PERMISSION_MODES;
  // Keep the selected card in sync when account preferences finish loading.
  const mode = useSyncExternalStore(subscribeToUserPreferences, () => readUserPreference<string>(key, ''));
  const saving = useSyncExternalStore(subscribeToUserPreferences, () => isUserPreferenceSaving(key));
  // Tracks whether the most recent immediate save request failed so an inline alert can be shown.
  const [failed, setFailed] = useState(false);
  async function selectMode(value: string) {
    setFailed(false);
    try {
      await saveUserPreferenceImmediate(key, value);
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <PermissionModeCards
        title={t('defaultChatMode.title')}
        description={t('defaultChatMode.description')}
        value={modes.some(value => value === mode) ? mode : ''}
        disabled={saving}
        onChange={selectMode}
        options={[
          { value: '', title: t('defaultChatMode.last'), description: t('defaultChatMode.lastDescription') },
          ...modes.map(value => ({
            value,
            title: t(`chat:codex.modes.${value}`),
            description: t(`defaultChatMode.${provider}.${value}`),
          })),
        ]}
      />
      {failed && <p role="alert" className="text-sm text-destructive">{t('saveStatus.error')}</p>}
    </>
  );
}
