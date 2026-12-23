import { isCliDefaultSentinel } from '@/shared/utils';
import { rozProviders } from '@shared/roz';
import type { RozExecution } from '@shared/roz';

/** Compact execution metadata for Roz task rows, event cards, task properties and run history. */
export function TaskExecutionLabel({ provider, model, fallbackModel }: {
  provider?: RozExecution['provider'] | null; model?: string | null; fallbackModel?: string;
}) {
  const modelLabel = model && !isCliDefaultSentinel(model) ? model : fallbackModel;
  const label = [provider && rozProviders[provider], modelLabel].filter(Boolean).join(' · ');
  return label ? <code className="block min-w-0 truncate text-xs text-muted-foreground" title={label}>{label}</code> : null;
}
