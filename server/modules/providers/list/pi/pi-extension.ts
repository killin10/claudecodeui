// Loaded inside Pi itself. Keep this file independent of CloudCLI's module loader.
import { readFileSync, unlinkSync } from 'node:fs';

type TurnBinding = {
  ready: string;
  mode: string;
  tools: string[];
  approvedRules?: string[];
  endpoint?: string;
  token?: string;
};

type ExtensionHost = {
  registerMcpServer(name: string, config: object): void;
  getActiveTools(): string[];
  registerCommand(name: string, command: { description: string; handler(args: string, ctx: {
    ui: { notify(message: string, level: string): void };
  }): Promise<void> }): void;
  on(event: 'tool_call', callback: (event: { toolName: string; input: unknown }, context: {
    ui: { confirm(title: string, message: string): Promise<boolean> };
  }) => Promise<void | { block: true; reason: string }>): void;
  on(event: 'session_start', callback: (_: unknown, context: {
    ui: { notify(message: string, level: string): void };
  }) => void): void;
};

const SHELL_COMPOUND_PATTERN = /[|&;<>`\n\r]|\$\(/;

function buildRuleKey(toolName: string, input: unknown): string {
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  if (toolName === 'bash') {
    const command = typeof record.command === 'string' ? record.command.trim() : '';
    if (!command) return 'Bash';
    if (SHELL_COMPOUND_PATTERN.test(command)) return `Bash(${command})`;
    const tokens = command.split(/\s+/);
    const head = tokens[0] ?? '';
    if (!head || head.includes('=')) return `Bash(${command})`;
    return tokens.length === 1 ? `Bash(${head})` : `Bash(${head}:*)`;
  }
  if (toolName === 'edit') return 'Edit';
  if (toolName === 'write') return 'Write';
  return toolName;
}

function readTurnBinding(): TurnBinding {
  const scopeFile = process.env.CLOUDCLI_PI_TURN_FILE;
  delete process.env.CLOUDCLI_PI_TURN_FILE;
  if (scopeFile) {
    const raw = readFileSync(scopeFile, 'utf8');
    try {
      unlinkSync(scopeFile);
    } catch {
      // Agent temp directory cleanup also removes the file at turn end.
    }
    return JSON.parse(raw) as TurnBinding;
  }
  const inline = process.env.CLOUDCLI_PI_TURN;
  delete process.env.CLOUDCLI_PI_TURN;
  if (!inline) {
    throw new Error('Missing CloudCLI Pi turn scope.');
  }
  return JSON.parse(inline) as TurnBinding;
}

/** Explicit Pi 1.7 extension: binds loopback MCP and mediates tools before execution. */
export default function cloudCliExtension(pi: ExtensionHost) {
  const binding = readTurnBinding();
  if (binding.endpoint) {
    pi.registerMcpServer('cloudcli_assistant', {
      url: binding.endpoint,
      exposure: 'direct',
      headers: { Authorization: `Bearer ${binding.token}` },
    });
  }
  const readOnly = new Set(['read', 'find', 'grep', 'ls']);
  const fileEditTools = new Set(['edit', 'write']);
  const approvedRules = new Set(binding.approvedRules ?? []);
  // MCP connects asynchronously. Confirm the actual model-facing role before sending any user data.
  pi.registerCommand('cloudcli-check-tools', {
    description: 'Verify the tools for this CloudCLI submission.',
    async handler(_, ctx) {
      const expected = [...binding.tools].sort().join(',');
      const deadline = Date.now() + 10_000;
      do {
        const active = pi.getActiveTools().filter((name) => name.startsWith('mcp__')).sort();
        if (active.join(',') === expected) {
          ctx.ui.notify(binding.ready + ':tools', 'info');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
    },
  });
  pi.on('tool_call', async (event, ctx) => {
    if (binding.tools.includes(event.toolName) || readOnly.has(event.toolName)) return;
    if (binding.mode === 'plan') {
      return {
        block: true,
        reason: 'Plan mode is read-only. Present your plan to the user without modifying files or running shell commands.',
      };
    }
    if (binding.mode === 'bypassPermissions') return;
    const rule = buildRuleKey(event.toolName, event.input);
    if (approvedRules.has(rule) || (event.toolName === 'bash' && approvedRules.has('Bash'))) return;
    if (binding.mode === 'acceptEdits' && fileEditTools.has(event.toolName)) return;
    if (await ctx.ui.confirm('CloudCLI tool permission', JSON.stringify(event))) return;
    return { block: true, reason: 'CloudCLI denied this tool call.' };
  });
  pi.on('session_start', (_, ctx) => ctx.ui.notify(binding.ready, 'info'));
}
