import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { SessionNotification } from '@agentclientprotocol/sdk';

import { AcpClient } from '@/modules/providers/acp/acp-client.js';
import type { ProviderModelCatalogPolicy } from '@/shared/interfaces.js';
import { AppError } from '@/shared/utils.js';

const run = promisify(execFile);

/** Sentinel model id that leaves Antigravity CLI on its configured default model. */
export const ANTIGRAVITY_DEFAULT_MODEL_ID = 'acp-default';

/** Model catalog policy shared by `antigravity.provider.ts` and `provider-capabilities.service.ts`. */
export const ANTIGRAVITY_MODEL_CATALOG_POLICY: ProviderModelCatalogPolicy = {
  usesNativeOptions: true,
  nativeAliasOnly: true,
  allowsCliDefault: true,
};

/** ACP config option id used by Antigravity for reasoning effort selection. */
export const ANTIGRAVITY_EFFORT_CONFIG_ID = 'thought_level';

/**
 * Enables native approval bypass only for an explicit bypass mode. Used by
 * Antigravity's ACP runtime and terminal handoff launchers.
 */
export function antigravityApprovalArgs(mode?: string | null): string[] {
  return mode === 'bypassPermissions' ? ['--sandbox', '--dangerously-skip-permissions'] : [];
}

/**
 * Maps CloudCLI permission modes onto Antigravity ACP `session/set_mode` ids.
 * Approval bypass is passed as a CLI flag, so ACP resets to `default`.
 */
export function mapAntigravityPermissionMode(mode: string): string {
  const normalized = mode === 'bypassPermissions' ? 'default' : mode;
  if (!['default', 'acceptEdits', 'auto', 'plan'].includes(normalized)) {
    throw new Error(`Unsupported Antigravity permission mode: ${mode}`);
  }
  return normalized === 'acceptEdits' ? 'accept-edits' : normalized;
}

/** Finds the `agy` CLI executable along absolute PATH entries. Used by Antigravity provider adapters. */
export function findAgy() {
  const filename = process.platform === 'win32' ? 'agy.exe' : 'agy';
  // Relative PATH entries would resolve against a different (user-selected) project at spawn time.
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const executable = path.join(directory, filename);
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {
      continue;
    }
  }
  return null;
}

/** Resolves the `agy acp` executable and approval flags. Used by Antigravity runtime and terminal adapters. */
export function launch(permissionMode?: string, bound = false) {
  const executable = findAgy();
  if (!executable) throw new Error('Antigravity CLI (agy) was not found on the CloudCLI server PATH.');
  // The ACP open request carries an Authorization header. Keep it out of the CLI's diagnostic log.
  const sessionArgs = bound ? ['--process-per-session', '--log-file', os.devNull] : [];
  return { executable, args: ['acp', ...sessionArgs, ...antigravityApprovalArgs(permissionMode)] };
}

/** Permanently deletes one Antigravity native conversation by UUID. Used by Antigravity adapters and cleanup helpers. */
export async function deleteNativeSession(id: string): Promise<boolean> {
  // agy clean also accepts filters and can select related conversations.
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError('Expected a complete Antigravity conversation ID.', { statusCode: 400, code: 'INVALID_SESSION_ID' });
  }
  const { executable } = launch();
  try {
    const preview = await run(executable, ['conversations', 'clean', '--dry-run', id], { timeout: 15_000 });
    if (!/^Matched 1 conversation\(s\) to delete /m.test(preview.stdout)
      || !preview.stdout.split('\n').some(line => line.trimStart().split(/\s+/, 1)[0] === id)) {
      throw new AppError('Antigravity could not isolate this conversation for deletion.', { statusCode: 409, code: 'AGY_DELETE_CONFLICT' });
    }
    const result = await run(executable, ['conversations', 'clean', '--yes', id], { timeout: 15_000 });
    if (!/^Deleted 1 conversation\(s\)/m.test(result.stdout)) throw new Error('Antigravity did not confirm deletion.');
    return true;
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code === 1 && failure.stderr?.trim() === `Error: conversation "${id}" not found`) return false;
    throw error;
  }
}

type EphemeralAcpOptions = {
  executable?: string;
  cwd?: string;
  tempDirPrefix?: string;
  logFileName?: string;
  onUpdate?: (notification: SessionNotification) => void;
  onCleanupError?: (kind: 'session' | 'tempDir', error: unknown) => void;
};

/**
 * Runs a one-shot sandboxed Antigravity ACP client and guarantees transport
 * closure, ephemeral native session deletion, and temporary directory cleanup.
 * Used by Antigravity draft, side-question, command-catalog, tier, and terminal-replay helpers.
 */
export async function withSandboxedAcpClient<T>(
  options: EphemeralAcpOptions,
  task: (context: {
    client: AcpClient;
    cwd: string;
    logFile?: string;
    trackEphemeralSession: (nativeSessionId: string) => void;
  }) => Promise<T>,
): Promise<T> {
  const executable = options.executable ?? launch().executable;
  let tempDir: string | undefined;
  let cwd = options.cwd;
  if (!cwd) {
    tempDir = await mkdtemp(path.join(os.tmpdir(), options.tempDirPrefix ?? 'cloudcli-agy-'));
    cwd = tempDir;
  }
  const logFile = options.logFileName ? path.join(cwd, options.logFileName) : undefined;
  const args = logFile ? ['--log-file', logFile, 'acp', '--sandbox'] : ['acp', '--sandbox'];
  const client = new AcpClient(executable, args, cwd, {
    update: (notification) => options.onUpdate?.(notification),
    permission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  let ephemeralSessionId: string | undefined;

  try {
    return await task({
      client,
      cwd,
      logFile,
      trackEphemeralSession: (nativeSessionId: string) => {
        ephemeralSessionId = nativeSessionId;
      },
    });
  } finally {
    await client.close();
    try {
      if (ephemeralSessionId) {
        if (options.onCleanupError) {
          await deleteNativeSession(ephemeralSessionId).catch((error) => options.onCleanupError?.('session', error));
        } else {
          await deleteNativeSession(ephemeralSessionId);
        }
      }
    } finally {
      if (tempDir) {
        if (options.onCleanupError) {
          await rm(tempDir, { recursive: true, force: true }).catch((error) => options.onCleanupError?.('tempDir', error));
        } else {
          await rm(tempDir, { recursive: true, force: true });
        }
      }
    }
  }
}
