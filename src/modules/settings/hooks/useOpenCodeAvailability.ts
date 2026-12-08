import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';

type AvailabilityState =
  | { phase: 'loading' }
  | { phase: 'ready'; count: number }
  | { phase: 'error'; message?: string };

type ScopedAvailabilityState = {
  directory: string;
  revision: number;
  state: AvailabilityState;
};

const LOADING_STATE: AvailabilityState = { phase: 'loading' };

/** Used by `OpenCodeAvailability` to probe native project model availability without mixing API transport into UI. */
export function useOpenCodeAvailability(directory: string) {
  // An explicit retry refreshes a failed check without changing the selected project.
  const [revision, setRevision] = useState(0);
  // Tag availability state with its target directory and retry revision so project switches immediately show loading.
  const [scoped, setScoped] = useState<ScopedAvailabilityState>(() => ({
    directory,
    revision: 0,
    state: LOADING_STATE,
  }));
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current;
    void (async () => {
      try {
        const response = await api.providers.authStatus('opencode', directory);
        const body = await readApiJson<{
          success?: boolean;
          data?: { projectAvailability?: { modelCount: number | null; error?: string } };
        }>(response);
        if (requestSeqRef.current !== requestSeq) return;

        const availability = body.data?.projectAvailability;
        if (!body.success || !availability) {
          setScoped({ directory, revision, state: { phase: 'error' } });
          return;
        }
        if (typeof availability.error === 'string' && availability.error.length > 0) {
          setScoped({ directory, revision, state: { phase: 'error', message: availability.error } });
          return;
        }
        if (typeof availability.modelCount === 'number' && Number.isInteger(availability.modelCount) && availability.modelCount >= 0) {
          setScoped({ directory, revision, state: { phase: 'ready', count: availability.modelCount } });
          return;
        }
        setScoped({ directory, revision, state: { phase: 'error' } });
      } catch (error) {
        if (requestSeqRef.current !== requestSeq) return;
        setScoped({
          directory,
          revision,
          state: {
            phase: 'error',
            message: error instanceof Error && error.message ? error.message : undefined,
          },
        });
      }
    })();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [directory, revision]);

  const state: AvailabilityState = scoped.directory === directory && scoped.revision === revision
    ? scoped.state
    : LOADING_STATE;
  const retry = useCallback(() => setRevision((value) => value + 1), []);

  return { state, retry };
}
