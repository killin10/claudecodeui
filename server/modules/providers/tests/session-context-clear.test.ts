import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionExtensionsDb, sessionMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { getAcpSessionCostUsd } from '@/modules/providers/acp/acp-runtime.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const PROJECT_PATH = '/tmp/context-clear-project';

/** Runs one test against a fresh database and a scratch transcript folder. */
async function withIsolatedSessions(runTest: (transcriptDirectory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'context-clear-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Writes a Claude transcript of alternating user/assistant text rows and returns its path. */
async function writeClaudeTranscript(
  directory: string,
  providerSessionId: string,
  texts: string[],
): Promise<string> {
  const rows = texts.map((text, ordinal) => {
    const role = ordinal % 2 === 0 ? 'user' : 'assistant';
    return {
      type: role,
      uuid: `${providerSessionId}-row-${ordinal}`,
      parentUuid: ordinal === 0 ? null : `${providerSessionId}-row-${ordinal - 1}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
      sessionId: providerSessionId,
      cwd: PROJECT_PATH,
      message: { role, content: [{ type: 'text', text }] },
    };
  });
  const transcriptPath = path.join(directory, `${providerSessionId}.jsonl`);
  await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return transcriptPath;
}

/** Indexes a transcript the way the Claude synchronizer does for a session found on disk. */
function indexTranscript(providerSessionId: string, transcriptPath: string): void {
  sessionsDb.createSession(
    providerSessionId,
    'claude',
    PROJECT_PATH,
    'Context clear conversation',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:10.000Z',
    transcriptPath,
  );
}

const isAppError = (code: string, statusCode: number) => (error: unknown): boolean => {
  const typedError = error as { code?: string; statusCode?: number };
  return typedError.code === code && typedError.statusCode === statusCode;
};

test('clearing context keeps the history and starts the next run on a new provider session', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'first-context';
    const firstTranscript = await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']);
    indexTranscript(sessionId, firstTranscript);

    const before = await sessionsService.fetchHistory(sessionId);
    assert.ok(before.messages[0].transcriptAnchorId, 'the live context can be edited and forked from');

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    // The next run resumes nothing, and nothing has been used on the new context.
    assert.equal(sessionsService.resolveProviderSessionId(sessionId), null);
    const usage = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    assert.equal(usage.used, 0);

    const cleared = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(cleared.messages.map((message) => message.content), ['one', 'reply one', 'Context cleared']);
    assert.equal(cleared.messages[2].contextCleared, true);
    assert.equal(cleared.total, 3);
    assert.equal(cleared.tokenUsage, null);
    assert.ok(
      cleared.messages.every((message) => message.transcriptAnchorId === undefined),
      'rows above the marker cannot be edited or forked from',
    );
    assert.ok(cleared.messages.every((message) => message.sessionId === sessionId));

    // The next run announces its own provider session and the indexer finds its file.
    const secondTranscript = await writeClaudeTranscript(directory, 'second-context', ['two', 'reply two']);
    sessionsDb.assignProviderSessionId(sessionId, 'second-context');
    indexTranscript('second-context', secondTranscript);

    const session = sessionsDb.getSessionById(sessionId);
    assert.equal(session?.provider_session_id, 'second-context');
    assert.equal(session?.jsonl_path, secondTranscript);
    assert.equal(sessionsDb.getAllSessions().length, 1, 'the conversation is still one session');

    const stitched = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      stitched.messages.map((message) => message.content),
      ['one', 'reply one', 'Context cleared', 'two', 'reply two'],
    );
    assert.ok(stitched.messages[3].transcriptAnchorId, 'the new context can be edited and forked from');

    // Pages are cut from the whole conversation, across the marker.
    const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
    assert.deepEqual(page.messages.map((message) => message.content), ['reply one', 'Context cleared']);
    assert.equal(page.total, 5);
    assert.equal(page.hasMore, true);

    // A second clear adds a second part, in order.
    await sessionsService.clearSessionContext(sessionId);
    const twice = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      twice.messages.map((message) => message.content),
      ['one', 'reply one', 'Context cleared', 'two', 'reply two', 'Context cleared'],
    );
  });
});

test('the indexer leaves a cleared transcript with the session that left it', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    // Discovered from disk: the app id is the transcript's own id.
    const sessionId = 'disk-session';
    const transcriptPath = await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']);
    indexTranscript(sessionId, transcriptPath);
    await sessionsService.clearSessionContext(sessionId);

    assert.equal(await new ClaudeSessionSynchronizer().synchronizeFile(transcriptPath), null);

    const session = sessionsDb.getSessionById(sessionId);
    assert.equal(session?.provider_session_id, null, 'the session was not handed back its cleared context');
    assert.equal(sessionsDb.getAllSessions().length, 1);
  });
});

test('clearing a session that has not run changes nothing', { concurrency: false }, async () => {
  await withIsolatedSessions(async () => {
    sessionsDb.createAppSession('fresh-session', 'claude', PROJECT_PATH);

    assert.deepEqual(
      await sessionsService.clearSessionContext('fresh-session'),
      { sessionId: 'fresh-session', cleared: false },
    );
    assert.deepEqual(sessionsDb.getClearedContextSegments('fresh-session'), []);
  });
});

test('clearing context is refused while the session is working', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'busy-session';
    indexTranscript(sessionId, await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']));
    chatRunRegistry.startRun({
      appSessionId: sessionId, provider: 'claude', providerSessionId: sessionId, connection: null, userId: null,
    });

    await assert.rejects(sessionsService.clearSessionContext(sessionId), isAppError('SESSION_BUSY', 409));
    assert.equal(sessionsDb.getSessionById(sessionId)?.provider_session_id, sessionId);
  });
});

test('clearing context is refused for a provider that cannot do it, and for an unknown session', { concurrency: false }, async () => {
  await withIsolatedSessions(async () => {
    sessionsDb.createAppSession('cursor-session', 'cursor', PROJECT_PATH);
    sessionsDb.assignProviderSessionId('cursor-session', 'cursor-thread');

    await assert.rejects(
      sessionsService.clearSessionContext('cursor-session'),
      isAppError('CONTEXT_CLEAR_NOT_SUPPORTED', 409),
    );
    assert.equal(sessionsDb.getSessionById('cursor-session')?.provider_session_id, 'cursor-thread');

    await assert.rejects(sessionsService.clearSessionContext('missing'), isAppError('SESSION_NOT_FOUND', 404));
  });
});

test('a session cleared before its transcript was indexed gets its history once the indexer sees the file', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    // Created by the app and run once; the watcher has not reached its file yet.
    const sessionId = 'app-session';
    sessionsDb.createAppSession(sessionId, 'claude', PROJECT_PATH);
    sessionsDb.assignProviderSessionId(sessionId, 'unindexed-context');
    const transcriptPath = await writeClaudeTranscript(directory, 'unindexed-context', ['one', 'reply one']);

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    assert.equal(await new ClaudeSessionSynchronizer().synchronizeFile(transcriptPath), null);
    assert.equal(sessionsDb.getAllSessions().length, 1, 'the cleared transcript is not listed as its own session');

    const history = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(history.messages.map((message) => message.content), ['one', 'reply one', 'Context cleared']);
  });
});

for (const provider of ['codex', 'opencode'] as const) {
  test(`${provider} keeps historical replies and their own models across a context clear`, async (t) => {
    await withIsolatedSessions(async (directory) => {
      const sessionId = `${provider}-conversation`;
      sessionsDb.createAppSession(sessionId, provider, PROJECT_PATH);
      t.mock.method(os, 'homedir', () => directory);
      if (provider === 'opencode') {
        const nativeDirectory = path.join(directory, '.local/share/opencode');
        await mkdir(nativeDirectory, { recursive: true });
        const db = new Database(path.join(nativeDirectory, 'opencode.db'));
        try {
          db.exec('CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)');
          for (const [i, model] of ['first-model', 'second-model', undefined].entries()) {
            db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
              `msg-${i}`, i ? 'second-native' : 'first-native', 'assistant', i,
              JSON.stringify({ model: model && { id: model }, content: [{ type: 'text', text: `reply-${i}` }] }),
            );
          }
        } finally {
          db.close();
        }
      }

      async function bind(nativeId: string, first: boolean) {
        sessionsDb.assignProviderSessionId(sessionId, nativeId);
        if (provider === 'codex') {
          const file = path.join(directory, `${nativeId}.jsonl`);
          const rows = (first ? [0] : [1, 2]).flatMap((i) => [
            { type: 'event_msg', payload: { type: 'task_started', turn_id: String(i) } },
            { type: 'turn_context', payload: { turn_id: String(i), model: ['first-model', 'second-model'][i] } },
            { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `reply-${i}` }] } },
          ]);
          await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n'));
          const now = new Date().toISOString();
          sessionsDb.createSession(nativeId, provider, PROJECT_PATH, 'Context test', now, now, file);
        }
      }

      await bind('first-native', true);
      assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });
      assert.equal(sessionsService.resolveProviderSessionId(sessionId), null);
      assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: false });
      await bind('second-native', false);
      const { messages } = await sessionsService.fetchHistory(sessionId);
      assert.ok(messages.every(row => row.sessionId === sessionId));
      assert.deepEqual(messages.filter(row => row.kind === 'text').map(row => [row.content, row.model]), [
        ['reply-0', 'first-model'], ['Context cleared', undefined], ['reply-1', 'second-model'], ['reply-2', undefined],
      ]);
    });
  });
}

test('Antigravity rotates native IDs while paging one durable transcript across clears', async () => {
  await withIsolatedSessions(async () => {
    const id = 'agy-clear';
    sessionsDb.createAppSession(id, 'antigravity', PROJECT_PATH);
    for (const n of ['one', 'two']) {
      sessionsDb.assignProviderSessionId(id, n);
      sessionMessagesDb.save({ provider: 'antigravity', id: n, sessionId: id, kind: 'text',
        role: 'user', content: n, timestamp: new Date().toISOString() });
      sessionExtensionsDb.saveUsage(id, 271, 1000);
      assert.equal((await sessionsService.clearSessionContext(id)).cleared, true);
      assert.equal((await sessionsService.clearSessionContext(id)).cleared, false);
      assert.equal(sessionsService.resolveProviderSessionId(id), null);
      assert.equal(sessionExtensionsDb.readUsage(id), undefined);
    }
    const page = await sessionsService.fetchHistory(id, { limit: 2, offset: 1 });
    assert.equal(page.total, 4);
    assert.deepEqual(page.messages.map(m => m.content), ['Context cleared', 'two']);
    assert.equal(page.hasMore, true);
    assert.equal(page.tokenUsage, null);
  });
});

test('Antigravity fetchHistory migrates legacy ACP USD cost once, clears it on context clear/delete, and never resurrects across reload', async () => {
  await withIsolatedSessions(async (directory) => {
    const clearId = 'agy-cost-clear';
    const deleteId = 'agy-cost-delete';
    const legacyId = 'agy-cost-legacy';
    const orphanId = 'agy-cost-orphan';
    const legacyPath = path.join(directory, 'acp-session-costs.json');
    const legacyContent = JSON.stringify({
      [clearId]: 9.99,
      [legacyId]: 0.88,
      [orphanId]: 0.33,
    });
    await writeFile(legacyPath, legacyContent, 'utf8');

    sessionsDb.createAppSession(clearId, 'antigravity', PROJECT_PATH);
    sessionsDb.assignProviderSessionId(clearId, 'native-clear');
    sessionExtensionsDb.saveUsage(clearId, 512, 4096);
    assert.equal(sessionExtensionsDb.saveCostUsd(clearId, 0.42), true);

    sessionsDb.createAppSession(legacyId, 'antigravity', PROJECT_PATH);
    sessionsDb.assignProviderSessionId(legacyId, 'native-legacy');
    sessionExtensionsDb.saveUsage(legacyId, 200, 2000);

    // First load migrates legacy entries into SQLite without overwriting existing SQLite costs,
    // keeps non-DB orphan entries in memory for the current process, and removes the legacy file.
    const beforeClear = await sessionsService.fetchHistory(clearId);
    assert.deepEqual(beforeClear.tokenUsage, { used: 512, total: 4096, cost: 0.42 });
    assert.equal(sessionExtensionsDb.readCostUsd(clearId), 0.42);
    assert.equal(sessionExtensionsDb.readCostUsd(legacyId), 0.88);
    assert.equal(getAcpSessionCostUsd(orphanId), 0.33);
    assert.equal(existsSync(legacyPath), false, 'migrated legacy acp-session-costs.json should be removed');

    assert.equal((await sessionsService.clearSessionContext(clearId)).cleared, true);
    assert.equal(sessionExtensionsDb.readCostUsd(clearId), undefined);
    assert.equal(getAcpSessionCostUsd(clearId), undefined);
    const afterClear = await sessionsService.fetchHistory(clearId);
    assert.equal(afterClear.tokenUsage, null);

    sessionsDb.createAppSession(deleteId, 'antigravity', PROJECT_PATH);
    sessionsDb.assignProviderSessionId(deleteId, 'native-delete');
    sessionExtensionsDb.saveUsage(deleteId, 100, 1000);
    assert.equal(sessionExtensionsDb.saveCostUsd(deleteId, 1.25), true);
    assert.equal(getAcpSessionCostUsd(deleteId), 1.25);

    await sessionsService.deleteOrArchiveSessionById(deleteId, { force: true, deletedFromDisk: false });
    assert.equal(sessionExtensionsDb.readCostUsd(deleteId), undefined);
    assert.equal(getAcpSessionCostUsd(deleteId), undefined);

    // Migrated legacy entry serves via SQLite, clears cleanly on `/clear`, and never resurrects on cache reload.
    const legacyHistory = await sessionsService.fetchHistory(legacyId);
    assert.deepEqual(legacyHistory.tokenUsage, { used: 200, total: 2000, cost: 0.88 });
    assert.equal((await sessionsService.clearSessionContext(legacyId)).cleared, true);
    assert.equal(sessionExtensionsDb.readCostUsd(legacyId), undefined);
    assert.equal(getAcpSessionCostUsd(legacyId), undefined);

    // Force acp-runtime's per-scope cache to reload against the same DB directory (simulating restart).
    const originalDbPath = process.env.DATABASE_PATH;
    const probeDir = await mkdtemp(path.join(os.tmpdir(), 'acp-cost-reload-probe-'));
    try {
      process.env.DATABASE_PATH = path.join(probeDir, 'probe.db');
      assert.equal(getAcpSessionCostUsd('probe-session'), undefined);
    } finally {
      process.env.DATABASE_PATH = originalDbPath;
      await rm(probeDir, { recursive: true, force: true });
    }
    assert.equal(getAcpSessionCostUsd(legacyId), undefined, 'cleared migrated cost must not resurrect after cache reload');
    assert.equal(getAcpSessionCostUsd(orphanId), undefined, 'removed legacy file must not resurrect orphan entries');

    await sessionsService.deleteOrArchiveSessionById(legacyId, { force: true, deletedFromDisk: false });
    assert.equal(getAcpSessionCostUsd(legacyId), undefined);
  });
});
