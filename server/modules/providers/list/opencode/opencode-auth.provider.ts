import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  getOpenCodeDataDir,
  hasFileCredential,
  listConfiguredProviders,
  readOpenCodeConfigs,
  type OpenCodeCredential,
} from '@/modules/providers/list/opencode/opencode-config.js';
import type { IProviderAuth, IProviderModels } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import { readOpenCodeConnectedIntegrations } from './opencode-catalog.provider.js';

type OpenCodeCredentialsStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

const OPENCODE_ENV_CREDENTIAL_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
];

/**
 * Whether a configured `apiKey` resolves to a key. Only presence is checked:
 * no key value is read into, logged or returned by this process.
 */
const isCredentialPresent = async (credential: OpenCodeCredential): Promise<boolean> => {
  switch (credential.kind) {
    case 'literal':
      return true;
    case 'env':
      return Boolean(process.env[credential.name]?.trim());
    case 'file':
      return hasFileCredential(credential);
    default:
      return false;
  }
};

/** Used by the OpenCode provider to report installation and V2 credential availability. */
export class OpenCodeProviderAuth implements IProviderAuth {
  constructor(private readonly models?: Pick<IProviderModels, 'getSupportedModels'>) {}

  /**
   * Checks whether the OpenCode CLI is available to the server process, and
   * which version it is. Unlike the other CLIs it has always needed a clean
   * `--version` exit to count as installed.
   */
  checkInstalled(): CliVersionProbe {
    const probe = probeCliVersion('opencode');
    return { ...probe, installed: probe.exitCode === 0 };
  }

  /**
   * Returns OpenCode CLI installation and credential status.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const credentials = await this.checkCredentials();

    return {
      installed,
      provider: 'opencode',
      installedVersion,
      authenticated: credentials.authenticated,
      email: credentials.email,
      method: credentials.method,
      error: credentials.authenticated ? undefined : credentials.error || 'Not authenticated',
    };
  }

  /**
   * Probes project-scoped model availability for OpenCode without running on
   * ordinary installation checks.
   */
  async checkProjectAvailability(status: ProviderAuthStatus, workspacePath: string): Promise<ProviderAuthStatus> {
    const directory = path.resolve(workspacePath || os.homedir());
    if (!status.installed) {
      return { ...status, projectAvailability: { directory, modelCount: null, error: 'OpenCode CLI is not installed.' } };
    }
    if (!this.models) {
      return status;
    }
    try {
      const models = await this.models.getSupportedModels(directory);
      return { ...status, projectAvailability: { directory, modelCount: models.OPTIONS.length } };
    } catch (error) {
      console.error('[OpenCode] Project model availability check failed:', error);
      return { ...status, projectAvailability: { directory, modelCount: null, error: 'Could not check project models. Retry the check.' } };
    }
  }

  /**
   * Reads OpenCode's auth store, then provider API key environment variables,
   * then provider keys in OpenCode's config (v1 `provider` or v2 `providers`).
   */
  private async checkCredentials(): Promise<OpenCodeCredentialsStatus> {
    try {
      const integrations = readOpenCodeConnectedIntegrations();
      if (integrations.length > 0) {
        return { authenticated: true, email: `${integrations.join(', ')} credentials`, method: 'credentials_database' };
      }
      const authPath = path.join(getOpenCodeDataDir(), 'auth.json');
      const content = await readFile(authPath, 'utf8');
      const auth = readObjectRecord(JSON.parse(content)) ?? {};

      for (const [providerId, providerAuth] of Object.entries(auth)) {
        const providerRecord = readObjectRecord(providerAuth);
        if (!providerRecord) {
          continue;
        }

        const hasCredential = Object.values(providerRecord).some(
          (value) => readOptionalString(value) !== undefined || Boolean(readObjectRecord(value)),
        );
        if (hasCredential) {
          return {
            authenticated: true,
            email: `${providerId} credentials`,
            method: 'credentials_file',
          };
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        return {
          authenticated: false,
          email: null,
          method: null,
          error: error instanceof Error ? error.message : 'Failed to read OpenCode auth',
        };
      }
    }

    const envCredential = OPENCODE_ENV_CREDENTIAL_KEYS.find((key) => process.env[key]?.trim());
    if (envCredential) {
      return {
        authenticated: true,
        email: envCredential,
        method: 'environment',
      };
    }

    for (const { id, credential } of listConfiguredProviders(await readOpenCodeConfigs())) {
      if (await isCredentialPresent(credential)) {
        return {
          authenticated: true,
          email: `${id} credentials`,
          method: 'config_file',
        };
      }
    }

    return {
      authenticated: false,
      email: null,
      method: null,
      error: 'OpenCode not configured',
    };
  }
}
