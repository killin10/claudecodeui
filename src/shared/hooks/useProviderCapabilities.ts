import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, ProviderCapabilities, ProviderCapabilitiesMap, ProviderCatalogPolicy } from '@/shared/types';

/**
 * Fallback catalog-policy flags used only before `GET /api/providers/capabilities`
 * hydrates or when an older server omits `catalogPolicy`.
 */
const FALLBACK_CATALOG_POLICY: Partial<Record<LLMProvider, ProviderCatalogPolicy>> = {
  opencode: { usesNativeOptions: true, projectScopedCatalog: true },
  antigravity: { usesNativeOptions: true, nativeAliasOnly: true, allowsCliDefault: true },
  pi: { usesNativeOptions: true, nativeAliasOnly: true, allowsCliDefault: true },
};

type CapabilitiesApiResponse = {
  success?: boolean;
  data?: { providers?: ProviderCapabilities[] };
};

/**
 * Cached at module scope because the matrix is static for the life of the
 * server process and multiple modules (sidebar, chat, schedules, MCP, roz)
 * read it. One shared request serves the whole page lifetime.
 */
/**
 * Reports whether a provider only exposes native effort levels (no editable
 * per-model custom effort list), falling back to Antigravity and Pi until the
 * capability matrix loads.
 */
export function usesNativeEffortLevelsOnly(
  provider: LLMProvider,
  capabilities: Partial<Record<LLMProvider, ProviderCapabilities>> | null,
): boolean {
  return capabilities?.[provider]?.nativeEffortLevelsOnly ?? (provider === 'antigravity' || provider === 'pi');
}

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

/**
 * Fetches and caches the backend capability matrix, throwing when the endpoint
 * fails or returns an invalid payload (used by MCP settings to surface load errors).
 */
function fetchCapabilitiesStrict(): Promise<ProviderCapabilitiesMap> {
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
 * Strict variant of `useProviderCapabilities` that exposes fetch errors alongside
 * the matrix. Used by MCP settings where failed capability fetches must surface
 * an explicit error banner instead of silently falling back.
 */
export function useProviderCapabilitiesState(): {
  capabilities: ProviderCapabilitiesMap | null;
  error: string | null;
} {
  // Hydrates synchronously from the module cache when already loaded.
  const [capabilities, setCapabilities] = useState<ProviderCapabilitiesMap | null>(cachedCapabilities);
  // Captures the last capability fetch failure so MCP settings can surface an explicit error banner.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cachedCapabilities) {
      setCapabilities(cachedCapabilities);
      setError(null);
      return;
    }
    let cancelled = false;
    void fetchCapabilitiesStrict()
      .then((loaded) => {
        if (!cancelled) {
          setCapabilities(loaded);
          setError(null);
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setError(failure instanceof Error ? failure.message : 'Failed to load provider capabilities');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { capabilities, error };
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

/**
 * Reports whether a provider exposes dynamic native model options whose effort/variant
 * IDs are open-ended and must wait for catalog load before reconciling saved values.
 */
export function usesNativeOptions(
  provider: LLMProvider,
  capabilities: ProviderCapabilitiesMap | null,
): boolean {
  return capabilities?.[provider]?.catalogPolicy?.usesNativeOptions
    ?? Boolean(FALLBACK_CATALOG_POLICY[provider]?.usesNativeOptions);
}

/**
 * Reports whether a provider's custom models are display aliases for native catalog
 * entries, so deleting a custom alias leaves the underlying native model intact.
 */
export function usesNativeAliasOnly(
  provider: LLMProvider,
  capabilities: ProviderCapabilitiesMap | null,
): boolean {
  return capabilities?.[provider]?.catalogPolicy?.nativeAliasOnly
    ?? Boolean(FALLBACK_CATALOG_POLICY[provider]?.nativeAliasOnly);
}

/**
 * Reports whether a provider's model catalog is scoped to the active project
 * directory and should be invalidated when switching workspaces.
 */
export function isProjectScopedCatalog(
  provider: LLMProvider,
  capabilities: ProviderCapabilitiesMap | null = cachedCapabilities,
): boolean {
  return capabilities?.[provider]?.catalogPolicy?.projectScopedCatalog
    ?? Boolean(FALLBACK_CATALOG_POLICY[provider]?.projectScopedCatalog);
}
