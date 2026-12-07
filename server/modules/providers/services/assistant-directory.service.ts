import { setTimeout as delay } from 'node:timers/promises';

import { codexAppServer } from '../list/codex/codex-app-server.client.js';
import { acquireSharedOpenCodeServer } from '../list/opencode/opencode-server.provider.js';

/** The assistant migrator retains a native binding only after the executor confirms its new location. */
export async function relocateAssistantThread(provider: string, thread: string, directory: string) {
  if (!thread) return true;
  if (provider === 'codex') {
    const connection = await codexAppServer.connect();
    try {
      const result = await connection.call('thread/resume', {
        threadId: thread,
        cwd: directory,
        excludeTurns: true,
      });
      return result.thread?.id === thread && (result.cwd ?? result.thread.cwd) === directory;
    } finally {
      await connection.dispose();
    }
  }
  if (provider !== 'opencode') return false;
  const signal = AbortSignal.timeout(15000);
  const { server, client } = await acquireSharedOpenCodeServer(signal);
  try {
    await client.session.move({ sessionID: thread, directory }, { signal });
    // move acknowledges the inbox item before the native project location is committed.
    while (!signal.aborted) {
      const session = await client.session.get({ sessionID: thread }, { signal });
      if (session.location.directory === directory) return true;
      await delay(150, undefined, { signal });
    }
    return false;
  } finally {
    server.close();
  }
}
