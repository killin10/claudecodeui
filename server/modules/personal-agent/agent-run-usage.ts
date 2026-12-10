/**
 * Token usage and cost metrics extracted from a provider's token budget or usage snapshot.
 * Used by `agent-results.ts`, `agent-session.ts`, and `agent-worker.ts`.
 */
export type AgentRunUsage = {
  tokensUsed: number | null;
  costUsd: number | null;
};

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Extracts normalized `(tokensUsed, costUsd)` from a provider `tokenBudget` or `TokenUsageResult` object.
 * Used by `agent-session.ts` and `agent-worker.ts`.
 */
export function extractRunUsage(raw: unknown): AgentRunUsage {
  if (!raw || typeof raw !== 'object') return { tokensUsed: null, costUsd: null };
  const record = raw as Record<string, unknown>;
  const cumulative =
    record.cumulative && typeof record.cumulative === 'object'
      ? (record.cumulative as Record<string, unknown>)
      : undefined;
  const directUsed = readFiniteNumber(record.used);
  const cumulativeUsed = readFiniteNumber(cumulative?.used);
  const tokensUsed =
    directUsed != null && directUsed > 0
      ? Math.round(directUsed)
      : cumulativeUsed != null && cumulativeUsed > 0
        ? Math.round(cumulativeUsed)
        : null;
  const directCost =
    readFiniteNumber(record.costUsd)
    ?? readFiniteNumber(record.cost)
    ?? readFiniteNumber(cumulative?.cost);
  const costUsd = directCost != null && directCost >= 0 ? directCost : null;
  return { tokensUsed, costUsd };
}
