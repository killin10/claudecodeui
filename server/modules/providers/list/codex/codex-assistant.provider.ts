import { activeAssistantBinding, assistantStrings } from '@/modules/database/index.js';
import { invokeRegisteredAssistantMcp } from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AnyRecord } from '@/shared/types.js';

import { backgroundReportInstructions } from '../../assistant-report.js';
import { assistantInstructions } from '../../assistant-instructions.js';

/** Adds assistant instructions and task tools to a native Codex thread and forwards its dynamic tools to the live submission's MCP endpoint. */
export class CodexAssistantHost {
  private constructor(private binding: NonNullable<ReturnType<typeof activeAssistantBinding>>, private session: string) {}

  static forSession(cwd: string, session: string) {
    const binding = activeAssistantBinding(cwd, session);
    return binding ? new CodexAssistantHost(binding, session) : null;
  }

  private async mcp(method: string, params: AnyRecord = {}) {
    if (!this.binding.capability)
      throw new Error(assistantStrings(this.binding.owner).taskToolsDenied);
    const local = await invokeRegisteredAssistantMcp(this.binding.capability, method, params);
    if (local) {
      if (local.status !== 200) throw new Error(assistantStrings(this.binding.owner).toolsOffline);
      if (local.payload?.error || !local.payload?.result) {
        throw new Error(assistantStrings(this.binding.owner).toolFailed);
      }
      return local.payload.result;
    }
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

  async threadOptions(resume: boolean) {
    const tools = !this.binding.capability || resume ? [] : (await this.mcp('tools/list')).tools;
    return {
      developerInstructions: [assistantInstructions(this.binding.task),
        this.binding.task && this.binding.capability ? await backgroundReportInstructions(this.session, this.binding.capability) : '',
      ].filter(Boolean).join(' '),
      ...(!resume && {
        dynamicTools: tools.map((tool: AnyRecord) => ({
          type: 'function',
          name: 'assistant_' + tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      }),
    };
  }

  turnOptions() {
    return {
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
