import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionMessagesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  broadcastSessionUpserted,
  broadcastSessionUpsertedBatch,
} from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { sessionsService } from '@/modules/providers/index.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import { createNormalizedMessage } from '@/shared/index.js';

class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  userId?: number;
  frames: Array<Record<string, unknown>> = [];

  constructor(userId?: number) {
    this.userId = userId;
  }

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'session-upsert-broadcast-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an upsert always carries the provider session id', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-1', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-1', 'native-1');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-1');

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].kind, 'session_upserted');
    assert.equal(connection.frames[0].sessionId, 'app-1');
    assert.equal(connection.frames[0].providerSessionId, 'native-1');
  });
});

test('the watcher path resolves a provider-native id to the same canonical event', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-2', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-2', 'native-2');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    // The sessions watcher only ever knows the id written in the transcript.
    await broadcastSessionUpsertedBatch(['native-2']);

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].sessionId, 'app-2');
    assert.equal(connection.frames[0].providerSessionId, 'native-2');
  });
});

test('a session with no provider id yet reports null rather than omitting the field', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-3', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-3');

    assert.equal(connection.frames.length, 1);
    assert.ok('providerSessionId' in connection.frames[0]);
    assert.equal(connection.frames[0].providerSessionId, null);
  });
});

test('metadata mutations explicitly avoid announcing transcript activity', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('metadata', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    await broadcastSessionUpserted('metadata', true);
    assert.equal(connection.frames[0].metadataOnly, true);
  });
});

test('a fork broadcast carries its app-facing parent and off-page ancestors for immediate nesting', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('parent', 'claude', '/workspace/demo', 'Original');
    sessionsDb.assignProviderSessionId('parent', 'native-parent');
    sessionsDb.createForkedSession({
      sessionId: 'child', provider: 'claude', projectPath: '/workspace/demo',
      customName: 'Fork', providerSessionId: 'native-child', jsonlPath: '/transcripts/child.jsonl',
      forkedFromSessionId: 'parent', model: null, effort: null,
    });
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('child');
    await broadcastSessionUpsertedBatch(['native-child']);
    const summary = connection.frames[0].session as { forkedFromSessionId: string; forkAncestors: { id: string }[] };
    assert.equal(summary.forkedFromSessionId, 'parent');
    assert.deepEqual(summary.forkAncestors.map((ancestor) => ancestor.id), ['parent']);
    assert.deepEqual(connection.frames[1].session, summary);
  });
});

test('an unresolvable id broadcasts nothing', async () => {
  await withIsolatedDatabase(async () => {
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('does-not-exist');
    await broadcastSessionUpsertedBatch(['also-missing']);

    assert.deepEqual(connection.frames, []);
  });
});

test('a batch delivers every resolvable session and skips the rest', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-4', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-5', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpsertedBatch(['app-4', 'missing', 'app-5']);

    assert.deepEqual(
      connection.frames.map((frame) => frame.sessionId),
      ['app-4', 'app-5'],
    );
  });
});

test('a closed socket is skipped', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-6', 'claude', '/workspace/demo');

    const open = new FakeConnection();
    const closing = new FakeConnection();
    closing.readyState = 3;
    connectedClients.add(open as never);
    connectedClients.add(closing as never);

    await broadcastSessionUpserted('app-6');

    assert.equal(open.frames.length, 1);
    assert.deepEqual(closing.frames, []);
  });
});

test('upserts report authoritative counts even when an existing unseen row gets activity', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('count-old', 'claude', '/counts');
    sessionsDb.createAppSession('count-new', 'claude', '/counts');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    await broadcastSessionUpserted('count-old');
    await broadcastSessionUpserted('count-old');
    assert.equal(connection.frames[0].projectTotal, 2);
    assert.equal(connection.frames[1].projectTotal, 2);
    assert.equal(connection.frames[1].total, sessionsDb.getRecentSessionsPage(0, 0).total);
  });
});


test('archive and permanent delete announce removals with the remaining project count', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('remove-a', 'claude', '/removals');
    sessionsDb.createAppSession('remove-b', 'claude', '/removals');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    await sessionsService.deleteOrArchiveSessionById('remove-a');
    await sessionsService.deleteOrArchiveSessionById('remove-b', { force: true });
    assert.deepEqual(connection.frames.map(frame => [frame.kind, frame.sessionId, frame.projectTotal]), [
      ['session_removed', 'remove-a', 1], ['session_removed', 'remove-b', 0],
    ]);
  });
});

test('resuming an Antigravity turn updates activity and announces session_upserted only to its owner', async () => {
  await withIsolatedDatabase(async () => {
    chatRunRegistry.clearAll();
    const alice = Number(userDb.createUser('alice', 'hash').id);
    const bob = Number(userDb.createUser('bob', 'hash').id);
    sessionsDb.createAppSession('agy-active', 'antigravity', '/workspace/demo', 'Active agy');
    sessionsDb.assignOwner('agy-active', alice);
    sessionsDb.assignProviderSessionId('agy-active', 'native-agy-1');
    getConnection().prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
      .run('2026-07-18T09:00:00.000Z', 'agy-active');

    const aliceSocket = new FakeConnection(alice);
    const bobSocket = new FakeConnection(bob);
    connectedClients.add(aliceSocket as never);
    connectedClients.add(bobSocket as never);

    let sawMidTurnBroadcast = false;
    const waitForUpserts = async (count: number) => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const upserts = aliceSocket.frames.filter(frame => frame.kind === 'session_upserted' && frame.sessionId === 'agy-active');
        if (upserts.length >= count) return upserts;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return aliceSocket.frames.filter(frame => frame.kind === 'session_upserted' && frame.sessionId === 'agy-active');
    };
    const result = await runDetachedChatTurn(
      { sessionId: 'agy-active', userId: alice, content: 'continue work' },
      {
        runtime: {
          hasRuntime: () => true,
          async run(provider, _command, options, writer) {
            const upserts = await waitForUpserts(1);
            sawMidTurnBroadcast = upserts.some(
              frame => String((frame.session as { lastActivity?: string })?.lastActivity ?? '') > '2026-07-18T09:00:00.000Z',
            );
            sessionMessagesDb.save(createNormalizedMessage({
              id: 'agy-reply-1',
              sessionId: String(options.sessionId),
              provider: 'antigravity',
              kind: 'text',
              role: 'assistant',
              content: 'done',
            }));
            writer.send({ kind: 'complete', provider, sessionId: options.sessionId, exitCode: 0 });
          },
          abort: async () => false,
          stopBackgroundTask: async () => false,
          steer: async () => false,
          hasBackgroundWork: () => false,
          resolveToolApproval: () => {},
          getPendingApprovalsForSession: () => [],
          askSideQuestion: async () => ({ status: 'error', error: 'unused', answer: '' }),
        },
      },
    );
    const upserts = await waitForUpserts(2);

    assert.equal(result.started, true);
    assert.equal(result.error, null);
    assert.equal(sawMidTurnBroadcast, true);
    assert.ok(upserts.length >= 2);
    assert.ok(String(sessionsDb.getSessionById('agy-active')?.updated_at) > '2026-07-18T09:00:00.000Z');
    assert.deepEqual(bobSocket.frames, []);
    chatRunRegistry.clearAll();
  });
});
