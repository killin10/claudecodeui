import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import express, { type NextFunction, type Request, type Response } from 'express';

import { AppError } from '@/shared/utils.js';

//----------------- EXECUTION DISPATCH CONTEXT ------------
/**
 * Async context carrying the active submission id across runtime dispatch.
 * Used by Session Control, Personal Agent, and Providers assistant context lookups
 * to verify which dispatched submission owns the current provider turn.
 */
export const dispatchIdentity = new AsyncLocalStorage<string>();

// ---------------------------
//----------------- PROVIDER POLICY PREDICATES ------------
/** Canonical list of supported LLM provider identifiers used across routes and services. */
export const LLM_PROVIDERS = ['claude', 'codex', 'opencode', 'cursor', 'antigravity', 'pi'] as const;

/** Human-readable provider display names for backend command output and diagnostics. */
export const LLM_PROVIDER_LABELS: Readonly<Record<(typeof LLM_PROVIDERS)[number], string>> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  pi: 'Pi',
};

/** Providers whose sessions are strictly private to the creating user. */
export const OWNER_SCOPED_PROVIDERS = ['antigravity', 'pi'] as const;

/** Providers whose conversation transcript is persisted directly in CloudCLI's `session_messages` table. */
export const MANAGED_TRANSCRIPT_PROVIDERS = ['antigravity', 'pi'] as const;

/**
 * Returns true for providers whose sessions are strictly scoped to the creating
 * user across REST queries, WebSocket broadcasts, side questions, and search.
 * Used by Database, Providers, Session Control, and WebSocket modules so privacy
 * policy is defined in one place instead of scattering raw provider string checks.
 */
export function isOwnerScopedProvider(provider: string | null | undefined): boolean {
  return typeof provider === 'string' && (OWNER_SCOPED_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Returns true for providers whose conversation transcript is persisted directly
 * in CloudCLI's managed SQLite message store (`session_messages`) rather than
 * synced from external native transcript files.
 * Used by Database and Providers to apply managed-transcript context clearing and watcher rules.
 */
export function isManagedTranscriptProvider(provider: string | null | undefined): boolean {
  return typeof provider === 'string' && (MANAGED_TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Returns true for providers whose transcripts are synced from disk or a native
 * store by `sessions-watcher`. Managed-transcript providers persist turns
 * directly and must explicitly touch and broadcast sidebar activity.
 */
export function hasExternalTranscriptWatcher(provider: string | null | undefined): boolean {
  return !isManagedTranscriptProvider(provider);
}

// ---------------------------
//----------------- AUTOMATION INPUT VALIDATION ------------
/** Validation helpers shared by Session Control and Schedules; failures retain HTTP status and code. */
export function invalid(message: string, code = 'INVALID_ARGUMENT', statusCode = 400): never {
  throw new AppError(message, { code, statusCode });
}

/** Reads a nonempty named string; omitted optional values stay absent. Used by Session Control and Schedules. */
export function stringField(value: unknown, name: string, required = false): string | undefined {
  if (value === undefined && !required) {
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim()) {
    invalid(`${name} must be a nonempty string.`);
  }
  return value;
}

/** Checks enum values without silently falling back for invalid input. Used by Session Control and Schedules. */
export function enumField<T extends string>(value: unknown, name: string, values: readonly T[], fallback?: T): T {
  if (value === undefined && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || !values.includes(value as T)) {
    invalid(`${name} must be one of: ${values.join(', ')}.`);
  }
  return value as T;
}

/** Rejects accidental or misspelled options at the HTTP boundary too. Used by Session Control and Schedules. */
export function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid('Expected an object.');
  }
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      invalid(`Unknown argument: ${key}`);
    }
  }
  return input;
}

/** Stable digest used to bind idempotency receipts and cursors to normalized input. Used by Session Control and Schedules. */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Opaque cursor bound to the exact listing filters. Used by Session Control and Schedules. */
export function readCursor(value: unknown, scope: string): unknown[] | null {
  if (value === undefined) {
    return null;
  }
  try {
    if (typeof value !== 'string' || value.length > 4096) {
      throw new Error();
    }
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (decoded.scope !== scope || !Array.isArray(decoded.position)) {
      throw new Error();
    }
    return decoded.position;
  } catch {
    return invalid('Invalid starting-token for these filters.');
  }
}

/** Encodes a continuation for the CLI's next request. Used by Session Control and Schedules. */
export function cursor(scope: string, position: unknown[]): string {
  return Buffer.from(JSON.stringify({ scope, position })).toString('base64url');
}

/** Bounded page size, also accepting URL query strings. Used by Session Control and Schedules. */
export function pageSize(value: unknown): number {
  if (value === undefined) {
    return 100;
  }
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 500) {
    invalid('maxItems must be an integer from 1 to 500.');
  }
  return n;
}

// ---------------------------
//----------------- AUTOMATION HTTP MIDDLEWARES ------------
/**
 * Parses JSON bodies for CLI-mounted automation routers that sit outside the browser body parser.
 * Used by `schedules` and `session-control` routers.
 */
export function createAutomationJsonParser(limit = '6mb') {
  const parseJson = express.json({ limit });
  return (req: Request, res: Response, next: NextFunction) => {
    parseJson(req, res, (error) => {
      if (!error) return next();
      const status = (error as { status?: number }).status ?? 400;
      next(new AppError(status === 413 ? 'Request body is too large.' : 'Invalid JSON request body.', {
        code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_ARGUMENT',
        statusCode: status,
      }));
    });
  };
}

/**
 * Formats structured `{ error: { code, message } }` responses for automation routers.
 * Used by `schedules` and `session-control` routers.
 */
export function createAutomationErrorHandler(logPrefix: string) {
  return (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof AppError;
    if (!known) console.error(logPrefix, error);
    res.status(known ? error.statusCode : 500).json({
      error: {
        code: known ? error.code : 'INTERNAL_ERROR',
        message: known ? error.message : 'Internal server error.',
      },
    });
  };
}

// ---------------------------
//----------------- PERSONAL AGENT PROVIDERS ------------
/** Supported Personal Agent executor providers re-exported through the server shared layer. */
export { assistantProviders } from '../../shared/personal-agent.js';

// ---------------------------
//----------------- AUTOMATION PERMISSION MODES ------------
/**
 * Canonical mapping from CLI/automation kebab-case permission modes to native
 * provider mode identifiers. Shared by Session Control routes/service and Schedules timing validation.
 */
export const AUTOMATION_PERMISSION_MODE_MAP: Readonly<Record<string, string>> = {
  default: 'default',
  auto: 'auto',
  plan: 'plan',
  'accept-edits': 'acceptEdits',
  'bypass-permissions': 'bypassPermissions',
};

/**
 * Valid CLI/automation permission mode names accepted by Session Control and Schedules APIs.
 */
export const AUTOMATION_PERMISSION_MODES = Object.keys(AUTOMATION_PERMISSION_MODE_MAP) as readonly string[];
