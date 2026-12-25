import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, readObjectRecord, readStringArray, readStringRecord } from '@/shared/utils.js';

const configPath = () => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

/** Antigravity's ACP runtime checks the same file for settings-page saves and external edits. */
export async function getAntigravityMcpFingerprint(): Promise<string | null> {
  try {
    // Inspect and read the same file even if the settings page replaces it atomically.
    const file = await open(configPath(), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile()) return null;
      // Bound per-turn work for unusually large configs; include replacements and metadata changes.
      if (info.size > 1024n * 1024n) return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
      return createHash('sha256').update(await file.readFile()).digest('hex');
    } finally {
      await file.close();
    }
  } catch (error) {
    // A missing config is normal before the first MCP server is added.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null;
  }
}

async function readConfig(filename: string): Promise<Record<string, unknown>> {
  let content: string;
  try {
    content = await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  // agy can create an empty config file before the first server is registered.
  if (!content.trim()) return {};
  const config = readObjectRecord(JSON.parse(content));
  if (!config) throw new Error('Invalid Antigravity MCP configuration: expected an object.');
  return config;
}

/** Connects the MCP settings service to the user configuration shared with agy mcp. */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super('antigravity');
  }

  protected async readScopedServers() {
    const config = await readConfig(configPath());
    if (config.mcpServers === undefined) return {};
    const servers = readObjectRecord(config.mcpServers);
    if (!servers) throw new Error('Invalid Antigravity MCP configuration: expected an mcpServers object.');
    return servers;
  }

  protected async writeScopedServers(_scope: McpScope, _workspace: string, servers: Record<string, unknown>) {
    const filename = configPath();
    const config = await readConfig(filename);
    const target = await realpath(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return filename;
      throw error;
    });
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ ...config, mcpServers: servers }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput, existing?: unknown) {
    // Replace connection details while retaining native fields such as disabled and disabledTools.
    const { command, args, env, serverUrl, url, headers, ...options } = readObjectRecord(existing) ?? {};
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
      return { disabled: false, ...options, command: input.command, args: input.args, env: input.env };
    }
    if (!input.url?.trim()) throw new AppError('url is required for HTTP MCP servers.', { code: 'MCP_URL_REQUIRED', statusCode: 400 });
    return { disabled: false, ...options, serverUrl: input.url, headers: input.headers };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, raw: unknown): ProviderMcpServer | null {
    const config = readObjectRecord(raw);
    const base = { provider: this.provider, name, scope };
    if (typeof config?.command === 'string') {
      return { ...base, transport: 'stdio', command: config.command, args: readStringArray(config.args), env: readStringRecord(config.env) };
    }
    const url = config?.url ?? config?.serverUrl;
    if (typeof url === 'string') {
      return { ...base, transport: 'http', url, headers: readStringRecord(config?.headers) };
    }
    return null;
  }
}
