import { useEffect, useId, useState, type ReactNode } from 'react';

import { Button, SettingsCard, SettingsRow, SettingsSection } from '@/shared/ui';
import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { ProviderModelsDefinition } from '@/shared/types';
import { assistantProviders, type AgentExecution, type AgentSettings } from '@shared/personal-agent';

const FIELD_STYLE =
  'block w-full min-w-0 rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60';

function ExecutionField({
  id,
  label,
  compact,
  children,
}: {
  id: string;
  label: string;
  compact: boolean;
  children: ReactNode;
}) {
  if (compact)
    return (
      <div className="min-w-0 space-y-1">
        <label htmlFor={id}>{label}</label>
        {children}
      </div>
    );
  return (
    <SettingsRow
      label={<label htmlFor={id}>{label}</label>}
      className="flex-col items-stretch gap-2 sm:flex-row sm:items-center"
      controlClassName="min-w-0 sm:w-3/5"
    >
      {children}
    </SettingsRow>
  );
}

/** Settings and task details share the executor catalog and its model-specific effort levels. */
export function ExecutionSelect({
  value,
  change,
  compact = true,
}: {
  compact?: boolean;
  value: AgentExecution;
  change: (value: AgentExecution) => void;
}) {
  const id = useId();
  const [catalog, setCatalog] = useState<ProviderModelsDefinition>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void assistantApi<ProviderModelsDefinition>('/models?provider=' + value.provider)
      .then((result) => {
        if (active) setCatalog(result);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [value.provider]);
  const model = catalog?.OPTIONS.find((item) => item.value === (value.model || catalog.DEFAULT));
  const efforts = model?.effort?.values.filter((level) => level.value !== 'default') ?? [];
  return (
    <div className={compact ? 'grid gap-3 text-sm sm:grid-cols-3' : 'divide-y divide-border'}>
      <ExecutionField id={id + 'provider'} label="执行器" compact={compact}>
        <select
          id={id + 'provider'}
          className={FIELD_STYLE}
          value={value.provider}
          onChange={(event) =>
            change({
              provider: event.target.value as AgentExecution['provider'],
              model: '',
              effort: '',
            })
          }
        >
          {Object.entries(assistantProviders).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'model'} label="模型" compact={compact}>
        <select
          id={id + 'model'}
          className={FIELD_STYLE}
          disabled={!catalog}
          value={value.model}
          onChange={(event) => change({ provider: value.provider, model: event.target.value, effort: '' })}
        >
          <option value="">
            {catalog ? '执行器默认 · ' + catalog.DEFAULT : error ? '模型列表不可用' : '正在加载模型…'}
          </option>
          {value.model && !catalog?.OPTIONS.some((item) => item.value === value.model) && (
            <option>{value.model}</option>
          )}
          {catalog?.OPTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label || item.value}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'effort'} label="推理强度（effort）" compact={compact}>
        <select
          id={id + 'effort'}
          className={FIELD_STYLE}
          disabled={!efforts.length}
          value={value.effort}
          onChange={(event) =>
            change({ provider: value.provider, model: value.model, effort: event.target.value })
          }
        >
          <option value="">使用模型默认</option>
          {value.effort && !efforts.some((level) => level.value === value.effort) && (
            <option>{value.effort}</option>
          )}
          {efforts.map((level) => (
            <option key={level.value}>{level.value}</option>
          ))}
        </select>
      </ExecutionField>
      {error && (
        <span className="block p-3 text-sm text-destructive" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

const PERSONAL_FIELDS = [
  { key: 'instructions', label: '全局提示词', hint: '希望助理怎样回答问题、处理任务？', rows: 3 },
  { key: 'profile', label: '个人资料', hint: '例如，你的称呼、工作领域或常用语言。', rows: 2 },
  { key: 'memory', label: '已保存的记忆', hint: '希望助理在以后对话中记住的偏好或约定。', rows: 2 },
] as const;

/** Edits the owner's defaults and preferences together in the assistant's Settings tab. */
export function AssistantSettings() {
  // Compare edits with the last server-confirmed settings, including server normalization.
  const [saved, setSaved] = useState<AgentSettings>();
  const [draft, setDraft] = useState<AgentSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let active = true;
    void assistantApi<AgentSettings>('/settings')
      .then((result) => {
        if (active) {
          setSaved(result);
          setDraft(result);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);
  if (!draft || !saved)
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        正在加载助理设置…
      </p>
    );

  const dirty = (Object.keys(saved) as (keyof AgentSettings)[]).some((key) => saved[key] !== draft[key]);
  function edit(patch: Partial<AgentSettings>) {
    setDraft((previous) => previous && { ...previous, ...patch });
    setError('');
    setNotice('');
  }
  async function submit() {
    if (!dirty || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await assistantApi<AgentSettings>('/settings', {
        ...draft,
        requestId: createClientToken(),
      });
      setSaved(result);
      setDraft(result);
      setNotice('设置已保存');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset disabled={saving} className="min-w-0 space-y-8">
        <SettingsSection title="默认执行" description="用于主对话的下一轮和新建任务。">
          <SettingsCard>
            <ExecutionSelect key={draft.provider} value={draft} change={edit} compact={false} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="个性化">
          <SettingsCard divided>
            {PERSONAL_FIELDS.map(({ key, label, hint, rows }) => (
              <label key={key} className="block space-y-2 px-4 py-4">
                <span className="text-sm font-medium">{label}</span>
                <textarea
                  className={FIELD_STYLE + ' resize-y placeholder:text-muted-foreground'}
                  rows={rows}
                  placeholder={hint}
                  value={draft[key]}
                  onChange={(event) => edit({ [key]: event.target.value })}
                />
              </label>
            ))}
          </SettingsCard>
        </SettingsSection>
        <div className="flex flex-wrap items-center justify-end gap-3 pb-2">
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          )}
          <Button type="submit" disabled={!dirty || saving}>
            {saving ? '保存中…' : '保存设置'}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
