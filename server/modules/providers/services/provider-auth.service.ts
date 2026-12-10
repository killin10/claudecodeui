import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { LLMProvider, ProviderAuthStatus } from '@/shared/types.js';

export const providerAuthService = {
  /**
   * Resolves a provider and returns its installation/authentication status.
   */
  async getProviderAuthStatus(providerName: string, workspacePath?: string): Promise<ProviderAuthStatus> {
    const provider = providerRegistry.resolveProvider(providerName);
    const status = await provider.auth.getStatus();
    if (workspacePath !== undefined && provider.auth.checkProjectAvailability) {
      return provider.auth.checkProjectAvailability(status, workspacePath);
    }
    return status;
  },

  /**
   * Returns whether a provider runtime appears installed.
   * Uses the fast CLI installation probe (`checkInstalled`) when available to avoid
   * triggering network-backed authentication checks, and falls back to true if lookup
   * itself fails so callers preserve the original runtime error.
   */
  async isProviderInstalled(providerName: LLMProvider): Promise<boolean> {
    try {
      const provider = providerRegistry.resolveProvider(providerName);
      if (typeof provider.auth.checkInstalled === 'function') {
        const result = await provider.auth.checkInstalled();
        return result.installed;
      }
      const status = await this.getProviderAuthStatus(providerName);
      return status.installed;
    } catch {
      return true;
    }
  },
};
