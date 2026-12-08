import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';

type AvailabilityResult = {
  scope: string;
  count: number | null;
  error?: string;
  failed?: boolean;
};

/** Used by `OpenCodeAvailability` to probe native project model availability without mixing API transport into UI. */
export function useOpenCodeAvailability(directory: string) {
  // An explicit retry refreshes a failed check without changing the selected project.
  const [revision, setRevision] = useState(0);
  // Tag results with their request scope so navigation never shows another project's answer.
  const [result, setResult] = useState<AvailabilityResult | null>(null);
  const scope = `${directory}:${revision}`;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.providers.authStatus('opencode', directory);
        const body = await readApiJson<{
          success?: boolean;
          data?: { projectAvailability?: { modelCount: number | null; error?: string } };
        }>(response);
        const availability = body.data?.projectAvailability;
        if (
          !body.success
          || !availability
          || !(availability.modelCount === null
            ? typeof availability.error === 'string' && availability.error.length > 0
            : Number.isInteger(availability.modelCount) && availability.modelCount >= 0)
        ) {
          if (!cancelled) setResult({ scope, count: null, failed: true });
          return;
        }
        if (!cancelled) setResult({ scope, count: availability.modelCount, error: availability.error });
      } catch (error) {
        if (!cancelled) {
          setResult({
            scope,
            count: null,
            error: error instanceof Error && error.message ? error.message : undefined,
            failed: true,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [directory, scope]);

  const current = result?.scope === scope ? result : null;
  const retry = useCallback(() => setRevision((value) => value + 1), []);

  return { current, retry };
}
