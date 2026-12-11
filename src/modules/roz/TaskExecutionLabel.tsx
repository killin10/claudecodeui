import { isCliDefaultSentinel } from '@/shared/utils';
import { rozProviders } from '@shared/roz';
import type { RozExecution } from '@shared/roz';

/** Compact execution metadata for assistant task rows, event cards and run history. */
export function TaskExecutionLabel({ provider, model }: {
  provider?: RozExecution['provider'] | null; model?: string | null;
}) {
  const label = [provider && rozProviders[provider], !isCliDefaultSentinel(model) && model].filter(Boolean).join(' · ');
  return label ? <code className="block min-w-0 truncate text-xs text-muted-foreground" title={label}>{label}</code> : null;
}
