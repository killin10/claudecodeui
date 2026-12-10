import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOpenCodePermissions } from '@/shared/hooks/useOpenCodePermissions';
import type {
  AgentSettingsProject,
  OpenCodePermissionRule,
  OpenCodePermissionSettings,
  OpenCodeSavedPermission,
} from '@/shared/types';
import { Button } from '@/shared/ui/Button';
import { Input } from '@/shared/ui/Input';

function RuleList({ rules }: { rules: OpenCodePermissionRule[] }) {
  return <ul className="space-y-1 text-xs">
    {rules.map((rule, index) => <li key={index} className="break-all font-mono">{rule.action} · {rule.resource} → {rule.effect}</li>)}
  </ul>;
}

function RuleEditor({ filename, rules, busy, onChange, save }: {
  filename: string;
  rules: OpenCodePermissionRule[];
  busy: boolean;
  onChange(rules: OpenCodePermissionRule[]): void;
  save(): Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const update = (index: number, patch: Partial<OpenCodePermissionRule>) => {
    onChange(rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule));
  };
  const move = (index: number, offset: number) => {
    const next = [...rules];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    onChange(next);
  };
  return (
    <section className="space-y-3">
      <h4 className="text-sm font-medium">{t('opencodePermissions.userRules', 'User rules')}</h4>
      <p className="break-all text-xs text-muted-foreground">{filename}</p>
      {rules.map((rule, index) => <div key={index} className="flex flex-wrap items-center gap-2 rounded border p-2">
        <Input
          aria-label={`${t('opencodePermissions.action', 'Action')} ${index + 1}`}
          value={rule.action} disabled={busy} className="min-w-24 flex-1"
          onChange={(event) => update(index, { action: event.target.value })}
        />
        <Input
          aria-label={`${t('opencodePermissions.resource', 'Resource')} ${index + 1}`}
          value={rule.resource} disabled={busy} className="min-w-32 flex-1"
          onChange={(event) => update(index, { resource: event.target.value })}
        />
        <select
          aria-label={`${t('opencodePermissions.effect', 'Effect')} ${index + 1}`}
          value={rule.effect} disabled={busy} className="rounded border bg-background p-2 text-sm"
          onChange={(event) => update(index, { effect: event.target.value as OpenCodePermissionRule['effect'] })}
        >
          {(['ask', 'allow', 'deny'] as const).map((effect) => <option key={effect} value={effect}>{effect}</option>)}
        </select>
        <Button size="sm" variant="outline" disabled={busy || index === 0}
          onClick={() => move(index, -1)} aria-label={`${t('opencodePermissions.up', 'Move up')} ${index + 1}`}>↑</Button>
        <Button size="sm" variant="outline" disabled={busy || index === rules.length - 1}
          onClick={() => move(index, 1)} aria-label={`${t('opencodePermissions.down', 'Move down')} ${index + 1}`}>↓</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onChange(rules.filter((_, i) => i !== index))}>
          {t('opencodePermissions.remove', 'Remove')}
        </Button>
      </div>)}
      <div className="flex gap-2">
        <Button variant="outline" disabled={busy} onClick={() => onChange([...rules, { action: '', resource: '*', effect: 'ask' }])}>
          {t('opencodePermissions.add', 'Add rule')}
        </Button>
        <Button disabled={busy || rules.some((rule) => !rule.action.trim() || !rule.resource.trim())} onClick={() => void save()}>
          {t('opencodePermissions.save', 'Save user rules')}
        </Button>
      </div>
    </section>
  );
}

function RuleSources({ settings }: { settings: OpenCodePermissionSettings }) {
  const { t } = useTranslation('settings');
  return <>
    <section className="space-y-3">
      <h4 className="text-sm font-medium">{t('opencodePermissions.sources', 'Native configuration sources (read only)')}</h4>
      <p className="text-xs text-muted-foreground">{settings.directory}</p>
      {settings.sources.map((source, index) => <div key={index} className="space-y-2 rounded border p-3">
        <p className="break-all text-xs">{source.path || t('opencodePermissions.inline', 'Inline configuration')}</p>
        <RuleList rules={source.rules} />
        {source.agents.map((agent) => <div key={agent.name}><p className="text-xs font-medium">Agent: {agent.name}</p><RuleList rules={agent.rules} /></div>)}
      </div>)}
      {!settings.sources.length && <p className="text-sm text-muted-foreground">{t('opencodePermissions.empty', 'No configured rules for this directory.')}</p>}
    </section>
  </>;
}

function SavedApproval({ approval, busy, onChange }: {
  approval: OpenCodeSavedPermission;
  busy: boolean;
  onChange(approval: OpenCodeSavedPermission, rule: Pick<OpenCodeSavedPermission, 'action' | 'resource'> | null): Promise<void>;
}) {
  const { t } = useTranslation('settings');
  // Preserve the edited rule on native validation or transport failures.
  const [draft, setDraft] = useState({ action: approval.action, resource: approval.resource });
  return <div className="space-y-2 rounded border p-3">
    <p className="break-all font-mono text-xs">{approval.action} · {approval.resource} → allow</p>
    <Input aria-label={`${t('opencodePermissions.action')} ${approval.id}`} disabled={busy}
      value={draft.action} onChange={(event) => setDraft({ ...draft, action: event.target.value })} />
    <Input aria-label={`${t('opencodePermissions.resource')} ${approval.id}`} disabled={busy}
      value={draft.resource} onChange={(event) => setDraft({ ...draft, resource: event.target.value })} />
    <div className="flex gap-2">
      <Button disabled={busy || !draft.action.trim() || !draft.resource.trim()} onClick={() => void onChange(approval, draft)}>
        {t('opencodePermissions.updateSaved', 'Update approval')}
      </Button>
      <Button variant="outline" disabled={busy} onClick={() => void onChange(approval, null)}>
        {t('opencodePermissions.revoke', 'Revoke approval')}
      </Button>
    </div>
  </div>;
}

/** Used by the chat (`OpenCodePermissionRecovery`) and settings (`AgentCategoryContentSection`) modules to edit native OpenCode permission rules and saved approvals. */
export function OpenCodePermissionsEditor({ projects, fixedWorkspacePath }: { projects: AgentSettingsProject[]; fixedWorkspacePath?: string }) {
  const { t } = useTranslation('settings');
  // User-selected directory when rendered in global Settings; overridden whenever `fixedWorkspacePath` is supplied.
  const [selectedWorkspacePath, setSelectedWorkspacePath] = useState('');
  const workspacePath = fixedWorkspacePath ?? selectedWorkspacePath;
  const { settings, rules, setRules, status, error, reload, save, changeSaved } = useOpenCodePermissions(workspacePath);
  const busy = status === 'loading' || status === 'saving';
  return <div className="space-y-5">
    <h3 className="font-medium">{t('opencodePermissions.title', 'OpenCode permissions')}</h3>
    <p className="text-sm text-muted-foreground">{t('opencodePermissions.description', 'Edit user rules shared by OpenCode sessions. Later matching rules take precedence; agent and session rules may also apply. Changes apply to new turns.')}</p>
    {fixedWorkspacePath === undefined && <label className="block space-y-1 text-sm">
      <span>{t('opencodePermissions.directory', 'Inspect rules for')}</span>
      <select aria-label={t('opencodePermissions.directory', 'Inspect rules for')} disabled={busy} value={workspacePath} onChange={(event) => {
        setSelectedWorkspacePath(event.target.value);
      }} className="w-full rounded border bg-background p-2">
        <option value="">{t('opencodePermissions.home', 'Home directory')}</option>
        {projects.map((project) => <option key={project.name} value={project.fullPath || project.path}>{project.displayName || project.name}</option>)}
      </select>
    </label>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {busy && <p role="status">{t('opencodePermissions.loading', 'Loading or saving…')}</p>}
    <Button variant="outline" disabled={busy} onClick={reload}>{t('opencodePermissions.reload', 'Reload')}</Button>
    {settings && <>
      <RuleEditor filename={settings.editable.path} rules={rules} busy={busy} onChange={setRules} save={save} />
      <RuleSources settings={settings} />
      <section className="space-y-2">
        <h4 className="text-sm font-medium">{t('opencodePermissions.saved')}</h4>
        {settings.saved.map((approval) => <SavedApproval
          key={`${approval.id}:${approval.action}:${approval.resource}`} approval={approval} busy={busy} onChange={changeSaved}
        />)}
        {!settings.saved.length && <p className="text-sm text-muted-foreground">{t('opencodePermissions.noSaved')}</p>}
      </section>
    </>}
  </div>;
}
