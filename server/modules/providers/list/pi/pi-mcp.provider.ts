import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, SetMcpServerEnabledInput, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, readObjectRecord, readStringArray, readStringRecord } from '@/shared/utils.js';

import { getPiAgentSourceDir } from './pi-environment.js';

function resolvePiMcpConfigPath(scope: McpScope, workspacePath: string): string {
  if (scope === 'user') {
    return path.join(getPiAgentSourceDir(), 'mcp.json');
  }
  return path.join(workspacePath, '.pi', 'mcp.json');
}

async function readConfig(filename: string): Promise<Record<string, unknown>> {
  let content: string;
  try {
    content = await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (!content.trim()) return {};
  const config = readObjectRecord(JSON.parse(content));
  if (!config) throw new Error('Invalid Pi MCP configuration: expected an object.');
  return config;
}

// CloudCLI loads builtin:mcp. Like Pi's own /mcp, omit the default on full definitions.
function setEnabled(config: Record<string, unknown>, enabled: boolean) {
  if (enabled) delete config.enabled;
  else config.enabled = false;
}

/**
 * Connects CloudCLI's MCP settings service to Pi's native user (`~/.pi/agent/mcp.json`)
 * and project (`.pi/mcp.json`) MCP configurations.
 * Used by `list/pi/pi.provider.ts`.
 */
export class PiMcpProvider extends McpProvider {
  constructor() {
    super('pi');
  }

  protected async readScopedServers(scope: McpScope, workspacePath: string) {
    const config = await readConfig(resolvePiMcpConfigPath(scope, workspacePath));
    if (config.mcpServers === undefined) return {};
    const servers = readObjectRecord(config.mcpServers);
    if (!servers) throw new Error('Invalid Pi MCP configuration: expected an mcpServers object.');
    return servers;
  }

  protected async writeScopedServers(scope: McpScope, workspacePath: string, servers: Record<string, unknown>) {
    const filename = resolvePiMcpConfigPath(scope, workspacePath);
    const config = await readConfig(filename);
    const target = await realpath(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return filename;
      throw error;
    });
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ ...config, mcpServers: servers }, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async setServerEnabled({ name, scope, workspacePath = '', enabled }: SetMcpServerEnabledInput) {
    this.assertScope(scope);
    if (scope === 'project' && !workspacePath.trim()) {
      throw new AppError('Project MCP switches require a workspace.', { code: 'MCP_WORKSPACE_REQUIRED', statusCode: 400 });
    }
    await this.serializeWrite(async () => {
      const servers = await this.readScopedServers(scope, workspacePath);
      const config = Object.hasOwn(servers, name) ? readObjectRecord(servers[name]) : null;
      if (!config || !this.normalizeServerConfig(scope, name, config)) {
        throw new AppError('Pi MCP server not found.', { code: 'MCP_SERVER_NOT_FOUND', statusCode: 404 });
      }
      // Never copy the aggregate row's (possibly different) URL or secrets over Pi's own.
      setEnabled(config, enabled);
      await this.writeScopedServers(scope, workspacePath, servers);
    });
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput, existing?: unknown) {
    const { type, command, args, env, cwd, url, headers, ...preserved } = readObjectRecord(existing) ?? {};
    if (input.enabled !== undefined) setEnabled(preserved, input.enabled);
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }
      return {
        ...preserved,
        command: input.command,
        ...(input.args?.length ? { args: input.args } : {}),
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      };
    }
    if (!input.url?.trim()) {
      throw new AppError('url is required for HTTP MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }
    return {
      ...preserved,
      url: input.url,
      ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
    };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, raw: unknown): ProviderMcpServer | null {
    const config = readObjectRecord(raw);
    const base = { provider: this.provider, name, scope, enabled: config?.enabled !== false };
    if (typeof config?.command === 'string') {
      return {
        ...base,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
        ...(typeof config.cwd === 'string' && config.cwd.trim() ? { cwd: config.cwd.trim() } : {}),
      };
    }
    if (typeof config?.url === 'string') {
      return {
        ...base,
        transport: 'http',
        url: config.url,
        headers: readStringRecord(config.headers),
      };
    }
    return null;
  }
}
