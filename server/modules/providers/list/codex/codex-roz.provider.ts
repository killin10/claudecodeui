import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import {
  callRozMcp,
  getRozProviderHooks,
  resolveActiveRozContext,
} from '@/modules/providers/services/roz-mcp-bridge.service.js';
import {
  buildRozRoleInstructions,
  sensorUserTurn,
  verifyRozMcpTools,
} from '@/modules/providers/services/roz-turn-preflight.js';
import type { AnyRecord } from '@/shared/types.js';

/** Adds Roz instructions and task tools to a native Codex thread and forwards its dynamic tools to the live submission's MCP endpoint. */
export class CodexRozHost {
  readonly userPrompt?: string;
  private constructor(private rozContext: NonNullable<ReturnType<typeof resolveActiveRozContext>>, private session: string) {
    this.userPrompt = sensorUserTurn(rozContext);
  }

  static forSession(cwd: string, session: string) {
    const context = resolveActiveRozContext(cwd, session);
    return context ? new CodexRozHost(context, session) : null;
  }

  private async mcp(method: string, params: AnyRecord = {}) {
    const strings = getRozProviderHooks().strings(this.rozContext.owner);
    if (!this.rozContext.capability)
      throw new Error(strings.taskToolsDenied);
    return callRozMcp(this.rozContext.capability, method, params, {
      owner: this.rozContext.owner,
      timeoutMs: 10_000,
    });
  }

  private get reviewer() { return this.rozContext.role === 'reviewer'; }

  async threadOptions(resume: boolean) {
    let tools: AnyRecord[] = [];
    if (this.rozContext.capability) {
      ({ tools } = await verifyRozMcpTools({
        capability: this.rozContext.capability,
        owner: this.rozContext.owner,
        task: this.rozContext.task,
        sideChat: this.rozContext.sideChat,
        reviewer: this.reviewer,
        reviewEnabled: this.rozContext.reviewEnabled,
        timeoutMs: 10_000,
      }));
    }
    return {
      developerInstructions: await buildRozRoleInstructions({
        task: this.rozContext.task,
        sideChat: this.rozContext.sideChat,
        reviewer: this.reviewer,
        sessionId: this.session,
        reportToken: this.rozContext.reportToken,
        separator: ' ',
      }),
      ...(!resume && {
        dynamicTools: tools.map((tool: AnyRecord) => ({
          type: 'function',
          name: 'roz_' + tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      }),
    };
  }

  turnOptions() {
    return {
      additionalContext: this.rozContext.context
        ? { assistant: { kind: 'untrusted', name: 'roz_context', value: this.rozContext.context } }
        : {},
    };
  }

  async toolCall(params: AnyRecord) {
    const strings = getRozProviderHooks().strings(this.rozContext.owner);
    if (!params.tool?.startsWith('roz_')) throw new Error(strings.unknownTool);
    const result = await this.mcp('tools/call', {
      name: params.tool.slice('roz_'.length),
      arguments: params.arguments,
    });
    return {
      success: !result.isError,
      contentItems: result.content.map((item: { text: string }) => ({ type: 'inputText', text: item.text })),
    };
  }
}

/** Relocates a native Codex Roz thread to a new workspace directory. Used by `list/codex/codex.provider.ts`. */
export async function relocateCodexRozThread(thread: string, directory: string): Promise<boolean> {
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
