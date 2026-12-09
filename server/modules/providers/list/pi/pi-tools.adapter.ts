import type { AnyRecord } from '@/shared/types.js';

type NormalizedPiToolStart = {
  toolName: string;
  toolInput: unknown;
};

type NormalizedPiToolResult = {
  content: string;
  isError: boolean;
  toolUseResult?: AnyRecord;
};

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

function normalizeEditInput(input: AnyRecord): AnyRecord {
  const filePath = input.path ?? input.file_path ?? '';
  const rawEdits = Array.isArray(input.edits) ? input.edits.map(asRecord) : null;
  if (rawEdits && rawEdits.length > 0) {
    if (rawEdits.length === 1) {
      return {
        file_path: filePath,
        old_string: String(rawEdits[0].oldText ?? rawEdits[0].old_string ?? ''),
        new_string: String(rawEdits[0].newText ?? rawEdits[0].new_string ?? ''),
      };
    }
    return {
      file_path: filePath,
      old_string: rawEdits.map((item) => String(item.oldText ?? item.old_string ?? '')).join('\n---\n'),
      new_string: rawEdits.map((item) => String(item.newText ?? item.new_string ?? '')).join('\n---\n'),
    };
  }
  return {
    file_path: filePath,
    old_string: String(input.oldText ?? input.old_string ?? ''),
    new_string: String(input.newText ?? input.new_string ?? ''),
  };
}

/**
 * Translates Pi's lowercase built-in tool names and argument shapes into CloudCLI's
 * standard ToolRenderer contract (`Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`)
 * without modifying upstream frontend tool configs.
 * Used by `list/pi/pi-turn.ts`.
 */
export function normalizePiToolStart(toolName: string, rawArgs: unknown): NormalizedPiToolStart {
  const input = asRecord(rawArgs);
  switch (toolName) {
    case 'bash':
    case 'powershell':
      return {
        toolName: 'Bash',
        toolInput: {
          command: typeof input.command === 'string' ? input.command : '',
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
        },
      };
    case 'read':
      return {
        toolName: 'Read',
        toolInput: {
          file_path: typeof input.path === 'string' ? input.path : (typeof input.file_path === 'string' ? input.file_path : ''),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
      };
    case 'write':
      return {
        toolName: 'Write',
        toolInput: {
          file_path: typeof input.path === 'string' ? input.path : (typeof input.file_path === 'string' ? input.file_path : ''),
          content: typeof input.content === 'string' ? input.content : '',
        },
      };
    case 'edit':
      return {
        toolName: 'Edit',
        toolInput: normalizeEditInput(input),
      };
    case 'grep':
      return {
        toolName: 'Grep',
        toolInput: {
          pattern: typeof input.pattern === 'string' ? input.pattern : '',
          ...(typeof input.path === 'string' ? { path: input.path } : {}),
          ...(typeof input.glob === 'string' ? { glob: input.glob } : {}),
        },
      };
    case 'find':
      return {
        toolName: 'Glob',
        toolInput: {
          pattern: typeof input.pattern === 'string' ? input.pattern : '*',
          ...(typeof input.path === 'string' ? { path: input.path } : {}),
        },
      };
    case 'ls':
      return {
        toolName: 'Glob',
        toolInput: {
          pattern: '*',
          ...(typeof input.path === 'string' ? { path: input.path } : {}),
        },
      };
    case 'exit_plan_mode':
      return {
        toolName: 'ExitPlanMode',
        toolInput: {
          plan: typeof input.plan === 'string' ? input.plan : '',
        },
      };
    case 'ask_user_question':
      return {
        toolName: 'AskUserQuestion',
        toolInput: {
          questions: Array.isArray(input.questions) ? input.questions : [],
        },
      };
    default:
      return { toolName, toolInput: rawArgs };
  }
}

/**
 * Extracts readable text from Pi's structured tool result (`{ content: [{ type: 'text', text }] }`)
 * for both streaming `tool_execution_update` progress and terminal `tool_execution_end` results.
 * Used by `list/pi/pi-turn.ts`.
 */
export function extractPiToolOutput(result: unknown): string {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (typeof result === 'object' && !Array.isArray(result)) {
    const record = result as AnyRecord;
    if (Array.isArray(record.content)) {
      const parts: string[] = [];
      for (const item of record.content) {
        if (!item || typeof item !== 'object') continue;
        const block = item as AnyRecord;
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (block.type === 'image') {
          parts.push(`[image: ${typeof block.mimeType === 'string' ? block.mimeType : 'binary'}]`);
        }
      }
      if (parts.length > 0) return parts.join('\n');
    }
    if (typeof record.text === 'string') return record.text;
    if (typeof record.message === 'string') return record.message;
  }
  return JSON.stringify(result);
}

function extractMatchedFiles(toolName: string, text: string): string[] | null {
  if (toolName !== 'Grep' && toolName !== 'Glob') return null;
  const trimmed = text.trim();
  if (!trimmed || /^no\s+(matches|files)/i.test(trimmed)) return [];
  const seen = new Set<string>();
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('[')) continue;
    // Grep outputs `path:line: content` or `path:line- context`; Glob/find/ls output paths one per line.
    const candidate = toolName === 'Grep' ? line.split(/:\d+[:|-]/)[0]?.trim() : line;
    if (candidate && !candidate.startsWith('...')) {
      seen.add(candidate);
    }
  }
  return Array.from(seen);
}

/**
 * Builds CloudCLI's `toolResult` payload from a terminal Pi tool execution event,
 * attaching `toolUseResult.filenames` for `Grep`/`Glob` so the file-list UI renders natively.
 * Used by `list/pi/pi-turn.ts`.
 */
export function buildPiToolResult(
  normalizedToolName: string,
  result: unknown,
  isError: boolean,
): NormalizedPiToolResult {
  const content = extractPiToolOutput(result);
  const filenames = isError ? null : extractMatchedFiles(normalizedToolName, content);
  return {
    content,
    isError,
    ...(filenames ? { toolUseResult: { filenames, numFiles: filenames.length } } : {}),
  };
}
