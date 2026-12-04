import { activeAssistantBinding, assistantStrings } from '@/modules/database/index.js';

import type { AnyRecord } from '@/shared/types.js';
import { assistantInstructions } from '../../assistant-instructions.js';
import type { CodexRpcConnection } from './codex-app-server.client.js';

/** Builds a restricted Codex thread and forwards its dynamic tools to the live submission's MCP endpoint. */
export class CodexAssistantHost {
  private constructor(private binding: NonNullable<ReturnType<typeof activeAssistantBinding>>) {}

  static forSession(cwd: string, session: string) {
    const binding = activeAssistantBinding(cwd, session);
    return binding ? new CodexAssistantHost(binding) : null;
  }

  private async mcp(method: string, params: AnyRecord = {}) {
    if (this.binding.task || !this.binding.capability)
      throw new Error(assistantStrings(this.binding.owner).taskToolsDenied);
    const response = await fetch(
      'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp',
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + this.binding.capability, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      },
    );
    if (!response.ok) throw new Error(assistantStrings(this.binding.owner).toolsOffline);
    const reply = (await response.json()) as { error?: unknown; result?: AnyRecord };
    if (reply.error || !reply.result) throw new Error(assistantStrings(this.binding.owner).toolFailed);
    return reply.result;
  }

  async threadOptions(connection: CodexRpcConnection, cwd: string, resume: boolean) {
    const { config } = await connection.call('config/read', { cwd });
    const disable = (names: string[]) => Object.fromEntries(names.map((name) => [name, { enabled: false }]));
    const tools = this.binding.task ? [] : (await this.mcp('tools/list')).tools;
    return {
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: assistantInstructions(this.binding.task),
      ...(!resume && {
        environments: [],
        dynamicTools: tools.map((tool: AnyRecord) => ({
          type: 'function',
          name: 'assistant_' + tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      }),
      config: {
        mcp_servers: disable(Object.keys(config.mcp_servers ?? {})),
        apps: disable([...Object.keys(config.apps ?? {}), '_default']),
        web_search: 'disabled',
        features: {
          plugins: false,
          apps: false,
          hooks: false,
          shell_tool: false,
          unified_exec: false,
          multi_agent: false,
          multi_agent_v2: false,
          browser_use: false,
          computer_use: false,
          image_generation: false,
        },
      },
    };
  }

  turnOptions() {
    return {
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly' },
      environments: [],
      additionalContext: this.binding.context
        ? { assistant: { kind: 'untrusted', name: 'assistant_context', value: this.binding.context } }
        : {},
    };
  }

  async toolCall(params: AnyRecord) {
    if (!params.tool?.startsWith('assistant_')) throw new Error(assistantStrings(this.binding.owner).unknownTool);
    const result = await this.mcp('tools/call', {
      name: params.tool.slice('assistant_'.length),
      arguments: params.arguments,
    });
    return {
      success: !result.isError,
      contentItems: result.content.map((item: { text: string }) => ({ type: 'inputText', text: item.text })),
    };
  }
}
