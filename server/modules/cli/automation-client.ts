import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { CliOptions } from '@/shared/index.js';

import { CliError } from './cli-command-framework.js';

// Consumed by automation-cli.ts to send authenticated HTTP requests without importing server or database modules.
export async function createAutomationClient(options: CliOptions, apiPath: string) {
  const file = String(options['config-file'] ?? path.join(os.homedir(), '.config/cloudcli/cli.json'));
  let config: {
    endpoint?: string;
    apiKey?: string;
  } = {};
  try {
    const stat = await fs.stat(file);
    config = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Configuration must be an object.');
    }
    if (config.apiKey && process.platform !== 'win32' && (stat.mode & 0o077)) {
      throw new Error('Credential file must have mode 0600.');
    }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || options['config-file']) {
      // JSON parser messages can include excerpts of credentials.
      throw new CliError('CONFIG_ERROR', 'Check CLI config JSON, file access and permissions (0600).', 6);
    }
  }
  const key = process.env.CLOUDCLI_API_KEY ?? config.apiKey;
  if (typeof key !== 'string' || !key.trim()) {
    throw new CliError('AUTH_REQUIRED', 'Set CLOUDCLI_API_KEY or apiKey in the CLI config file.', 4);
  }
  let endpoint: URL;
  try {
    endpoint = new URL(String(options.endpoint ?? process.env.CLOUDCLI_ENDPOINT ?? config.endpoint ?? 'http://127.0.0.1:3001'));
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !['', '/'].includes(endpoint.pathname)) {
      throw new Error();
    }
  }
  catch {
    throw new CliError('CONFIG_ERROR', 'Endpoint must be an HTTP(S) origin without credentials, path, query or fragment.', 6);
  }
  return async (method: string, resource: string, body?: unknown, timeoutMs = 30000): Promise<Record<string, unknown>> => {
    if (options.debug && !options['only-show-errors']) {
      process.stderr.write(`[cloudcli] ${method} ${resource.split('?')[0]}\n`);
    }
    let response: Response;
    try {
      response = await fetch(new URL(apiPath + resource, endpoint), {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new CliError('TRANSPORT_ERROR', method === 'GET' ? 'Request failed or timed out.' : 'Request failed or timed out. For mutations the outcome may be unknown; reuse the same client-token when retrying.', 6);
    }
    let result: Record<string, unknown>;
    try {
      result = await response.json() as Record<string, unknown>;
    } catch {
      throw new CliError('INVALID_RESPONSE', `HTTP ${response.status}: expected a JSON response. Check server version and endpoint.`, 6);
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new CliError('INVALID_RESPONSE', 'Expected a JSON object.', 6);
    }
    if (!response.ok) {
      const error = result.error as {
        code?: string;
        message?: string;
      } | undefined;
      const exitCode = [404, 410].includes(response.status) ? 3 : [401, 403].includes(response.status) ? 4 : response.status === 409 ? 5 : response.status < 500 ? 2 : 6;
      throw new CliError(error?.code ?? 'HTTP_ERROR', error?.message ?? `HTTP ${response.status}`, exitCode);
    }
    return result;
  };
}
