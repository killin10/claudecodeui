// Loaded inside Pi itself. Keep this file independent of CloudCLI's module loader.
import { readFileSync, unlinkSync } from 'node:fs';

type TurnBinding = {
  ready: string;
  mode: string;
  isRoz?: boolean;
  unattended?: boolean;
  reviewer?: boolean;
  tools: string[];
  approvedRules?: string[];
  endpoint?: string;
  token?: string;
};

type ExtensionUi = {
  notify(message: string, level: string): void;
  confirm(title: string, message: string): Promise<boolean>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
};

type ExtensionHost = {
  registerMcpServer(name: string, config: object): void;
  getActiveTools(): string[];
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: { ui: ExtensionUi },
    ): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }>;
  }): void;
  registerCommand(name: string, command: { description: string; handler(args: string, ctx: {
    ui: { notify(message: string, level: string): void };
  }): Promise<void> }): void;
  on(event: 'tool_call', callback: (event: { toolName: string; input: unknown }, context: {
    ui: ExtensionUi;
  }) => Promise<void | { block: true; reason: string }>): void;
  on(event: 'session_start', callback: (_: unknown, context: {
    ui: { notify(message: string, level: string): void };
  }) => void): void;
};

const SHELL_COMPOUND_PATTERN = /[|&;<>`\n\r]|\$\(/;
const HIGH_RISK_BASH_PATTERNS = [
  /\brm\s+-[a-zA-Z]*[rf]/i,
  /\bsudo\b/i,
  /\bgit\s+push\b[^\n]*(?:--force\b|-f\b)/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-zA-Z]*f/i,
  /\b(?:mkfs|dd|shutdown|reboot|halt|poweroff)\b/i,
  /\b(?:chmod|chown)\s+-R\b/i,
  /\b(?:kill\s+-9|pkill|killall)\b/i,
  /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|zsh)\b/i,
  /\bdrop\s+(?:table|database)\b/i,
];

function isHighRiskBash(input: unknown): boolean {
  const command = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>).command
    : undefined;
  return typeof command === 'string' && HIGH_RISK_BASH_PATTERNS.some((pattern) => pattern.test(command));
}

function normalizeCommandSpaces(command: string): string {
  // Collapse horizontal whitespace only; preserve \n/\r because shells treat newlines as command separators.
  return command.trim().replace(/[ \t]+/g, ' ');
}

function matchesBashRule(rule: string, rawCommand: string): boolean {
  const trimmedRule = rule.trim();
  if (trimmedRule === 'Bash' || trimmedRule === 'Bash(*)' || trimmedRule === 'Bash(:*)') {
    return true;
  }
  if (!trimmedRule.startsWith('Bash(') || !trimmedRule.endsWith(')')) {
    return false;
  }
  const inner = trimmedRule.slice('Bash('.length, -1).trim();
  if (!inner) return false;
  const trimmedCommand = rawCommand.trim();
  if (!trimmedCommand) return false;
  const normalizedCommand = normalizeCommandSpaces(trimmedCommand);

  if (inner.endsWith(':*') || inner.endsWith(' *')) {
    if (SHELL_COMPOUND_PATTERN.test(trimmedCommand)) return false;
    const prefix = normalizeCommandSpaces(inner.slice(0, -2));
    if (!prefix) return true;
    return normalizedCommand === prefix || normalizedCommand.startsWith(`${prefix} `);
  }

  return trimmedCommand === inner || normalizedCommand === normalizeCommandSpaces(inner);
}

function isRuleApproved(approvedRules: Set<string>, toolName: string, input: unknown): boolean {
  if (approvedRules.size === 0) return false;
  if (toolName === 'bash' || toolName === 'powershell') {
    const record = input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
    const command = typeof record.command === 'string' ? record.command : '';
    for (const rule of approvedRules) {
      if (matchesBashRule(rule, command)) return true;
    }
    return false;
  }
  return approvedRules.has(buildRuleKey(toolName, input));
}

function buildRuleKey(toolName: string, input: unknown): string {
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  if (toolName === 'bash' || toolName === 'powershell') {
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

function parseApprovalDecision(raw: unknown): { allow: boolean; message?: string } {
  if (raw === true) return { allow: true };
  if (raw == null || raw === false) return { allow: false };
  if (typeof raw !== 'string') return { allow: false };
  const trimmed = raw.trim();
  if (!trimmed) return { allow: false };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'boolean') return { allow: parsed };
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const allow = record.allow === true;
      const message = typeof record.message === 'string' && record.message.trim()
        ? record.message.trim()
        : undefined;
      return { allow, ...(message ? { message } : {}) };
    }
  } catch {
    // Fall back to plain string interpretation for backward compatibility.
  }
  if (/^(true|yes|allow)$/i.test(trimmed)) return { allow: true };
  if (/^(false|no|deny)$/i.test(trimmed)) return { allow: false };
  return { allow: false, message: trimmed };
}

/** Explicit Pi 1.8 extension: binds loopback MCP, mediates tool approvals, and exposes ExitPlanMode & AskUserQuestion. */
export default function cloudCliExtension(pi: ExtensionHost) {
  const binding = readTurnBinding();
  let currentMode = binding.mode;

  if (binding.endpoint) {
    pi.registerMcpServer('cloudcli_roz', {
      url: binding.endpoint,
      exposure: 'direct',
      headers: { Authorization: `Bearer ${binding.token}` },
    });
  }

  if (!binding.isRoz) {
    pi.registerTool({
      name: 'exit_plan_mode',
      label: 'Exit Plan Mode',
      description: 'Present your completed Markdown implementation plan to the user for approval before exiting read-only Plan Mode and making changes.',
      parameters: {
        type: 'object',
        properties: {
          plan: { type: 'string', description: 'Complete Markdown implementation plan for user review.' },
        },
        required: ['plan'],
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const plan = typeof params.plan === 'string' ? params.plan : '';
        const rawDecision = await ctx.ui.input('CloudCLI exit plan mode', JSON.stringify({ plan }));
        const decision = parseApprovalDecision(rawDecision);
        if (decision.allow) {
          currentMode = 'acceptEdits';
          return {
            content: [{ type: 'text', text: 'Plan approved by user. Plan Mode exited; proceed with implementation.' }],
            details: { approved: true },
          };
        }
        const feedbackText = decision.message
          ? `User requested revisions to the plan: ${decision.message}\nStay in Plan Mode and revise based on this feedback.`
          : 'User requested revisions to the plan. Stay in Plan Mode and revise based on feedback.';
        return {
          content: [{ type: 'text', text: feedbackText }],
          details: { approved: false, ...(decision.message ? { feedback: decision.message } : {}) },
        };
      },
    });

    pi.registerTool({
      name: 'ask_user_question',
      label: 'Ask User Question',
      description: 'Ask the user one or more structured multiple-choice or free-text clarifying questions inline in Chat.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string' },
                header: { type: 'string' },
                multiSelect: { type: 'boolean' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                    required: ['label'],
                  },
                },
              },
              required: ['question', 'options'],
            },
          },
        },
        required: ['questions'],
      },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const questions = Array.isArray(params.questions) ? params.questions : [];
        const response = await ctx.ui.input('CloudCLI ask user question', JSON.stringify({ questions }));
        return {
          content: [{ type: 'text', text: response || 'User skipped the question.' }],
          details: {},
        };
      },
    });
  }

  const readOnly = new Set([
    'read',
    'find',
    'grep',
    'ls',
    'exit_plan_mode',
    'ask_user_question',
    'tool_search',
    'list_mcp_resources',
    'list_mcp_resource_templates',
    'read_mcp_resource',
  ]);
  const fileEditTools = new Set(['edit', 'write']);
  const approvedRules = new Set(binding.approvedRules ?? []);
  // MCP connects asynchronously. Confirm the actual model-facing role before sending any user data.
  pi.registerCommand('cloudcli-check-tools', {
    description: 'Verify the tools for this CloudCLI submission.',
    async handler(_, ctx) {
      const expected = [...binding.tools].sort().join(',');
      const deadline = Date.now() + 10_000;
      do {
        const active = pi.getActiveTools().filter((name) => name.startsWith('mcp__cloudcli_roz__')).sort();
        if (active.join(',') === expected) {
          ctx.ui.notify(binding.ready + ':tools', 'info');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
    },
  });
  pi.on('tool_call', async (event, ctx) => {
    if (binding.tools.includes(event.toolName)) return;
    if (binding.reviewer && !['read','grep','find','ls'].includes(event.toolName))
      return { block: true, reason: 'Review is read-only.' };
    if (readOnly.has(event.toolName)) return;
    if (currentMode === 'plan') {
      const reason = binding.isRoz || binding.unattended
        ? 'Plan mode is read-only. Present your plan in your response without modifying files or running shell commands.'
        : 'Plan mode is read-only. Call exit_plan_mode with your plan for user approval before modifying files or running shell commands.';
      return {
        block: true,
        reason,
      };
    }
    if (currentMode === 'bypassPermissions') return;
    const isShellTool = event.toolName === 'bash' || event.toolName === 'powershell';
    const isUserMcpTool = event.toolName.startsWith('mcp__') || event.toolName === 'codemode';
    if (isRuleApproved(approvedRules, event.toolName, event.input)) return;
    if (currentMode === 'acceptEdits' && fileEditTools.has(event.toolName)) return;
    if (currentMode === 'auto') {
      if (fileEditTools.has(event.toolName) || isUserMcpTool) return;
      if (isShellTool && !isHighRiskBash(event.input)) return;
    }
    const rawDecision = await ctx.ui.input('CloudCLI tool permission', JSON.stringify(event));
    const decision = parseApprovalDecision(rawDecision);
    if (decision.allow) return;
    return {
      block: true,
      reason: decision.message ? `User denied tool use: ${decision.message}` : 'CloudCLI denied this tool call.',
    };
  });
  pi.on('session_start', (_, ctx) => ctx.ui.notify(binding.ready, 'info'));
}
