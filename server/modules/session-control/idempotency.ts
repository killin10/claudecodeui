import { getConnection, sessionControlDb } from '@/modules/database/index.js';
import { fingerprint, invalid } from '@/shared/utils.js';

type ReceiptOptions<T> = {
  userId: number;
  operation: string;
  token: unknown;
  input: unknown;
  execute: () => T;
  /** Optional check run when replaying a stored receipt; throw if the original resource was deleted. */
  validateReplay?: (stored: T) => void;
  /** Wrap receipt check + execution + persistence in a SQLite transaction (default: true). */
  transactional?: boolean;
};

type PeekReceiptOptions<T> = Omit<ReceiptOptions<T>, 'execute' | 'transactional'>;

function validateToken(token: unknown): string | undefined {
  if (token === undefined) {
    return undefined;
  }
  if (typeof token !== 'string' || !/^[\w.:-]{1,128}$/.test(token)) {
    invalid('clientToken must contain 1–128 letters, digits, underscores, dots, colons or hyphens.');
  }
  return token;
}

/**
 * Checks whether an idempotency receipt already exists for `(userId, operation, token)`
 * before running async pre-checks (filesystem, catalog, visibility). Returns the validated
 * stored response when present, or `undefined` when this request has not been executed yet.
 * Used by `session-control` and `schedules` services.
 */
export function peekReceipt<T>({
  userId,
  operation,
  token,
  input,
  validateReplay,
}: PeekReceiptOptions<T>): T | undefined {
  const validToken = validateToken(token);
  if (!validToken) {
    return undefined;
  }
  const saved = sessionControlDb.receipt(userId, operation, validToken);
  if (!saved) {
    return undefined;
  }
  if (saved.fingerprint !== fingerprint(input)) {
    invalid('clientToken was already used with different input.', 'IDEMPOTENCY_CONFLICT', 409);
  }
  const response = JSON.parse(saved.response) as T;
  validateReplay?.(response);
  return response;
}

/**
 * Enforces idempotent mutation semantics keyed by `(userId, operation, clientToken)`.
 * Shared by session-control and schedules so receipt validation and conflict errors never drift.
 */
export function runWithReceipt<T>({
  userId,
  operation,
  token,
  input,
  execute,
  validateReplay,
  transactional = true,
}: ReceiptOptions<T>): T {
  const validToken = validateToken(token);
  if (!validToken) {
    return execute();
  }
  const apply = () => {
    const hash = fingerprint(input);
    const saved = sessionControlDb.receipt(userId, operation, validToken);
    if (saved) {
      if (saved.fingerprint !== hash) {
        invalid('clientToken was already used with different input.', 'IDEMPOTENCY_CONFLICT', 409);
      }
      const response = JSON.parse(saved.response) as T;
      validateReplay?.(response);
      return response;
    }
    const result = execute();
    sessionControlDb.saveReceipt(userId, operation, validToken, hash, result);
    return result;
  };
  return transactional ? getConnection().transaction(apply)() : apply();
}
