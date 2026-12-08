import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, ProviderCapabilities, ProviderCapabilitiesMap } from '@/shared/types';

type CapabilitiesApiResponse = {
  success?: boolean;
  data?: { providers?: ProviderCapabilities[] };
};

/**
 * Cached at module scope because the matrix is static for the life of the
 * server process and multiple modules (sidebar, chat, schedules, MCP, personal-agent)
 * read it. One shared request serves the whole page lifetime.
 */
let cachedCapabilities: ProviderCapabilitiesMap | null = null;
let cachedForkingProviders: Set<LLMProvider> | null = null;
let inFlightRequest: Promise<ProviderCapabilitiesMap> | null = null;

function buildForkingProviders(capabilities: ProviderCapabilitiesMap): Set<LLMProvider> {
  const forkable = new Set<LLMProvider>();
  for (const row of Object.values(capabilities)) {
    if (row?.supportsSessionForking) {
      forkable.add(row.provider);
    }
  }
  return forkable;
}

/** Returns the already-loaded capability matrix synchronously, or null before the first load finishes. */
export function getCachedCapabilities(): ProviderCapabilitiesMap | null {
  return cachedCapabilities;
}

/**
 * Fetches and caches the backend capability matrix, throwing when the endpoint
 * fails or returns an invalid payload (used by MCP settings to surface load errors).
 */
export function fetchCapabilitiesStrict(): Promise<ProviderCapabilitiesMap> {
  if (cachedCapabilities) {
    return Promise.resolve(cachedCapabilities);
  }
  if (!inFlightRequest) {
    inFlightRequest = (async () => {
      const response = await api.providers.capabilities();
      const body = (await response.json()) as CapabilitiesApiResponse;
      if (response.ok === false || !body.success || !Array.isArray(body.data?.providers)) {
        throw new Error('Failed to load provider capabilities');
      }
      const byProvider: ProviderCapabilitiesMap = {};
      for (const row of body.data.providers) {
        byProvider[row.provider] = row;
      }
      cachedCapabilities = byProvider;
      cachedForkingProviders = buildForkingProviders(byProvider);
      return byProvider;
    })().finally(() => {
      inFlightRequest = null;
    });
  }
  return inFlightRequest;
}

/** Shared by capability hooks, composer, schedules, and slash-command loaders; tolerates transient failures. */
export async function loadCapabilities(): Promise<ProviderCapabilitiesMap> {
  try {
    return await fetchCapabilitiesStrict();
  } catch (error) {
    console.error('Error loading provider capabilities:', error);
    // Not cached: a transient failure should not disable affordances for the rest of the session.
    return {};
  }
}

/** Subscribes a component to the shared provider capability matrix, returning null until loaded. */
export function useProviderCapabilities(): ProviderCapabilitiesMap | null {
  // Starts from the module cache when already resolved so remounts render immediately.
  const [capabilities, setCapabilities] = useState<ProviderCapabilitiesMap | null>(cachedCapabilities);

  useEffect(() => {
    let cancelled = false;
    void loadCapabilities().then((loaded) => {
      if (!cancelled && Object.keys(loaded).length > 0) {
        setCapabilities(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return capabilities;
}

/**
 * Strict variant of `useProviderCapabilities` that exposes loading and error state
 * alongside a retry trigger. Used by MCP settings where failed capability fetches
 * must surface an explicit error banner instead of silently falling back.
 */
export function useProviderCapabilitiesState(): {
  capabilities: ProviderCapabilitiesMap | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  // Hydrates synchronously from the module cache when already loaded.
  const [capabilities, setCapabilities] = useState<ProviderCapabilitiesMap | null>(cachedCapabilities);
  // Tracks in-flight fetch state so callers can disable capability-gated controls until resolved.
  const [loading, setLoading] = useState(cachedCapabilities === null);
  // Captures the last capability fetch failure for explicit retry UI.
  const [error, setError] = useState<string | null>(null);
  // Incrementing counter forces a fresh strict fetch when the user retries.
  const [attempt, setAttempt] = useState(0);

  const reload = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (cachedCapabilities) {
      setCapabilities(cachedCapabilities);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchCapabilitiesStrict()
      .then((loaded) => {
        if (!cancelled) {
          setCapabilities(loaded);
          setLoading(false);
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setError(failure instanceof Error ? failure.message : 'Failed to load provider capabilities');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return { capabilities, loading, error, reload };
}

/**
 * Reports which providers can branch a session's transcript.
 *
 * Empty until the matrix loads, so an affordance is never offered and then
 * withdrawn.
 */
export function useSessionForkingProviders(): Set<LLMProvider> {
  // Starts synchronously from the cached set once loaded so per-row sidebar items avoid redundant mount re-renders.
  const [providers, setProviders] = useState<Set<LLMProvider>>(() => cachedForkingProviders ?? new Set());

  useEffect(() => {
    if (cachedForkingProviders) return;
    let cancelled = false;

    void loadCapabilities().then((capabilities) => {
      if (cancelled || Object.keys(capabilities).length === 0) return;
      setProviders(cachedForkingProviders ?? buildForkingProviders(capabilities));
    });

    return () => {
      cancelled = true;
    };
  }, []);

  return providers;
}
