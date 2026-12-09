import { useId, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ANTIGRAVITY_PERMISSION_MODES, OPENCODE_PERMISSION_MODES, PI_PERMISSION_MODES } from '@/shared/constants';
import {
  isUserPreferenceSaving,
  readUserPreference,
  saveUserPreferenceImmediate,
  subscribeToUserPreferences,
} from '@/shared/userSettings';

/** Rendered by AgentCategoryContentSection to set the account fallback mode for OpenCode, Antigravity, and Pi. */
export default function DefaultPermissionModeContent({ provider }: { provider: 'antigravity' | 'opencode' | 'pi' }) {
  const { t } = useTranslation('settings');
  const group = useId();
  const key = `${provider}DefaultMode` as const;
  const modes = provider === 'opencode'
    ? OPENCODE_PERMISSION_MODES
    : provider === 'pi'
      ? PI_PERMISSION_MODES
      : ANTIGRAVITY_PERMISSION_MODES;
  // Keep the selected card in sync when account preferences finish loading.
  const mode = useSyncExternalStore(subscribeToUserPreferences, () => readUserPreference<string>(key, ''));
  const saving = useSyncExternalStore(subscribeToUserPreferences, () => isUserPreferenceSaving(key));
  // Tracks whether the most recent immediate save request failed so an inline alert can be shown.
  const [failed, setFailed] = useState(false);
  const selectedValue = modes.some(value => value === mode) ? mode : '';
  const options = [
    { value: '', title: t('defaultChatMode.last'), description: t('defaultChatMode.lastDescription') },
    ...modes.map(value => ({
      value,
      title: t(`chat:codex.modes.${value}`),
      description: t(`defaultChatMode.${provider}.${value}`),
    })),
  ];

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
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <legend className="flex items-center gap-3 text-lg font-medium">
          <Shield aria-hidden="true" className="h-5 w-5 text-green-500" />
          {t('defaultChatMode.title')}
        </legend>
        <p className="text-sm text-muted-foreground">{t('defaultChatMode.description')}</p>
        {options.map(option => {
          const warning = option.value === 'bypassPermissions';
          let style = 'border-border bg-card/50';
          if (option.value === selectedValue) {
            style = 'border-border bg-accent';
            if (option.value === 'auto') style = 'border-blue-400 bg-blue-50 dark:border-blue-600 dark:bg-blue-900/20';
            if (option.value === 'acceptEdits') style = 'border-green-400 bg-green-50 dark:border-green-600 dark:bg-green-900/20';
            if (option.value === 'plan') style = 'border-primary/40 bg-primary/5';
            if (warning) style = 'border-orange-400 bg-orange-50 dark:border-orange-600 dark:bg-orange-900/20';
          }
          return (
            <label key={option.value} className={`flex cursor-pointer touch-manipulation items-start gap-3 rounded-lg border p-4 ${style}`}>
              <input
                type="radio"
                name={group}
                value={option.value}
                checked={selectedValue === option.value}
                aria-label={option.title}
                aria-describedby={`${group}-${option.value}`}
                onChange={() => selectMode(option.value)}
                className="mt-1 h-4 w-4 shrink-0"
              />
              <span>
                <span className="flex items-center gap-2 font-medium">
                  {option.title}
                  {warning && <AlertTriangle aria-hidden="true" className="h-4 w-4 text-orange-600" />}
                </span>
                <span id={`${group}-${option.value}`} className="text-sm text-muted-foreground">{option.description}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {failed && <p role="alert" className="text-sm text-destructive">{t('saveStatus.error')}</p>}
    </>
  );
}
