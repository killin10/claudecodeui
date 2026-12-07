import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { antigravityApprovalArgs, AppError } from '@/shared/utils.js';

const run = promisify(execFile);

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

export function launch(permissionMode?: string) {
  const executable = findAgy();
  if (!executable) throw new Error('Antigravity CLI (agy) was not found on the CloudCLI server PATH.');
  return { executable, args: ['acp', ...antigravityApprovalArgs(permissionMode)] };
}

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
