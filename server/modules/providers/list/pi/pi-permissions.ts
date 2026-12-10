import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getDatabasePath } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';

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
] as const;

/** Reports whether a shell command should still prompt for explicit approval in `auto` mode. Used by Pi unit tests. */
export function isHighRiskPiBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return HIGH_RISK_BASH_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

function readBashRule(command: string): { rule: string; pattern?: string } {
  const trimmed = command.trim();
  if (!trimmed) return { rule: 'Bash' };
  // Never broaden compound/piped/subshell commands into a first-token wildcard rule.
  if (SHELL_COMPOUND_PATTERN.test(trimmed)) {
    return { rule: `Bash(${trimmed})`, pattern: trimmed };
  }
  const tokens = trimmed.split(/\s+/);
  const head = tokens[0] ?? '';
  if (!head || head.includes('=')) {
    return { rule: `Bash(${trimmed})`, pattern: trimmed };
  }
  if (tokens.length === 1) {
    return { rule: `Bash(${head})`, pattern: trimmed };
  }
  return { rule: `Bash(${head}:*)`, pattern: trimmed };
}

/**
 * Derives a fine-grained permission rule string and display pattern for a Pi tool call.
 * Used by `list/pi/pi-turn.ts` and `list/pi/pi-runtime.ts`.
 */
export function buildPiPermissionRule(toolName: string, rawInput: unknown): { rule: string; pattern?: string } {
  const input = asRecord(rawInput);
  if (toolName === 'bash' || toolName === 'Bash' || toolName === 'powershell') {
    return readBashRule(typeof input.command === 'string' ? input.command : '');
  }
  if (toolName === 'edit' || toolName === 'Edit') {
    const filePath = typeof input.path === 'string' ? input.path : (typeof input.file_path === 'string' ? input.file_path : undefined);
    return { rule: 'Edit', ...(filePath ? { pattern: filePath } : {}) };
  }
  if (toolName === 'write' || toolName === 'Write') {
    const filePath = typeof input.path === 'string' ? input.path : (typeof input.file_path === 'string' ? input.file_path : undefined);
    return { rule: 'Write', ...(filePath ? { pattern: filePath } : {}) };
  }
  return { rule: toolName };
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
    // Prefix wildcards must never match compound/piped/subshell commands.
    if (SHELL_COMPOUND_PATTERN.test(trimmedCommand)) return false;
    const prefix = normalizeCommandSpaces(inner.slice(0, -2));
    if (!prefix) return true;
    return normalizedCommand === prefix || normalizedCommand.startsWith(`${prefix} `);
  }

  return trimmedCommand === inner || normalizedCommand === normalizeCommandSpaces(inner);
}

/** Reports whether a Pi tool call matches any rule in `approvedRules`. Used by `list/pi/pi-turn.ts`. */
export function isPiToolCallApproved(approvedRules: ReadonlySet<string>, toolName: string, rawInput: unknown): boolean {
  if (approvedRules.size === 0) return false;
  const isShellTool = toolName === 'bash' || toolName === 'Bash' || toolName === 'powershell';
  if (isShellTool) {
    const input = asRecord(rawInput);
    const command = typeof input.command === 'string' ? input.command : '';
    for (const rule of approvedRules) {
      if (matchesBashRule(rule, command)) return true;
    }
    return false;
  }
  const { rule } = buildPiPermissionRule(toolName, rawInput);
  return approvedRules.has(rule);
}

function getApprovalsFilePath(): string {
  return path.join(path.dirname(getDatabasePath()), 'pi-approvals.json');
}

type StoredApprovalsFile = {
  users: Record<string, string[]>;
};

async function readApprovalsFile(filePath: string): Promise<StoredApprovalsFile> {
  if (!existsSync(filePath)) return { users: {} };
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Partial<StoredApprovalsFile>;
    if (parsed && typeof parsed.users === 'object' && parsed.users) {
      const normalized: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(parsed.users)) {
        if (Array.isArray(value)) {
          normalized[key] = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
        }
      }
      return { users: normalized };
    }
  } catch {
    // Ignore corrupted approval store and start clean.
  }
  return { users: {} };
}

async function writeApprovalsFile(filePath: string, data: StoredApprovalsFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
}

/**
 * File-backed per-user persistent approval store (`~/.cloudcli/pi-approvals.json`).
 * Survives CloudCLI restarts without altering SQLite schema or upstream files.
 * Used by `list/pi/pi-runtime.ts`.
 */
export const piApprovalStore = {
  async listRules(userId: string | number | null | undefined, filePath = getApprovalsFilePath()): Promise<string[]> {
    if (userId == null) return [];
    const data = await readApprovalsFile(filePath);
    return [...(data.users[String(userId)] ?? [])];
  },

  async addRule(userId: string | number | null | undefined, rule: string, filePath = getApprovalsFilePath()): Promise<string[]> {
    const trimmed = rule.trim();
    if (userId == null || !trimmed) return this.listRules(userId, filePath);
    const key = String(userId);
    const data = await readApprovalsFile(filePath);
    const existing = new Set(data.users[key] ?? []);
    if (!existing.has(trimmed)) {
      existing.add(trimmed);
      data.users[key] = Array.from(existing).sort();
      await writeApprovalsFile(filePath, data);
    }
    return [...(data.users[key] ?? [])];
  },

  async removeRule(userId: string | number | null | undefined, rule: string, filePath = getApprovalsFilePath()): Promise<string[]> {
    const trimmed = rule.trim();
    if (userId == null || !trimmed) return this.listRules(userId, filePath);
    const key = String(userId);
    const data = await readApprovalsFile(filePath);
    const next = (data.users[key] ?? []).filter((entry) => entry !== trimmed);
    if (next.length !== (data.users[key] ?? []).length) {
      if (next.length === 0) {
        delete data.users[key];
      } else {
        data.users[key] = next;
      }
      await writeApprovalsFile(filePath, data);
    }
    return next;
  },
};
