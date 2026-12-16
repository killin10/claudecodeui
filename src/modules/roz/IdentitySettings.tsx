import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { RozSettings } from '@shared/roz';
import { ConsolidationSettings } from '@/modules/roz/ConsolidationSettings';
import { ContextEditor, MemoryTopics } from '@/modules/roz/MemoryTopics';
import { RozAvatar } from '@/modules/roz/RozAvatar';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { Input, SettingsCard, SettingsRow, SettingsSection } from '@/shared/ui';

/** Identity and context editors share RozSettings' unsaved draft. */
export function IdentitySettings({ draft, edit, updateTopics, blocked, reload }: {
  blocked: boolean;
  reload: () => Promise<void>;
  draft: RozSettings;
  edit: (patch: Partial<RozSettings>) => void;
  updateTopics: (topics: RozSettings['memoryTopics']) => void;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  const online = useOptionalWebSocket()?.isConnected ?? false;
  return (
    <>
      <SettingsSection title={t('rozIdentity')}>
        <SettingsCard divided>
          <div className="flex items-center gap-3 rounded-t-xl bg-muted/30 p-4">
            <RozAvatar state={online ? 'idle' : 'paused'} />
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
          {draft.workspacePath && <p className="space-y-1 p-4 text-sm">
            <span className="block font-medium">{t('workDirectory')}</span>
            <code dir="ltr" className="block select-all break-all text-xs">{draft.workspacePath}</code>
          </p>}
          {(['instructions', 'profile', 'memory'] as const).map(key => (
            <ContextEditor key={key} label={t(key)} hint={t(key + 'Hint')} filename={key + '.md'}
              limit={key === 'memory' ? 16384 : 8192} value={draft[key] ?? ''} change={value => edit({ [key]: value })} />
          ))}
          <MemoryTopics topics={draft.memoryTopics ?? []} update={updateTopics} />
        </SettingsCard>
        <ConsolidationSettings draft={draft} edit={edit} blocked={blocked} reload={reload} />
      </SettingsSection>
    </>
  );
}
