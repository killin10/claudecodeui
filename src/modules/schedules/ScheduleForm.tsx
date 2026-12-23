import { ChevronDown, X } from 'lucide-react';
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { useProviderCapabilities } from '@/shared/hooks/useProviderCapabilities';
import { useProviderModelCatalogEntry } from '@/shared/hooks/useProviderModelCatalog';
import type {
  LLMProvider,
  Schedule,
  ScheduleTargetSession,
} from '@/shared/types';
import { cn, createClientToken, isCliDefaultOption, isCliDefaultSentinel } from '@/shared/utils';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Input, Pill, PillBar } from '@/shared/ui';
import { ScheduleCronHelper } from '@/modules/schedules/ScheduleCronHelper';
import { SchedulePreview } from '@/modules/schedules/SchedulePreview';
import { ScheduleSessionPicker } from '@/modules/schedules/ScheduleSessionPicker';
import {
  buildCron,
  COMMON_TIME_ZONES,
  DEFAULT_CRON_HELPER,
  parseCron,
  listTimeZones,
  localTimeZone,
  quickRunAtValues,
  toZonedInputValue,
  zonedInputValueToIso,
} from '@/modules/schedules/utils/scheduleTiming';

/** The schedule API's permission-mode spelling for each value a provider reports in its own spelling. */
const PERMISSION_MODE_ALIASES: Record<string, string> = {
  default: 'default',
  auto: 'auto',
  plan: 'plan',
  acceptEdits: 'accept-edits',
  bypassPermissions: 'bypass-permissions',
};
const PERMISSION_MODES = ['default', 'auto', 'plan', 'accept-edits', 'bypass-permissions'];

const CONTROL_CLASSES =
  'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

// The full list runs to several hundred zones, so it is rendered only once the
// picker is opened; until then the common zones plus the current one suffice.
// Memoised so typing elsewhere in the form never rebuilds the options.
const TimeZoneSelect = memo(function TimeZoneSelect({
  id, name, value, zones, onChange, className,
}: { id: string; name: string; value: string; zones: string[]; onChange: (zone: string) => void; className: string }) {
  // Whether the user has opened the picker, which is when the full list is worth rendering.
  const [showAll, setShowAll] = useState(false);
  const shown = useMemo(() => (
    showAll ? zones : [...new Set([...COMMON_TIME_ZONES, value])].sort((left, right) => left.localeCompare(right))
  ), [showAll, value, zones]);
  const expand = () => setShowAll(true);
  return (
    <select
      id={id}
      name={name}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onFocus={expand}
      onMouseDown={expand}
      className={className}
    >
      {shown.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
    </select>
  );
});

function Field({ id, label, hint, children }: { id?: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-foreground/80">{label}</label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Used by SchedulesPage inside its editor dialog; retains drafts and previews until saving succeeds. */
export function ScheduleForm({
  task,
  initialSessionId,
  onSaved,
  onClose,
  canCloseRef,
}: {
  task: Schedule | null;
  initialSessionId: string;
  onSaved: () => void;
  onClose: () => void;
  canCloseRef?: Ref<() => boolean>;
}) {
  const { t } = useTranslation('schedules');
  const form = useRef<HTMLFormElement>(null);
  // Retains one idempotency token per logical create payload across retries until inputs change or saving succeeds.
  const createToken = useRef<{ key: string; token: string } | null>(null);
  // Timing mode decides which rule is submitted; the inactive rule is explicitly cleared.
  const [mode, setMode] = useState<'cron' | 'once'>(task?.runAt ? 'once' : 'cron');
  // Prevents duplicate mutations and shows the current save operation.
  const [busy, setBusy] = useState(false);
  // Keeps failures visible while preserving the user's draft.
  const [error, setError] = useState('');
  // Time zone edits must recompute the same rule on the server.
  const [timezone, setTimezone] = useState(task?.timezone ?? localTimeZone());
  // Timing drafts drive automatic preview independently of unrelated form fields.
  // The cron string is the only saved recurring rule; the helper above it just writes this value.
  const [cron, setCron] = useState(task?.cron ?? buildCron(DEFAULT_CRON_HELPER));
  // Explicit custom selection must work even before the user changes a preset's valid cron.
  const [custom, setCustom] = useState(() => !parseCron(cron));
  // Users may inspect the underlying rule and misfire policy without changing frequency.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const isCustom = custom || !parseCron(cron);
  const showAdvanced = advancedOpen || isCustom;
  // The one-time draft is the wall-clock time in the chosen zone, as the picker shows it.
  const [runAtLocal, setRunAtLocal] = useState(task?.runAt ? toZonedInputValue(task.runAt, task.timezone) : '');
  // Misfire policy stays controlled so toggling recurring/once never loses the user's pick.
  const [misfirePolicy, setMisfirePolicy] = useState<'skip' | 'latest'>(task?.misfirePolicy ?? 'skip');
  // Model and permission overrides stay controlled across async catalog loads and provider changes.
  const [model, setModel] = useState(task?.model ?? '');
  const [permissionMode, setPermissionMode] = useState(task?.permissionMode ?? '');
  // The target session, so the model and permission pickers can follow its provider.
  const [session, setSession] = useState<ScheduleTargetSession | null>(null);
  // Tracks the last chosen provider and whether a provider switch still needs permission-mode validation once capabilities load.
  const previousProviderRef = useRef<LLMProvider | undefined>(undefined);
  const providerToValidateRef = useRef<LLMProvider | null>(null);

  const capabilities = useProviderCapabilities();

  const handleSessionChange = useCallback((nextSession: ScheduleTargetSession | null) => {
    const nextProvider = nextSession?.provider as LLMProvider | undefined;
    const previousProvider = previousProviderRef.current;
    // Only reset an unsaved creation draft. Rebinding must validate the saved overrides as-is.
    if (!task && previousProvider && nextProvider && nextProvider !== previousProvider) {
      setModel('');
      providerToValidateRef.current = nextProvider;
    }
    if (nextProvider) {
      previousProviderRef.current = nextProvider;
    }
    setSession(nextSession);
  }, [task]);

  const timeZones = useMemo(() => listTimeZones(timezone, task?.timezone ?? ''), [task?.timezone, timezone]);
  const runAtIso = mode === 'once' ? zonedInputValueToIso(runAtLocal, timezone) : null;
  const quickTimes = mode === 'once' ? quickRunAtValues(timezone) : [];

  function selectOnce() {
    if (!task && !runAtLocal) setRunAtLocal(quickRunAtValues(timezone)[0].value);
    setMode('once');
  }

  // Keep long text uncontrolled. Compare it only at close, together with the saved fields,
  // not UI state such as an expanded panel or an asynchronously resolved session title.
  const initial = useRef({ mode, timezone, cron, runAtLocal, misfirePolicy, model, permissionMode });
  useImperativeHandle(canCloseRef, () => () => {
    if (busy) return false;
    const fields = form.current!.elements;
    const name = fields.namedItem('name') as HTMLInputElement;
    const message = fields.namedItem('message') as HTMLTextAreaElement;
    const start = initial.current;
    const dirty = name.value !== name.defaultValue || message.value !== message.defaultValue
      || (session && session.sessionId !== (task?.sessionId ?? initialSessionId))
      || mode !== start.mode || timezone !== start.timezone
      || (mode === 'cron' ? cron !== start.cron || misfirePolicy !== start.misfirePolicy : runAtLocal !== start.runAtLocal)
      || model !== start.model || permissionMode !== start.permissionMode;
    return !dirty || window.confirm(t('discardChanges'));
  });

  const provider = session?.provider as LLMProvider | undefined;
  const projectPath = session?.projectPath ?? undefined;

  const providerAllowedModes = useMemo(() => {
    const modes = provider ? capabilities?.[provider]?.permissionModes : undefined;
    return modes ? new Set(modes.map((value) => PERMISSION_MODE_ALIASES[value] ?? value)) : null;
  }, [capabilities, provider]);

  useEffect(() => {
    if (!provider || providerToValidateRef.current !== provider || !capabilities) return;
    providerToValidateRef.current = null;
    setPermissionMode((current) =>
      current && (!providerAllowedModes || !providerAllowedModes.has(current)) ? '' : current,
    );
  }, [capabilities, provider, providerAllowedModes]);

  const { catalog: modelCatalog } = useProviderModelCatalogEntry('providers', provider, projectPath);

  const permissionModes = PERMISSION_MODES.filter(
    (value) => !providerAllowedModes || providerAllowedModes.has(value) || value === task?.permissionMode || value === permissionMode,
  );
  const rawModelOptions = modelCatalog?.OPTIONS ?? null;
  // A legacy default sentinel belongs to the old provider. When rebinding, show it
  // explicitly and let the server validate it unless the user chooses to inherit.
  const rebinding = task && session && task.sessionId !== session.sessionId;
  const isModelCliDefault = (value: string) => !(rebinding && value === task.model) && (
    isCliDefaultOption(rawModelOptions?.find((option) => option.value === value))
    || isCliDefaultSentinel(value)
  );
  const modelOptions = rawModelOptions
    ? rawModelOptions.filter((option) => !option.presetFor && !isCliDefaultOption(option))
    : null;
  // A saved or typed model outside the catalog stays selectable, so an edit never silently drops it.
  const rawCustomModelValue = model || task?.model || '';
  const customModelValue = isModelCliDefault(rawCustomModelValue) ? '' : rawCustomModelValue;
  const modelChoices = modelOptions && customModelValue && !modelOptions.some((option) => option.value === customModelValue)
    ? [{ value: customModelValue, label: customModelValue }, ...modelOptions]
    : modelOptions;
  const selectedModelValue = isModelCliDefault(model) ? '' : model;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const data = new FormData(form.current!);
      const sessionId = String(data.get('sessionId') ?? '').trim();
      if (!sessionId) {
        throw new Error(t('chooseSession'));
      }
      if (mode === 'once' && !runAtIso) {
        throw new Error(t('runAtInvalid'));
      }
      const trimmedModel = model.trim();
      const body = {
        sessionId,
        name: String(data.get('name')),
        message: String(data.get('message')),
        cron: mode === 'cron' ? cron : null,
        // The minute-precision picker must not round an untouched API timestamp on rebind.
        runAt: mode === 'once' && task?.runAt && runAtLocal === initial.current.runAtLocal && timezone === task.timezone
          ? task.runAt : runAtIso,
        timezone,
        misfirePolicy: mode === 'cron' || task?.runAt ? misfirePolicy : 'skip',
        model: trimmedModel && !isModelCliDefault(trimmedModel) ? trimmedModel : null,
        permissionMode: permissionMode || null,
      };
      if (task) {
        await readApiJson(
          await api.schedules.update(task.scheduleId, { ...body, revision: task.revision }),
        );
      } else {
        const payloadKey = JSON.stringify(body);
        if (createToken.current?.key !== payloadKey) {
          createToken.current = { key: payloadKey, token: createClientToken() };
        }
        await readApiJson(
          await api.schedules.create({
            ...body,
            clientToken: createToken.current.token,
          }),
        );
        createToken.current = null;
      }
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      ref={form}
      onSubmit={(e) => void save(e)}
      className="flex min-h-0 w-full flex-col text-sm"
      aria-label={t('form')}
    >
      <div className="flex shrink-0 items-center justify-between border-b px-5 py-3">
        <h2 className="text-[15px] font-semibold">{t(task ? 'edit' : 'create')}</h2>
        <Button variant="ghost" size="icon" type="button" className="h-7 w-7" aria-label={t('common:buttons.close')}
          disabled={busy} onClick={onClose}><X /></Button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="schedule-name" label={t('name')}>
            <Input id="schedule-name" name="name" required maxLength={200} defaultValue={task?.name} className="bg-background" />
          </Field>
          <Field label={t('session')}>
            <ScheduleSessionPicker
              initialId={task?.sessionId ?? initialSessionId}
              disabled={busy}
              onChange={handleSessionChange}
            />
          </Field>
        </div>

        <Field id="schedule-message" label={t('message')}>
          <textarea
            id="schedule-message"
            name="message"
            required
            maxLength={1000000}
            rows={4}
            defaultValue={task?.message}
            className={cn(CONTROL_CLASSES, 'h-24 min-h-24 resize-y py-2')}
          />
        </Field>

        <div className="space-y-3 rounded-lg border border-border/60 bg-muted/15 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground/80">{t('timing')}</span>
            <PillBar>
              <Pill isActive={mode === 'cron'} onClick={() => setMode('cron')}>{t('recurring')}</Pill>
              <Pill isActive={mode === 'once'} onClick={selectOnce}>{t('once')}</Pill>
            </PillBar>
          </div>

          <div className="flex flex-wrap items-start gap-2">
            {mode === 'cron' ? (
              <ScheduleCronHelper
                cron={cron}
                custom={custom}
                onCustom={() => setCustom(true)}
                onChange={value => { setCustom(false); setCron(value); }}
                controlClassName={CONTROL_CLASSES}
              />
            ) : (
              <Input
                id="schedule-run-at"
                type="datetime-local"
                aria-label={t('runAt')}
                required
                value={runAtLocal}
                onChange={(event) => setRunAtLocal(event.target.value)}
                className="min-w-0 flex-[1_1_210px] bg-background"
              />
            )}
            <div className="min-w-0 flex-[1_1_170px]">
              <label className="sr-only" htmlFor="schedule-timezone">{t('timezone')}</label>
              <TimeZoneSelect
                id="schedule-timezone"
                name="timezone"
                value={timezone}
                zones={timeZones}
                onChange={setTimezone}
                className={CONTROL_CLASSES}
              />
            </div>
          </div>
          {mode === 'once' && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {quickTimes.map((quick) => (
                <button
                  key={quick.key}
                  type="button"
                  onClick={() => {
                    const choice = quickRunAtValues(timezone).find(item => item.key === quick.key);
                    if (choice) setRunAtLocal(choice.value);
                  }}
                  className={cn(
                    'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                    runAtLocal === quick.value
                      ? 'border-primary/60 bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:border-primary/50 hover:text-foreground',
                  )}
                >
                  {t(`quick.${quick.key}`)}
                </button>
              ))}
            </div>
          )}

          {(mode === 'cron' || runAtIso) ? (
            <SchedulePreview
              key={mode === 'cron' ? cron + timezone : runAtIso + timezone}
              cron={mode === 'cron' ? cron : null}
              runAt={runAtIso}
              timezone={timezone}
            />
          ) : (
            <p className="text-xs text-muted-foreground">{t('runAtInvalid')}</p>
          )}

          {mode === 'cron' && (
            <div className="space-y-2">
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setAdvancedOpen(!showAdvanced)}
                disabled={isCustom}
                className="flex w-full items-center justify-between gap-2 text-left text-xs text-muted-foreground hover:text-foreground"
              >
                <span className="min-w-0 break-words">{t('advancedTiming')} · <code>{cron}</code> · {t(misfirePolicy)}</span>
                <ChevronDown className={cn('h-4 w-4 shrink-0 transition-transform', showAdvanced && 'rotate-180')} />
              </button>
              {showAdvanced && (
                <div className="grid gap-3 border-t border-dashed pt-2 sm:grid-cols-2">
                  <Field id="schedule-cron" label="Cron" hint={t('cronHelp')}>
                    <Input
                      id="schedule-cron"
                      name="cron"
                      required
                      value={cron}
                      onChange={(event) => setCron(event.target.value)}
                      className="bg-background font-mono"
                    />
                  </Field>
                  <Field id="schedule-misfire" label={t('misfire')}>
                    <select
                      id="schedule-misfire"
                      name="misfirePolicy"
                      value={misfirePolicy}
                      onChange={(event) => setMisfirePolicy(event.target.value === 'latest' ? 'latest' : 'skip')}
                      className={CONTROL_CLASSES}
                    >
                      <option value="skip">{t('skip')}</option>
                      <option value="latest">{t('latest')}</option>
                    </select>
                  </Field>
                </div>
              )}
            </div>
          )}
        </div>

        <Collapsible defaultOpen={Boolean(task?.model || task?.permissionMode)}>
          <CollapsibleTrigger className="group flex w-full items-center justify-between rounded-md py-1 text-sm font-medium text-foreground/80 hover:text-foreground">
            <span>{t('overrides')}</span>
            <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-3 pt-2 sm:grid-cols-2">
              <Field id="schedule-model" label={t('model')}>
                {modelChoices ? (
                  <select
                    id="schedule-model"
                    name="model"
                    value={selectedModelValue}
                    onChange={(event) => setModel(event.target.value)}
                    className={CONTROL_CLASSES}
                  >
                    <option value="">{t('inherit')}</option>
                    {modelChoices.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                ) : (
                  <Input
                    id="schedule-model"
                    name="model"
                    value={selectedModelValue}
                    onChange={(event) => setModel(event.target.value)}
                    placeholder={t('inherit')}
                    className="bg-background"
                  />
                )}
              </Field>
              <Field id="schedule-permission" label={t('permission')}>
                <select
                  id="schedule-permission"
                  name="permissionMode"
                  value={permissionMode}
                  onChange={(event) => setPermissionMode(event.target.value)}
                  className={CONTROL_CLASSES}
                >
                  <option value="">{t('inherit')}</option>
                  {permissionModes.map((value) => (
                    <option key={value} value={value}>{t(`modes.${value}`)}</option>
                  ))}
                </select>
              </Field>
            </div>
            <p className="pt-3 text-xs text-muted-foreground">{t('behavior')}</p>
          </CollapsibleContent>
        </Collapsible>
      </div>
      <div className="shrink-0 space-y-2 border-t border-border/60 px-5 py-3">
        {error && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" type="button" disabled={busy} onClick={onClose} variant="outline">
            {t('close')}
          </Button>
          <Button size="sm" disabled={busy} type="submit">
            {busy ? t('saving') : t('save')}
          </Button>
        </div>
      </div>
    </form>
  );
}
