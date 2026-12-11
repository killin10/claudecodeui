import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentSettings } from '@shared/personal-agent';
import { AssistantAvatar } from '@/modules/personal-agent/AssistantAvatar';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { Input, SettingsCard, SettingsRow, SettingsSection } from '@/shared/ui';

/** Identity and context editors share AssistantSettings' unsaved draft. */
export function IdentitySettings({ draft, edit }: { draft: AgentSettings; edit: (patch: Partial<AgentSettings>) => void }) {
  const { t } = useTranslation('assistant');
  const id = useId();
  const online = useOptionalWebSocket()?.isConnected ?? false;
  return (
    <>
      <SettingsSection title={t('assistantIdentity')}>
        <SettingsCard divided>
          <div className="flex items-center gap-3 rounded-t-xl bg-muted/30 p-4">
            <AssistantAvatar state={online ? 'idle' : 'paused'} replying={false} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold">{draft.name || t('title')}</p>
              <p className="text-xs text-muted-foreground">{t(online ? 'common:status.chatConnected' : 'common:status.reconnecting')}</p>
            </div>
            <span className="rounded-full border border-border px-2 py-1 text-xs text-muted-foreground">{t('livePreview')}</span>
          </div>
          <SettingsRow label={t('name')} htmlFor={id} description={t('nameHint')} wideControl>
            <Input id={id} aria-describedby={id + '-hint'} placeholder={t('title')} value={draft.name ?? ''} onChange={e => edit({ name: e.target.value })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('personalization')}>
        <SettingsCard divided>
          {(['instructions', 'profile', 'memory'] as const).map(key => (
            <SettingsRow key={key} label={t(key)} htmlFor={id + key} description={t(key + 'Hint')} wideControl>
              <textarea id={id + key} aria-describedby={id + key + '-hint'} rows={3} value={draft[key]}
                className="block w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={e => edit({ [key]: e.target.value })} />
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
