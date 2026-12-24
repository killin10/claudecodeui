import { AlertTriangle } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ProviderLoginModal, useProviderAuthStatus } from '@/modules/provider-auth';
import { api } from '@/shared/api';
import { ROZ_DIGEST_CONTROL } from '@/shared/constants';
import { useProviderCapabilities } from '@/shared/hooks/useProviderCapabilities';
import {
  invalidateProviderModelCatalog,
  useProviderModelCatalogEntry,
} from '@/shared/hooks/useProviderModelCatalog';
import { Button, SettingsRow } from '@/shared/ui';
import { formatModelDisplayLabel, isCliDefaultOption, isCliDefaultSentinel } from '@/shared/utils';
import { inheritedPermissionMode, rozProviders } from '@shared/roz';
import type { RozExecution } from '@shared/roz';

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
    <SettingsRow label={label} htmlFor={id} wideControl>{children}</SettingsRow>
  );
}

/** Used by RozSettings and TaskDashboard to pick an executor, model, effort level, and permission mode. */
export function ExecutionSelect({
  value,
  change,
  compact = true,
  draftProviders,
  workspacePath,
}: {
  compact?: boolean;
  draftProviders?: readonly RozExecution['provider'][];
  value: RozExecution;
  change: (value: RozExecution) => void;
  workspacePath?: string;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  const fieldStyle = draftProviders ? `block w-full min-w-0 pr-10 ${ROZ_DIGEST_CONTROL}` : FIELD_STYLE;
  const capabilities = useProviderCapabilities();
  const modes = capabilities?.[value.provider]?.permissionModes ?? [];
  const { providerAuthStatus, checkProviderAuthStatus } = useProviderAuthStatus({ initialLoading: false });
  // Tracks whether the provider login/setup modal is open for the currently selected executor.
  const [loginOpen, setLoginOpen] = useState(false);
  // Tracks which executor's auth status has already been checked so untouched defaults do not warn prematurely.
  const [checkedAuthProvider, setCheckedAuthProvider] = useState<RozExecution['provider'] | null>(null);
  const trimmedWorkspace = workspacePath?.trim() || undefined;
  const catalogEntry = useProviderModelCatalogEntry('roz', value.provider, trimmedWorkspace);

  useEffect(() => {
    if (typeof api.providers?.authStatus !== 'function') return;
    let active = true;
    void checkProviderAuthStatus(value.provider).then(() => {
      if (active) setCheckedAuthProvider(value.provider);
    });
    return () => {
      active = false;
    };
  }, [value.provider, checkProviderAuthStatus]);

  const catalog = catalogEntry.catalog ?? undefined;
  const error = catalogEntry.error ?? '';
  const { provider, model: modelId, effort, permissionMode } = value;
  const selection = { provider, model: modelId, effort, permissionMode };
  const defaultOption = catalog?.OPTIONS.find((item) => item.value === catalog.DEFAULT);
  const defaultIsSentinel = Boolean(
    catalog && (isCliDefaultOption(defaultOption) || isCliDefaultSentinel(catalog.DEFAULT)),
  );
  const selectableModels = catalog?.OPTIONS.filter((item) => {
    if (item.presetFor) return false;
    // Only interactive execution treats an empty selection as the CLI default.
    if (!draftProviders && isCliDefaultOption(item)) return false;
    return true;
  }) ?? [];
  const formattedDefault = catalog?.DEFAULT
    ? formatModelDisplayLabel(catalog.DEFAULT, catalog.OPTIONS)
    : '';
  const defaultLabel = catalog
    ? (catalog.DEFAULT
      ? (defaultIsSentinel
        ? (formattedDefault !== catalog.DEFAULT ? formattedDefault : t('modelDefault'))
        : t('executorDefault', { model: catalog.DEFAULT }))
      : t('modelDefault'))
    : (error ? t('noModels') : t('loadingModels'));
  const model = catalog?.OPTIONS.find((item) => item.value === (value.model || (draftProviders ? '' : catalog.DEFAULT)));
  const selectedModelOption = catalog?.OPTIONS.find((item) => item.value === value.model);
  const selectedModelValue = !draftProviders && (isCliDefaultOption(selectedModelOption) || isCliDefaultSentinel(value.model))
    ? ''
    : value.model;
  const efforts = model && !model.presetFor
    ? (model.effort?.values.filter((level) => level.value !== 'default') ?? [])
    : [];
  const authStatus = checkedAuthProvider === value.provider ? providerAuthStatus[value.provider] : undefined;
  const isMissingCli = authStatus?.installed === false;
  const isUnverifiedAuth = authStatus?.authenticated === null && Boolean(authStatus.error);
  const needsAuthSetup = Boolean(
    authStatus && !authStatus.loading && (isMissingCli || authStatus.authenticated === false || isUnverifiedAuth),
  );
  const readinessMessage = isMissingCli
    ? t('settings:agents.cli.notInstalled', {
      agent: rozProviders[value.provider],
      defaultValue: '{{agent}} CLI is not installed on the server.',
    })
    : (authStatus?.error || t('settings:agents.authStatus.notConnected'));
  return (
    <div className={compact ? 'grid grid-cols-1 gap-3 text-sm' : 'divide-y divide-border'}>
      <ExecutionField id={id + 'provider'} label={t('executor')} compact={compact}>
        {draftProviders?.length === 1 ? (
          <output id={id + 'provider'} className="block text-sm font-medium sm:text-end">
            {rozProviders[draftProviders[0]]}
          </output>
        ) : (
          <select
            id={id + 'provider'}
            className={fieldStyle}
            value={value.provider}
            disabled={!draftProviders && !capabilities}
            onChange={(event) => {
              const nextProvider = event.target.value as RozExecution['provider'];
              const supported = capabilities?.[nextProvider]?.permissionModes;
              if (!draftProviders && !supported) return;
              change({
                provider: nextProvider,
                permissionMode: inheritedPermissionMode(permissionMode, supported ?? []),
                model: '',
                effort: '',
              });
            }}
          >
            {Object.entries(rozProviders).filter(([id]) => !draftProviders || draftProviders.some(p => p === id)).map(([providerId, label]) => (
              <option key={providerId} value={providerId}>
                {label}
              </option>
            ))}
          </select>
        )}
      </ExecutionField>
      <ExecutionField id={id + 'model'} label={t('model')} compact={compact}>
        <select
          id={id + 'model'}
          className={fieldStyle}
          disabled={!catalog}
          value={selectedModelValue}
          onChange={(event) => change({ ...selection, model: event.target.value, effort: '' })}
        >
          <option value="">{draftProviders && catalog ? t('auxiliaryEmpty') : defaultLabel}</option>
          {selectedModelValue && !selectableModels.some((item) => item.value === selectedModelValue) && (
            <option value={selectedModelValue}>{model?.label || selectedModelValue}</option>
          )}
          {selectableModels.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label || item.value}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'effort'} label={t('effort')} compact={compact}>
        <select
          id={id + 'effort'}
          className={fieldStyle}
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
      {!draftProviders && <ExecutionField id={id + 'mode'} label={t('chat:codex.permissionMode')} compact={compact}>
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
      </ExecutionField>}
      {needsAuthSetup && (
        <div
          role="status"
          className={compact
            ? 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200'
            : 'px-4 py-3'}
        >
          <div
            className={compact
              ? 'flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2'
              : 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200'}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
              <span className="break-words">
                {readinessMessage}
              </span>
            </span>
            {!isMissingCli && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => setLoginOpen(true)}
              >
                {t('settings:agents.login.button')}
              </Button>
            )}
          </div>
        </div>
      )}
      {error && (
        <span className={compact ? 'block text-sm text-destructive' : 'block p-3 text-sm text-destructive'} role="alert">
          {error}
        </span>
      )}
      {loginOpen && (
        <ProviderLoginModal
          isOpen={loginOpen}
          onClose={() => {
            setLoginOpen(false);
            if (typeof api.providers?.authStatus === 'function') {
              void checkProviderAuthStatus(value.provider);
            }
            invalidateProviderModelCatalog(value.provider);
          }}
          provider={value.provider}
          isAuthenticated={Boolean(authStatus?.authenticated)}
        />
      )}
    </div>
  );
}
