import { useEffect, useState } from 'react';

import {
  fetchCapabilitiesStrict,
  getCachedCapabilities,
  type ProviderCapabilitiesMap,
} from '@/shared/hooks/useProviderCapabilities';
import type { McpProvider, ProviderMcpCapabilities } from '@/shared/types';

/** Per-provider MCP capabilities keyed by provider id, or null until the capabilities request has resolved. */
export type McpCapabilitiesByProvider = Partial<Record<McpProvider, ProviderMcpCapabilities>>;

const extractMcpCapabilities = (matrix: ProviderCapabilitiesMap | null): McpCapabilitiesByProvider | null => {
  if (!matrix) return null;
  const byProvider: McpCapabilitiesByProvider = {};
  for (const capabilities of Object.values(matrix)) {
    if (capabilities?.mcp) {
      byProvider[capabilities.provider] = capabilities.mcp;
    }
  }
  return byProvider;
};

/**
 * Loads which scopes, transports and extra fields each provider's MCP config
 * can hold. Projects out of the shared provider capability cache instead of
 * maintaining a second network request.
 */
export function useMcpCapabilities() {
  // Null until loaded: the form and the provider chips wait for it rather than
  // guessing what a provider accepts.
  const [capabilities, setCapabilities] = useState<McpCapabilitiesByProvider | null>(
    () => extractMcpCapabilities(getCachedCapabilities()),
  );
  // Shown in place of the list when the capabilities request fails, since nothing below can work without it.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchCapabilitiesStrict()
      .then((loaded) => {
        if (!cancelled) {
          setCapabilities(extractMcpCapabilities(loaded));
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : 'Failed to load provider capabilities');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { capabilities, error };
}
