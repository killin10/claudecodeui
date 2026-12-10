import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import {
  callAssistantMcp,
  getAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AnyRecord } from '@/shared/types.js';

/** Adds assistant instructions and task tools to a native Codex thread and forwards its dynamic tools to the live submission's MCP endpoint. */
export class CodexAssistantHost {
  private constructor(private assistantContext: NonNullable<ReturnType<typeof resolveActiveAssistantContext>>, private session: string) {}

  static forSession(cwd: string, session: string) {
    const context = resolveActiveAssistantContext(cwd, session);
    return context ? new CodexAssistantHost(context, session) : null;
  }

  private async mcp(method: string, params: AnyRecord = {}) {
    const strings = getAssistantProviderHooks().strings(this.assistantContext.owner);
    if (!this.assistantContext.capability)
      throw new Error(strings.taskToolsDenied);
    return callAssistantMcp(this.assistantContext.capability, method, params, {
      owner: this.assistantContext.owner,
      timeoutMs: 10_000,
    });
  }

  async threadOptions(resume: boolean) {
    const hooks = getAssistantProviderHooks();
    const strings = hooks.strings(this.assistantContext.owner);
    let tools: AnyRecord[] = [];
    if (this.assistantContext.capability) {
      const listed = await this.mcp('tools/list');
      tools = Array.isArray(listed.tools) ? (listed.tools as AnyRecord[]) : [];
      const available = new Set(tools.map((tool) => tool?.name));
      if (!hooks.requiredTools(this.assistantContext.task).every((name) => available.has(name))) {
        throw new Error(strings.toolsOffline);
      }
    }
    return {
      developerInstructions: [hooks.instructions(this.assistantContext.task),
        this.assistantContext.task && this.assistantContext.capability ? await hooks.backgroundReportInstructions(this.session, this.assistantContext.capability) : '',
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
      additionalContext: this.assistantContext.context
        ? { assistant: { kind: 'untrusted', name: 'assistant_context', value: this.assistantContext.context } }
        : {},
    };
  }

  async toolCall(params: AnyRecord) {
    const strings = getAssistantProviderHooks().strings(this.assistantContext.owner);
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
