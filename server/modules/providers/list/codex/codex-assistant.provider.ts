import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import {
  callAssistantMcp,
  getAssistantProviderHooks,
  resolveActiveAssistantBinding,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AnyRecord } from '@/shared/types.js';

/** Adds assistant instructions and task tools to a native Codex thread and forwards its dynamic tools to the live submission's MCP endpoint. */
export class CodexAssistantHost {
  private constructor(private binding: NonNullable<ReturnType<typeof resolveActiveAssistantBinding>>, private session: string) {}

  static forSession(cwd: string, session: string) {
    const binding = resolveActiveAssistantBinding(cwd, session);
    return binding ? new CodexAssistantHost(binding, session) : null;
  }

  private async mcp(method: string, params: AnyRecord = {}) {
    const strings = getAssistantProviderHooks().strings(this.binding.owner);
    if (!this.binding.capability)
      throw new Error(strings.taskToolsDenied);
    return callAssistantMcp(this.binding.capability, method, params, {
      owner: this.binding.owner,
      timeoutMs: 10_000,
    });
  }

  async threadOptions(resume: boolean) {
    const hooks = getAssistantProviderHooks();
    const tools = !this.binding.capability || resume ? [] : (await this.mcp('tools/list')).tools;
    return {
      developerInstructions: [hooks.instructions(this.binding.task),
        this.binding.task && this.binding.capability ? await hooks.backgroundReportInstructions(this.session, this.binding.capability) : '',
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
    const strings = getAssistantProviderHooks().strings(this.binding.owner);
    if (!params.tool?.startsWith('assistant_')) throw new Error(strings.unknownTool);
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

/** Relocates a native Codex assistant thread to a new workspace directory. Used by `assistant-directory.service.ts`. */
export async function relocateCodexAssistantThread(thread: string, directory: string): Promise<boolean> {
  const connection = await codexAppServer.connect();
  try {
    const result = await connection.call('thread/resume', {
      threadId: thread,
      cwd: directory,
      excludeTurns: true,
    });
    return result.thread?.id === thread && (result.cwd ?? result.thread.cwd) === directory;
  } finally {
    await connection.dispose();
  }
}
