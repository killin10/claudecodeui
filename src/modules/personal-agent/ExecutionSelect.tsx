import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { useProviderCapabilities } from '@/shared/hooks/useProviderCapabilities';
import type { ProviderModelsDefinition } from '@/shared/types';
import { assistantProviders } from '@shared/personal-agent';
import type { AgentExecution } from '@shared/personal-agent';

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
  if (compact) {
    return (
      <div className="min-w-0 space-y-1">
        <label htmlFor={id}>{label}</label>
        {children}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-stretch justify-between gap-2 px-4 py-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">
          <label htmlFor={id}>{label}</label>
        </div>
      </div>
      <div className="min-w-0 flex-shrink-0 sm:w-3/5">{children}</div>
    </div>
  );
}

/** Used by AssistantSettings and TaskDetailView to pick an executor, model, effort level, and permission mode. */
export function ExecutionSelect({
  value,
  change,
  compact = true,
}: {
  compact?: boolean;
  value: AgentExecution;
  change: (value: AgentExecution) => void;
}) {
  const { t } = useTranslation('assistant');
  const id = useId();
  const capabilities = useProviderCapabilities();
  const modes = capabilities?.[value.provider]?.permissionModes ?? [];
  // Tracks loaded model catalog and errors tagged by provider so switching providers never flashes stale options.
  const [catalogState, setCatalogState] = useState<{
    provider: AgentExecution['provider'];
    catalog?: ProviderModelsDefinition;
    error: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void api.personalAgent.models(value.provider)
      .then((response) => readApiJson<ProviderModelsDefinition>(response))
      .then((result) => {
        if (active) setCatalogState({ provider: value.provider, catalog: result, error: '' });
      })
      .catch((err) => {
        if (active) setCatalogState({ provider: value.provider, error: err.message });
      });
    return () => {
      active = false;
    };
  }, [value.provider]);

  const catalog = catalogState?.provider === value.provider ? catalogState.catalog : undefined;
  const error = catalogState?.provider === value.provider ? catalogState.error : '';
  const { provider, model: modelId, effort, permissionMode } = value;
  const selection = { provider, model: modelId, effort, permissionMode };
  const model = catalog?.OPTIONS.find((item) => item.value === (value.model || catalog.DEFAULT));
  const efforts = model?.effort?.values.filter((level) => level.value !== 'default') ?? [];
  return (
    <div className={compact ? 'grid gap-3 text-sm sm:grid-cols-2' : 'divide-y divide-border'}>
      <ExecutionField id={id + 'provider'} label={t('executor')} compact={compact}>
        <select
          id={id + 'provider'}
          className={FIELD_STYLE}
          value={value.provider}
          onChange={(event) => {
            const nextProvider = event.target.value as AgentExecution['provider'];
            change({
              provider: nextProvider,
              permissionMode: capabilities?.[nextProvider]?.defaultPermissionMode ?? 'default',
              model: '',
              effort: '',
            });
          }}
        >
          {Object.entries(assistantProviders).map(([providerId, label]) => (
            <option key={providerId} value={providerId}>
              {label}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'model'} label={t('model')} compact={compact}>
        <select
          id={id + 'model'}
          className={FIELD_STYLE}
          disabled={!catalog}
          value={value.model}
          onChange={(event) => change({ ...selection, model: event.target.value, effort: '' })}
        >
          <option value="">
            {catalog ? t('executorDefault', { model: catalog.DEFAULT }) : error ? t('noModels') : t('loadingModels')}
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
      <ExecutionField id={id + 'effort'} label={t('effort')} compact={compact}>
        <select
          id={id + 'effort'}
          className={FIELD_STYLE}
          disabled={!efforts.length}
          value={value.effort}
          onChange={(event) =>
            change({ ...selection, effort: event.target.value })
          }
        >
          <option value="">{t('modelDefault')}</option>
          {value.effort && !efforts.some((level) => level.value === value.effort) && (
            <option>{value.effort}</option>
          )}
          {efforts.map((level) => (
            <option key={level.value} value={level.value}>{level.value}</option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'mode'} label={t('chat:codex.permissionMode')} compact={compact}>
        <select
          id={id + 'mode'}
          className={FIELD_STYLE}
          disabled={!modes.length}
          value={value.permissionMode}
          onChange={(event) => change({ ...selection, permissionMode: event.target.value })}
        >
          {(modes.length ? modes : [value.permissionMode]).map((mode) => (
            <option key={mode} value={mode}>{t('chat:codex.modes.' + mode)}</option>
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
