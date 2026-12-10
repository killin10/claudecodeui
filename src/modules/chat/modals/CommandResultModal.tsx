import { memo, useMemo, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import {
  Activity,
  BadgeCheck,
  CircleHelp,
  Coins,
  Cpu,
  Gauge,
  Package,
  Plus,
  Search,
  Server,
  Sparkles,
  TerminalSquare,
  Timer,
  Loader2,
  X,
} from 'lucide-react';

import { PROVIDER_DISPLAY_NAMES } from '@/shared/constants';
import { formatModelDisplayLabel, isCliDefaultOption, isCliDefaultSentinel } from '@/shared/utils';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Input } from '@/shared/ui';
import type {
  LLMProvider,
  ProviderModelActions,
  ProviderModelOption,
  ProviderModelsDefinition,CommandModalPayload,CostCommandData,HelpCommandData,ModelCommandData,StatusCommandData
} from '@/shared/types';
import ModelLibraryPanel from '@/modules/chat/modals/ModelLibraryPanel';
import SubscriptionUsagePanel from '@/modules/chat/modals/SubscriptionUsagePanel';

type CommandResultModalProps = {
  payload: CommandModalPayload | null;
  onClose: () => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  activeProvider: LLMProvider;
  activeProviderModel: string;
  /** Whether a pick for this provider is saved on the composer's session, as onSelectProviderModel decides. */
  savesPickOnSession: (provider: LLMProvider) => boolean;
  /** Saves on the session the composer shows, if any, else only as the default. */
  onSelectProviderModel: (
    provider: LLMProvider,
    model: string,
  ) => Promise<{
    scope: 'default' | 'session';
    model: string;
  }>;
};

type CommandEntry = {
  name: string;
  description?: string;
  descriptionKey?: string;
  namespace?: string;
};

const PROVIDER_LABELS: Record<string, string> = PROVIDER_DISPLAY_NAMES;

const FALLBACK_COMMANDS: CommandEntry[] = [
  { name: '/models', descriptionKey: 'chat:misc.fallbackCommands.models' },
  { name: '/cost', descriptionKey: 'chat:misc.fallbackCommands.cost' },
  { name: '/status', descriptionKey: 'chat:misc.fallbackCommands.status' },
  { name: '/memory', descriptionKey: 'chat:misc.fallbackCommands.memory' },
  { name: '/config', descriptionKey: 'chat:misc.fallbackCommands.config' },
  { name: '/help', descriptionKey: 'chat:misc.fallbackCommands.help' },
];

const getProviderLabel = (provider: string | undefined, fallback = 'Unknown') => {
  if (!provider) {
    return fallback;
  }

  return PROVIDER_LABELS[provider] || provider;
};

const formatNumber = (value: number) => {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return value.toLocaleString();
};

function MetricCard({
  label,
  value,
  icon: Icon,
  tone = 'neutral',
  compact = false,
}: {
  label: string;
  value: string;
  icon: typeof Activity;
  tone?: 'neutral' | 'primary' | 'success';
  compact?: boolean;
}) {
  const toneClass =
    tone === 'primary'
      ? 'border-primary/35 bg-primary/10 text-primary'
      : tone === 'success'
        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300'
        : 'border-border/70 bg-background/75 text-muted-foreground';

  return (
    <div
      className={`group rounded-2xl border border-border/70 bg-background/75 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/25 hover:shadow-md ${
        compact ? 'p-3' : 'p-4'
      }`}
    >
      <div className={`inline-flex rounded-xl border ${compact ? 'mb-2 p-1.5' : 'mb-3 p-2'} ${toneClass}`}>
        <Icon className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
      </div>
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">{label}</p>
      <p className={`${compact ? 'mt-0.5 text-[13px]' : 'mt-1 text-sm'} break-all font-semibold text-foreground`}>{value}</p>
    </div>
  );
}

function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="h-10 rounded-xl border-border/70 bg-background/75 pl-9 pr-3 shadow-none focus-visible:ring-primary/40"
      />
    </div>
  );
}

function HelpContent({ data }: { data: HelpCommandData }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const commands = (Array.isArray(data.commands) && data.commands.length > 0
    ? data.commands
    : FALLBACK_COMMANDS) as CommandEntry[];

  const filteredCommands = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return commands;
    }

    return commands.filter((command) => {
      const haystack = `${command.name} ${command.description || ''} ${
        command.descriptionKey ? t(command.descriptionKey) : ''
      } ${command.namespace || ''}`.toLowerCase();
      return haystack.includes(normalized);
    });
  }, [commands, query, t]);

  return (
    <div className="grid h-full min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="flex min-h-0 flex-col gap-3">
        <SearchField value={query} onChange={setQuery} placeholder={t('chat:misc.filterCommands')} />

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="grid gap-2 sm:grid-cols-2">
            {filteredCommands.map((command, index) => (
              <div
                key={`${command.namespace || 'builtin'}-${command.name}`}
                className="settings-content-enter rounded-2xl border border-border/70 bg-background/75 p-3 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/30 hover:bg-muted/25"
                style={{ animationDelay: `${Math.min(index * 18, 160)}ms` }}
              >
                <div className="flex items-start justify-between gap-3">
                  <code className="rounded-lg border border-primary/20 bg-primary/10 px-2 py-1 text-xs font-semibold text-primary">
                    {command.name}
                  </code>
                  <Badge variant="secondary" className="shrink-0 text-[10px] capitalize">
                    {command.namespace || 'builtin'}
                  </Badge>
                </div>
                <p className="mt-3 text-sm leading-5 text-muted-foreground">
                  {command.description
                    || (command.descriptionKey ? t(command.descriptionKey) : t('chat:misc.noDescription'))}
                </p>
              </div>
            ))}
          </div>

          {filteredCommands.length === 0 && (
            <div className="rounded-2xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center text-sm text-muted-foreground">
              {t('chat:misc.commandModal.noMatchingCommands', { defaultValue: 'No commands match that filter.' })}
            </div>
          )}
        </div>
      </div>

      <aside className="space-y-3">
        <div className="rounded-2xl border border-border/70 bg-muted/20 p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
            <TerminalSquare className="h-4 w-4 text-primary" />
            {t('chat:misc.commandModal.syntax', { defaultValue: 'Syntax' })}
          </div>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p><code className="text-foreground">/command arg1 arg2</code></p>
            <p><code className="text-foreground">$ARGUMENTS</code> {t('chat:misc.commandModal.syntaxAllArgs', { defaultValue: 'passes all args.' })}</p>
            <p><code className="text-foreground">$1</code>, <code className="text-foreground">$2</code> {t('chat:misc.commandModal.syntaxPositionalArgs', { defaultValue: 'pass positional args.' })}</p>
            <p><code className="text-foreground">@file</code> {t('chat:misc.commandModal.syntaxFileIncludes', { defaultValue: 'includes file contents.' })}</p>
          </div>
        </div>

        <div className="rounded-2xl border border-primary/25 bg-primary/10 p-4">
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
            <Sparkles className="h-4 w-4 text-primary" />
            {t('chat:misc.commandModal.quickTip', { defaultValue: 'Quick tip' })}
          </div>
          <p className="text-sm leading-5 text-muted-foreground">
            <Trans
              ns="chat"
              i18nKey="misc.commandModal.quickTipBody"
              defaults="Type <code>/</code> in the composer to open the command palette, then use arrows and Enter to run a command."
              components={{ code: <code className="text-foreground" /> }}
            />
          </p>
        </div>
      </aside>
    </div>
  );
}

function ModelsContent({
  data,
  providerModelCatalog,
  providerModelActions,
  activeProvider,
  activeProviderModel,
  savesPickOnSession,
  onSelectProviderModel,
}: {
  data: ModelCommandData;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  activeProvider: LLMProvider;
  activeProviderModel: string;
  savesPickOnSession: CommandResultModalProps['savesPickOnSession'];
  onSelectProviderModel: CommandResultModalProps['onSelectProviderModel'];
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [changingModel, setChangingModel] = useState<string | null>(null);
  const [pendingSessionModel, setPendingSessionModel] = useState<string | null>(null);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [managingModels, setManagingModels] = useState(false);
  const unknownLabel = t('chat:misc.commandModal.unknown', { defaultValue: 'Unknown' });
  const currentProvider = (data?.current?.provider || 'claude') as LLMProvider;
  const currentModel = activeProvider === currentProvider
    ? activeProviderModel
    : pendingSessionModel ?? data?.current?.model ?? unknownLabel;
  const providerLabel = data?.current?.providerLabel || getProviderLabel(currentProvider, unknownLabel);
  const liveDefinition = providerModelCatalog[currentProvider];
  const availableOptions = useMemo<ProviderModelOption[]>(() => {
    if (liveDefinition?.OPTIONS && liveDefinition.OPTIONS.length > 0) {
      return liveDefinition.OPTIONS.filter((option) => !option.presetFor);
    }

    if (Array.isArray(data?.availableOptions) && data.availableOptions.length > 0) {
      return data.availableOptions.filter((option) => !option.presetFor);
    }

    const availableModels = Array.isArray(data?.availableModels) ? data.availableModels : [];
    return availableModels.map((model) => ({ value: model, label: formatModelDisplayLabel(model) }));
  }, [data, liveDefinition]);
  const isModelCliDefault = (modelId: string | null | undefined) => {
    if (!modelId) return false;
    const matched = availableOptions.find((option) => option.value === modelId);
    return matched ? isCliDefaultOption(matched) : isCliDefaultSentinel(modelId);
  };
  const currentIsCliDefault = isModelCliDefault(currentModel);
  const currentModelDisplay = currentIsCliDefault
    ? formatModelDisplayLabel(currentModel, availableOptions)
    : currentModel;
  const pendingSessionModelDisplay = pendingSessionModel && isModelCliDefault(pendingSessionModel)
    ? formatModelDisplayLabel(pendingSessionModel, availableOptions)
    : pendingSessionModel;
  const filteredOptions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return availableOptions;
    }

    return availableOptions.filter((option) => {
      const haystack = `${option.value} ${option.label || ''} ${option.description || ''}`.toLowerCase();
      return haystack.includes(normalized);
    });
  }, [availableOptions, query]);

  // savesPickOnSession changes with the hook's target, which re-renders this.
  const pickSavesOnSession = savesPickOnSession(currentProvider);
  const showSearch = availableOptions.length > 6;

  const handleSelectModel = async (model: string) => {
    setChangingModel(model);
    try {
      const result = await onSelectProviderModel(currentProvider, model);
      const displayModel = isModelCliDefault(result.model)
        ? formatModelDisplayLabel(result.model, availableOptions)
        : result.model;
      if (result.scope === 'session') {
        setPendingSessionModel(result.model);
        setSelectionNotice(t('chat:misc.commandModal.sessionModelNotice', {
          model: displayModel,
          defaultValue: `This session now uses ${displayModel}.`,
        }));
        return;
      }

      setPendingSessionModel(null);
      setSelectionNotice(t('chat:misc.commandModal.defaultModelNotice', {
        provider: providerLabel,
        model: displayModel,
        defaultValue: `Default ${providerLabel} model set to ${displayModel}.`,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : t('chat:misc.modelChangeFailed');
      setSelectionNotice(message);
    } finally {
      setChangingModel(null);
    }
  };

  if (managingModels) {
    return (
      <ModelLibraryPanel
        initialProvider={currentProvider}
        providerModelCatalog={providerModelCatalog}
        actions={providerModelActions}
        onDone={() => setManagingModels(false)}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
            {t('chat:misc.commandModal.activeModel', {
              provider: providerLabel,
              defaultValue: `Active model · ${providerLabel}`,
            })}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={`break-all text-sm font-semibold text-foreground ${currentIsCliDefault ? '' : 'font-mono'}`}>
              {currentModelDisplay}
            </span>
            {pendingSessionModelDisplay && pendingSessionModel !== currentModel && (
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-emerald-500 dark:text-emerald-400">
                {t('chat:misc.commandModal.nextModel', {
                  model: pendingSessionModelDisplay,
                  defaultValue: `→ ${pendingSessionModelDisplay} next`,
                })}
              </span>
            )}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setManagingModels(true)}
          className="h-9 shrink-0 rounded-xl bg-background px-3 text-xs"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('chat:providerSelection.manageModels', { defaultValue: 'Manage models' })}
        </Button>
      </div>

      {showSearch && (
        <SearchField
          value={query}
          onChange={setQuery}
          placeholder={t('chat:misc.commandModal.searchProviderModels', {
            provider: providerLabel,
            defaultValue: `Search ${providerLabel} models...`,
          })}
        />
      )}

      {filteredOptions.length > 0 ? (
        <div className="scrollbar-thin -mr-1 min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="grid gap-2 md:grid-cols-2">
            {filteredOptions.map((option, index) => {
              const isCurrent = option.value === currentModel;
              const isPendingSelection = option.value === pendingSessionModel;
              const isChanging = option.value === changingModel;
              const optionIsCliDefault = isCliDefaultOption(option);
              const displayLabel = option.label || formatModelDisplayLabel(option.value);
              const ariaModel = optionIsCliDefault ? displayLabel : option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => handleSelectModel(option.value)}
                  disabled={Boolean(changingModel)}
                  aria-label={t('chat:misc.commandModal.selectModelAria', {
                    model: ariaModel,
                    defaultValue: `Select model ${ariaModel}`,
                  })}
                  className={`settings-content-enter group flex min-h-16 flex-col rounded-2xl border p-3 text-left shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60 ${
                    isCurrent
                      ? 'border-primary/45 bg-primary/10'
                      : isPendingSelection
                        ? 'border-emerald-500/35 bg-emerald-500/10'
                        : 'border-border/70 bg-background/80 hover:border-primary/30 hover:bg-background'
                  }`}
                  style={{ animationDelay: `${Math.min(index * 14, 180)}ms` }}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="break-words text-sm font-semibold text-foreground">
                      {displayLabel}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {option.isCustom && (
                        <Badge className="rounded-full px-2 py-0 text-[9px]">
                          {t('chat:misc.commandModal.customBadge', { defaultValue: 'Custom' })}
                        </Badge>
                      )}
                      {isCurrent ? (
                        <BadgeCheck className="h-4 w-4 shrink-0 text-primary" />
                      ) : isChanging ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      ) : null}
                    </span>
                  </span>
                  {option.label !== option.value && !optionIsCliDefault && (
                    <span className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{option.value}</span>
                  )}
                  {option.description && (
                    <span className="mt-1 text-xs leading-5 text-muted-foreground">{option.description}</span>
                  )}
                  {isCurrent && (
                    <span className="mt-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">
                      {t('chat:misc.commandModal.currentSelection', { defaultValue: 'Current selection' })}
                    </span>
                  )}
                  {isPendingSelection && !isCurrent && (
                    <span className="mt-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-emerald-500 dark:text-emerald-400">
                      {t('chat:misc.commandModal.sessionModel', { defaultValue: 'Session model' })}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-border bg-background/60 px-4 py-10 text-center text-sm text-muted-foreground">
          {t('chat:misc.commandModal.noMatchingModels', { defaultValue: 'No models match that search.' })}
        </div>
      )}

      {/* Single quiet line of guidance / feedback */}
      <p className="shrink-0 text-[11px] leading-4 text-muted-foreground">
        {selectionNotice ? (
          <span className="text-foreground">{selectionNotice}</span>
        ) : pickSavesOnSession ? (
          t('chat:misc.choiceSavedSession')
        ) : (
          t('chat:misc.choiceSavedDefault')
        )}
      </p>
    </div>
  );
}

function CostContent({ data }: { data: CostCommandData }) {
  const { t } = useTranslation();
  const unknownLabel = t('chat:misc.commandModal.unknown', { defaultValue: 'Unknown' });
  const unavailableLabel = t('chat:misc.commandModal.unavailable', { defaultValue: 'Unavailable' });
  const used = Number(data.tokenUsage?.used ?? 0);
  const total = Number(data.tokenUsage?.total ?? 0);
  const model = data.model ? formatModelDisplayLabel(data.model) : unknownLabel;
  const provider = getProviderLabel(data.provider, data.provider || unknownLabel);
  const hasBreakdown =
    typeof data.tokenBreakdown?.input === 'number' ||
    typeof data.tokenBreakdown?.output === 'number';
  const usageRows = [
    {
      label: t('chat:misc.commandModal.currentContextTokens', { defaultValue: 'Current context tokens' }),
      value: data.tokenUsage?.unsupported
        ? unavailableLabel
        : data.tokenUsage?.contextUnavailable
          ? t('chat:misc.commandModal.awaitingNextRequest', { defaultValue: 'Awaiting next model request' })
          : formatNumber(used),
      icon: Activity,
    },
    ...(data.tokenUsage?.cumulative
      ? [{
        label: t('chat:misc.commandModal.sessionCumulativeTokens', { defaultValue: 'Session cumulative tokens' }),
        value: formatNumber(data.tokenUsage.cumulative.used),
        icon: Coins,
      }]
      : []),
    ...(hasBreakdown
      ? [
          {
            label: t('chat:misc.commandModal.inputTokens', { defaultValue: 'Input tokens' }),
            value: formatNumber(Number(data.tokenBreakdown?.input ?? 0)),
            icon: TerminalSquare,
          },
          {
            label: t('chat:misc.commandModal.outputTokens', { defaultValue: 'Output tokens' }),
            value: formatNumber(Number(data.tokenBreakdown?.output ?? 0)),
            icon: Coins,
          },
        ]
      : [
          {
            label: t('chat:misc.commandModal.breakdown', { defaultValue: 'Breakdown' }),
            value: unavailableLabel,
            icon: TerminalSquare,
          },
        ]),
    {
      label: t('chat:misc.commandModal.contextWindow', { defaultValue: 'Context window' }),
      value: total > 0 ? formatNumber(total) : '—',
      icon: Gauge,
    },
  ];

  return (
    <div className="scrollbar-thin h-full space-y-4 overflow-y-auto pr-1">
      <div className="overflow-hidden rounded-2xl border border-border/70 bg-background/75">
        {usageRows.map((row) => {
          const Icon = row.icon;

          return (
            <div
              key={row.label}
              className="flex items-center justify-between gap-4 border-b border-border/60 px-4 py-3 last:border-b-0"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="truncate text-sm font-medium text-foreground">{row.label}</span>
              </div>
              <span className="shrink-0 font-mono text-sm font-semibold text-foreground">{row.value}</span>
            </div>
          );
        })}
      </div>

      <div className="rounded-2xl border border-border/70 bg-muted/20 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
              {t('chat:misc.commandModal.provider', { defaultValue: 'Provider' })}
            </p>
            <p className="mt-1 text-sm font-semibold text-foreground">{provider}</p>
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
              {t('chat:misc.commandModal.model', { defaultValue: 'Model' })}
            </p>
            <p className={`mt-1 break-all text-sm text-foreground ${isCliDefaultSentinel(data.model) ? '' : 'font-mono'}`}>
              {model}
            </p>
          </div>
        </div>
      </div>

      <SubscriptionUsagePanel />
    </div>
  );
}

function StatusContent({ data }: { data: StatusCommandData }) {
  const { t } = useTranslation();
  const unknownLabel = t('chat:misc.commandModal.unknown', { defaultValue: 'Unknown' });
  const memoryRssMb = data.memoryUsage?.rssMb;
  const rows = [
    { label: t('chat:misc.commandModal.package', { defaultValue: 'Package' }), value: data.packageName || 'claude-code-ui', icon: Package },
    { label: t('chat:misc.commandModal.version', { defaultValue: 'Version' }), value: data.version || unknownLabel, icon: BadgeCheck, tone: 'success' as const },
    { label: t('chat:misc.commandModal.uptime', { defaultValue: 'Uptime' }), value: data.uptime || unknownLabel, icon: Timer },
    { label: t('chat:misc.commandModal.provider', { defaultValue: 'Provider' }), value: getProviderLabel(data.provider, data.provider || unknownLabel), icon: Server, tone: 'primary' as const },
    { label: t('chat:misc.commandModal.model', { defaultValue: 'Model' }), value: data.model ? formatModelDisplayLabel(data.model) : unknownLabel, icon: Cpu },
    { label: 'Node.js', value: data.nodeVersion || unknownLabel, icon: TerminalSquare },
    { label: t('chat:misc.commandModal.platform', { defaultValue: 'Platform' }), value: data.platform || unknownLabel, icon: Activity },
    { label: t('chat:misc.commandModal.memory', { defaultValue: 'Memory' }), value: typeof memoryRssMb === 'number' ? `${memoryRssMb} MB RSS` : unknownLabel, icon: Gauge },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between rounded-3xl border border-emerald-500/25 bg-emerald-500/10 p-4">
        <div className="flex items-center gap-3">
          <span className="relative flex h-3 w-3">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" />
          </span>
          <div>
            <p className="text-sm font-semibold text-foreground">
              {t('chat:misc.commandModal.runtimeOnline', { defaultValue: 'Runtime online' })}
            </p>
            <p className="text-xs text-muted-foreground">
              {data.pid
                ? t('chat:misc.commandModal.processRespondingPid', {
                  pid: data.pid,
                  defaultValue: `Process #${data.pid} is responding.`,
                })
                : t('chat:misc.commandModal.processResponding', {
                  defaultValue: 'Process status is responding.',
                })}
            </p>
          </div>
        </div>
        <Badge className="rounded-full bg-emerald-500 text-white hover:bg-emerald-500">
          {t('chat:misc.commandModal.healthy', { defaultValue: 'Healthy' })}
        </Badge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map((row) => (
          <MetricCard key={row.label} label={row.label} value={String(row.value)} icon={row.icon} tone={row.tone} />
        ))}
      </div>
    </div>
  );
}

/**
 * Rendered by chat's ChatInterface to present the result of a slash command
 * (help, model picker, cost or status) in a modal over the transcript.
 */
function CommandResultModal({
  payload,
  onClose,
  providerModelCatalog,
  providerModelActions,
  activeProvider,
  activeProviderModel,
  savesPickOnSession,
  onSelectProviderModel,
}: CommandResultModalProps) {
  const { t } = useTranslation();
  const isOpen = Boolean(payload);
  const kind = payload?.kind;
  const isModelsModal = kind === 'models';

  const modalMeta = {
    help: {
      eyebrow: t('chat:misc.modalMeta.helpEyebrow'),
      title: t('chat:misc.modalMeta.helpTitle'),
      subtitle: t('chat:misc.modalMeta.helpSubtitle'),
      icon: CircleHelp,
    },
    models: {
      eyebrow: t('chat:misc.modalMeta.modelsEyebrow'),
      title: t('chat:misc.modalMeta.modelsTitle'),
      subtitle: t('chat:misc.modalMeta.modelsSubtitle'),
      icon: Cpu,
    },
    cost: {
      eyebrow: t('chat:misc.modalMeta.costEyebrow'),
      title: t('chat:misc.modalMeta.costTitle'),
      subtitle: t('chat:misc.modalMeta.costSubtitle'),
      icon: Coins,
    },
    status: {
      eyebrow: t('chat:misc.modalMeta.statusEyebrow'),
      title: t('chat:misc.modalMeta.statusTitle'),
      subtitle: t('chat:misc.modalMeta.statusSubtitle'),
      icon: Activity,
    },
  } as const;

  const activeMeta = kind ? modalMeta[kind] : null;
  const HeaderIcon = activeMeta?.icon || Sparkles;

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[min(92dvh,48rem)] w-[calc(100vw-1rem)] max-w-5xl flex-col overflow-hidden rounded-3xl border-border/80 bg-popover/95 p-0 shadow-2xl backdrop-blur-xl sm:w-[min(94vw,64rem)]">
        <DialogTitle>{activeMeta?.title || t('chat:misc.modalMeta.commandResult')}</DialogTitle>

        <div
          className={`flex shrink-0 items-start justify-between gap-3 border-b border-border bg-popover ${
            isModelsModal ? 'px-4 py-3 sm:px-5 sm:py-4' : 'px-4 py-4 sm:px-6 sm:py-5'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground ${
                isModelsModal ? 'h-9 w-9' : 'h-10 w-10'
              }`}
            >
              <HeaderIcon className={isModelsModal ? 'h-4 w-4' : 'h-5 w-5'} />
            </div>
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                {activeMeta?.eyebrow}
              </p>
              <p className="mt-0.5 text-lg font-semibold tracking-tight text-foreground sm:text-xl">
                {activeMeta?.title}
              </p>
              <p className="mt-0.5 max-w-2xl text-sm leading-5 text-muted-foreground">
                {activeMeta?.subtitle}
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="h-8 w-8 shrink-0 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('chat:misc.closeModal')}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="settings-content-enter min-h-0 flex-1 overflow-hidden px-4 py-4 sm:px-6 sm:py-5">
          {payload?.kind === 'help' && <HelpContent data={payload.data as HelpCommandData} />}
          {payload?.kind === 'models' && (
            <ModelsContent
              data={payload.data as ModelCommandData}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              activeProvider={activeProvider}
              activeProviderModel={activeProviderModel}
              savesPickOnSession={savesPickOnSession}
              onSelectProviderModel={onSelectProviderModel}
            />
          )}
          {payload?.kind === 'cost' && <CostContent data={payload.data as CostCommandData} />}
          {payload?.kind === 'status' && <StatusContent data={payload.data as StatusCommandData} />}
        </div>

        <div className="flex shrink-0 flex-col gap-3 border-t border-border/70 bg-muted/20 px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-2">
            <Gauge className="h-3.5 w-3.5" />
            {t('chat:misc.escClosesModal')}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onClose} className="rounded-xl">
            {t('chat:misc.close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Memoized: chat re-renders on every keystroke and this modal is closed for almost all of them. */
export default memo(CommandResultModal);
