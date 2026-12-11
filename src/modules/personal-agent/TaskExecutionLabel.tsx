import { isCliDefaultSentinel } from '@/shared/utils';
import { assistantProviders } from '@shared/personal-agent';
import type { AgentExecution } from '@shared/personal-agent';

/** Compact execution metadata for assistant task rows, event cards and run history. */
export function TaskExecutionLabel({ provider, model }: {
  provider?: AgentExecution['provider'] | null; model?: string | null;
}) {
  const label = [provider && assistantProviders[provider], !isCliDefaultSentinel(model) && model].filter(Boolean).join(' · ');
  return label ? <code className="block min-w-0 truncate text-xs text-muted-foreground" title={label}>{label}</code> : null;
}
