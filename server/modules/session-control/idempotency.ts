import { getConnection, sessionControlDb } from '@/modules/database/index.js';
import { fingerprint, invalid } from '@/shared/utils.js';

export type ReceiptOptions<T> = {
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
  if (token === undefined) {
    return execute();
  }
  if (typeof token !== 'string' || !/^[\w.:-]{1,128}$/.test(token)) {
    invalid('clientToken must contain 1–128 letters, digits, underscores, dots, colons or hyphens.');
  }
  const apply = () => {
    const hash = fingerprint(input);
    const saved = sessionControlDb.receipt(userId, operation, token);
    if (saved) {
      if (saved.fingerprint !== hash) {
        invalid('clientToken was already used with different input.', 'IDEMPOTENCY_CONFLICT', 409);
      }
      const response = JSON.parse(saved.response) as T;
      validateReplay?.(response);
      return response;
    }
    const result = execute();
    sessionControlDb.saveReceipt(userId, operation, token, hash, result);
    return result;
  };
  return transactional ? getConnection().transaction(apply)() : apply();
}
