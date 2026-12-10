import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getDatabasePath, userPreferencesDb } from '@/modules/database/index.js';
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

const PI_BASH_APPROVALS_PREFERENCE_KEY = 'pi_bash_approvals';

function getApprovalsFilePath(): string {
  return path.join(path.dirname(getDatabasePath()), 'pi-approvals.json');
}

type StoredApprovalsFile = {
  users: Record<string, string[]>;
};

const fileOperationQueues = new Map<string, Promise<unknown>>();

function serializeFileOp<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(filePath);
  const previous = fileOperationQueues.get(resolved) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.then(
    () => {
      if (fileOperationQueues.get(resolved) === tracked) {
        fileOperationQueues.delete(resolved);
      }
    },
    () => {
      if (fileOperationQueues.get(resolved) === tracked) {
        fileOperationQueues.delete(resolved);
      }
    },
  );
  fileOperationQueues.set(resolved, tracked);
  return next;
}

function normalizeRuleList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) unique.add(trimmed);
    }
  }
  return Array.from(unique).sort();
}

function parseNumericUserId(userId: string | number | null | undefined): number | null {
  if (typeof userId === 'number') {
    return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
  }
  if (typeof userId === 'string' && /^\d+$/.test(userId.trim())) {
    const parsed = Number(userId.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

async function readApprovalsFile(filePath: string): Promise<StoredApprovalsFile> {
  if (!existsSync(filePath)) return { users: {} };
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Partial<StoredApprovalsFile>;
    if (parsed && typeof parsed.users === 'object' && parsed.users) {
      const normalized: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(parsed.users)) {
        if (Array.isArray(value)) {
          normalized[key] = normalizeRuleList(value);
        }
      }
      return { users: normalized };
    }
  } catch {
    // Ignore corrupted approval store and start clean.
  }
  return { users: {} };
}

async function readLegacyUserRules(userKey: string): Promise<string[]> {
  const data = await readApprovalsFile(getApprovalsFilePath());
  return [...(data.users[userKey] ?? [])];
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
 * Per-user persistent Pi approval store backed by SQLite `user_preferences`
 * (key `'pi_bash_approvals'`) with one-time lazy migration from legacy
 * `~/.cloudcli/pi-approvals.json`. Explicit `filePath` overrides remain
 * file-backed with serialized writes for isolated unit tests.
 * Used by `list/pi/pi-runtime.ts`, `provider-extensions.routes.ts`, and Pi tests.
 */
export const piApprovalStore = {
  async listRules(userId: string | number | null | undefined, filePath?: string): Promise<string[]> {
    if (userId == null) return [];
    if (filePath !== undefined) {
      return serializeFileOp(filePath, async () => {
        const data = await readApprovalsFile(filePath);
        return [...(data.users[String(userId)] ?? [])];
      });
    }
    const numericUserId = parseNumericUserId(userId);
    if (numericUserId == null) return [];
    const existing = userPreferencesDb.getPreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY);
    if (existing.found) {
      return normalizeRuleList(existing.value);
    }
    const legacyRules = await readLegacyUserRules(String(numericUserId));
    if (legacyRules.length === 0) return [];
    try {
      return userPreferencesDb.updatePreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY, (current) => {
        if (current.found) {
          return { write: false, result: normalizeRuleList(current.value) };
        }
        return { write: true, value: legacyRules, result: legacyRules };
      });
    } catch {
      return legacyRules;
    }
  },

  async addRule(userId: string | number | null | undefined, rule: string, filePath?: string): Promise<string[]> {
    const trimmed = rule.trim();
    if (userId == null || !trimmed) return this.listRules(userId, filePath);
    if (filePath !== undefined) {
      return serializeFileOp(filePath, async () => {
        const key = String(userId);
        const data = await readApprovalsFile(filePath);
        const existing = new Set(data.users[key] ?? []);
        if (!existing.has(trimmed)) {
          existing.add(trimmed);
          data.users[key] = Array.from(existing).sort();
          await writeApprovalsFile(filePath, data);
        }
        return [...(data.users[key] ?? [])];
      });
    }
    const numericUserId = parseNumericUserId(userId);
    if (numericUserId == null) return [];
    const existing = userPreferencesDb.getPreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY);
    const legacyRules = existing.found ? [] : await readLegacyUserRules(String(numericUserId));
    return userPreferencesDb.updatePreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY, (current) => {
      const base = current.found ? normalizeRuleList(current.value) : legacyRules;
      const next = new Set(base);
      const changed = !current.found || !next.has(trimmed);
      next.add(trimmed);
      const sorted = Array.from(next).sort();
      return changed ? { write: true, value: sorted, result: sorted } : { write: false, result: sorted };
    });
  },

  async removeRule(userId: string | number | null | undefined, rule: string, filePath?: string): Promise<string[]> {
    const trimmed = rule.trim();
    if (userId == null || !trimmed) return this.listRules(userId, filePath);
    if (filePath !== undefined) {
      return serializeFileOp(filePath, async () => {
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
      });
    }
    const numericUserId = parseNumericUserId(userId);
    if (numericUserId == null) return [];
    const existing = userPreferencesDb.getPreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY);
    const legacyRules = existing.found ? [] : await readLegacyUserRules(String(numericUserId));
    return userPreferencesDb.updatePreference(numericUserId, PI_BASH_APPROVALS_PREFERENCE_KEY, (current) => {
      const base = current.found ? normalizeRuleList(current.value) : legacyRules;
      const next = base.filter((entry) => entry !== trimmed);
      // Persist `[]` when emptied so stale legacy JSON cannot resurrect removed rules.
      const shouldWrite = current.found ? next.length !== base.length : legacyRules.length > 0;
      return shouldWrite ? { write: true, value: next, result: next } : { write: false, result: next };
    });
  },
};
