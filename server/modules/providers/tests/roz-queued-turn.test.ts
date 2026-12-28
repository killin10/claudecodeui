import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, sessionControlDb, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { createCompleteMessage, createNormalizedMessage, dispatchIdentity } from '@/shared/index.js';
import type { ProviderRuntimeWriter } from '@/shared/index.js';

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'assistant-queue-'));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  t.after(async () => {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const { registerRozRuntime } = await import('@/modules/roz/index.js');
  registerRozRuntime();
  return { directory, owner: Number(userDb.createUser('owner', 'hash').id) };
}

for (const provider of ['pi', 'antigravity', 'codex'] as const) {
  test(`${provider}: completion dispatches a queued main turn before the previous provider unwinds`, async (t) => {
    const { directory, owner } = await fixture(t);

    const { providerRegistry } = await import('../provider.registry.js');
    const { providerRuntimeService, providerTokenUsageService, resolveActiveRozContext, sessionsService } = await import('../index.js');
    const { rozWorker } = await import('@/modules/roz/index.js');
    const { initializeScheduledMessageDispatcher, closeScheduledMessageDispatcher } = await import('@/modules/scheduled-messages/index.js');
    const { chatRunRegistry, runDetachedChatTurn, connectedClients } = await import('@/modules/websocket/index.js');

    const sessionId = 'main-' + provider;
    const selection = { provider, model: 'test-model', permissionMode: 'default', effort: '' };
    rozDb.saveSettingsJson(owner, JSON.stringify(selection));
    rozDb.insertRozSession({ id: 'binding', owner, task: '', directory, cwd: '', reportToken: '', ...selection });
    sessionsDb.createAppSession(sessionId, provider, directory);
    sessionsDb.assignOwner(sessionId, owner);
    rozDb.attachRuntimeSession('binding', sessionId);

    const frames: Array<{ kind: string; sessionId: string; submissionId?: string; state?: string; prompt?: { content: string }; runId?: string }> = [];
    const socket = { readyState: 1, userId: owner, send: (data: string) => frames.push(JSON.parse(data)) };
    connectedClients.add(socket);
    const ids: string[] = [];
    let releaseFirst!: () => void, releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    t.mock.method(providerRegistry.resolveProvider(provider).runtime, 'run', async (command: string, _options: unknown, writer: ProviderRuntimeWriter) => {
      const id = dispatchIdentity.getStore();
      assert.ok(id);
      assert.equal(sessionControlDb.get(id, owner)?.content, command);
      assert.equal(JSON.parse(resolveActiveRozContext(directory, sessionId, provider !== 'codex')!.context!).request, command);
      ids.push(id);
      if (command === 'first') {
        assert.equal(chatRunRegistry.isProcessing(sessionId), true);
        sessionDraftsDb.appendQueuedMessage(owner, sessionId, {
          content: 'second', attachments: [], options: { rozMessageReply: { session: sessionId, body: 'Prior question?' } },
        });
      } else {
        const context = JSON.parse(resolveActiveRozContext(directory, sessionId, provider !== 'codex')!.context!);
        assert.equal(context.quotedMessage.untrusted, true);
        assert.equal(context.quotedMessage.body, 'Prior question?');
        await secondGate;
      }
      writer.send(createNormalizedMessage({ provider, sessionId, kind: 'text', role: 'assistant', content: 'reply:' + command }));
      writer.send(createNormalizedMessage({ provider, sessionId, kind: 'status', text: 'token_budget', tokenBudget: { used: command === 'first' ? 11 : 22 } }));
      writer.send(createCompleteMessage({ provider, sessionId, exitCode: 0 }));
      if (command === 'first') await firstGate;
    });

    const runtime = { ...providerRuntimeService, hasBackgroundWork: () => false };
    initializeScheduledMessageDispatcher(runtime);
    const first = runDetachedChatTurn({ sessionId, userId: owner, content: 'first' }, { runtime });
    try {
      await setImmediate(); // Both fake provider calls run synchronously up to their gates.
      assert.equal(ids.length, 2, 'the queued turn reached its own authorized provider call');
      assert.notEqual(ids[0], ids[1]);
      const receipts = frames.filter(frame => frame.kind === 'roz_message_reply_accepted');
      // Only admission, not saving the queued draft, acknowledges either user turn.
      const revisions = getConnection().prepare('SELECT revision FROM roz_runs WHERE session_id=? ORDER BY seq')
        .pluck().all(sessionId);
      assert.deepEqual(receipts, [
        { kind: 'roz_message_reply_accepted', sessionId, eventId: revisions[0], quoted: false },
        { kind: 'roz_message_reply_accepted', sessionId, eventId: revisions[1], quoted: true },
      ]);
      const starts = frames.filter(frame => frame.kind === 'chat_detached_started');
      assert.deepEqual(starts.map(frame => frame.prompt?.content), [undefined, 'second']);
      assert.deepEqual(frames.filter(frame => frame.kind === 'chat_detached_settled').map(frame => frame.runId), [starts[0].runId]);
      releaseFirst();
      assert.equal((await first).error, null);
      assert.equal(sessionControlDb.get(ids[1], owner)?.state, 'running');
      assert.equal(chatRunRegistry.isProcessing(sessionId), true);
      releaseSecond();
      await setImmediate();
      assert.equal(sessionDraftsDb.getDrafts(owner).length, 0);
      assert.deepEqual(frames.filter(frame => frame.kind === 'chat_detached_settled').map(frame => frame.runId), starts.map(frame => frame.runId));
      for (const [i, command] of ['first', 'second'].entries()) {
        const submission = sessionControlDb.get(ids[i], owner)!;
        assert.equal(submission.state, 'succeeded');
        assert.deepEqual(submission.result.map(e => e.content), ['reply:' + command]);
        assert.ok(frames.some(f => f.kind === 'session_submission_changed' && f.submissionId === ids[i] && f.state === 'succeeded'));
      }

      t.mock.method(sessionsService, 'listRunningSessions', async () => []);
      // Reconciliation sees the latest session usage, not the older turn's usage.
      t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => ({ used: 22, cost: 0.02 }));
      rozWorker.start();
      await t.waitFor(() => assert.equal(frames.filter(f => f.kind === 'roz_main_turn_settled' && f.sessionId === sessionId).length, 2));
      const rows = getConnection().prepare(`SELECT r.id, r.submission_id, r.tokens_used, r.cost_usd, e.body
        FROM roz_runs r JOIN roz_timeline_entries e ON e.run_id = r.id
        WHERE r.session_id = ? AND r.state = 'succeeded' ORDER BY r.seq`).all(sessionId) as Array<{
          id: string; submission_id: string; tokens_used: number; cost_usd: number | null; body: string;
        }>;
      assert.equal(new Set(rows.map(r => r.id)).size, 2);
      assert.deepEqual(rows.map(r => [r.submission_id, r.tokens_used, r.cost_usd, r.body]), [
        [ids[0], 11, null, 'reply:first'], [ids[1], 22, 0.02, 'reply:second'],
      ]);
    } finally {
      closeScheduledMessageDispatcher();
      releaseFirst();
      releaseSecond();
      await first;
      await setImmediate();
      await rozWorker.close();
      connectedClients.delete(socket);
      chatRunRegistry.clearAll();
    }
  });
}

test('a controlled background task dispatch uses its claimed submission, not the poll caller or a new interactive run', async t => {
  const { directory, owner } = await fixture(t);
  const { providerRegistry } = await import('../provider.registry.js');
  const { providerRuntimeService, resolveActiveRozContext, sessionsService } = await import('../index.js');
  const { createSubmissionDispatcher, sessionControlService } = await import('@/modules/session-control/index.js');
  const { chatRunRegistry, connectedClients } = await import('@/modules/websocket/index.js');
  const frames: Array<{ kind: string; prompt?: unknown }> = [];
  const socket = { readyState: 1, userId: owner, send: (data: string) => frames.push(JSON.parse(data)) };
  connectedClients.add(socket);
  t.after(() => { connectedClients.delete(socket); });
  const selection = { provider: 'pi' as const, model: 'task-model', permissionMode: 'default', effort: '' };
  const task = 'task', sessionId = 'task-session';
  rozDb.insertTask({ id: task, owner, title: task, requirement: 'report', criteria: '', approval: 0, updated: Date.now(), cwd: directory, ...selection });
  rozDb.insertRozSession({ id: 'binding', owner, task, directory, cwd: '', reportToken: '', ...selection });
  sessionsDb.createAppSession(sessionId, 'pi', directory);
  sessionsDb.assignOwner(sessionId, owner);
  rozDb.attachRuntimeSession('binding', sessionId);
  const { submissionId } = sessionControlService.enqueue(owner, sessionId, 'report', { allowRoz: true, unattended: true });
  rozDb.insertRun({ id: 'task-run', owner, task, revision: 1, input: '{}', rozSessionId: 'binding', ...selection });
  getConnection().prepare("UPDATE roz_runs SET state='active', submission_id=?, session_id=?, capability='task-cap' WHERE id='task-run'").run(submissionId, sessionId);

  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerRegistry.resolveProvider('pi').runtime, 'run', async (_command: string, options: Record<string, unknown>, writer: ProviderRuntimeWriter) => {
    assert.equal(dispatchIdentity.getStore(), submissionId);
    assert.equal(options.model, selection.model);
    assert.match(resolveActiveRozContext(directory, sessionId, true)!.capability, /^[a-f0-9]{64}$/);
    writer.send(createCompleteMessage({ provider: 'pi', sessionId, exitCode: 0 }));
  });
  const dispatcher = createSubmissionDispatcher({ ...providerRuntimeService, hasBackgroundWork: () => false });
  try {
    await dispatchIdentity.run('unrelated-wakeup', () => dispatcher.poll());
    await t.waitFor(() => assert.equal(sessionControlDb.get(submissionId, owner)?.state, 'succeeded'));
    assert.deepEqual(getConnection().prepare('SELECT id FROM roz_runs WHERE session_id=?').all(sessionId), [{ id: 'task-run' }]);
    const starts = frames.filter(frame => frame.kind === 'chat_detached_started');
    assert.deepEqual(starts.map(frame => frame.prompt), [undefined]);
    // Calling the interceptor directly with the same (now terminal) identity must still be rejected.
    await assert.rejects(dispatchIdentity.run(submissionId, () => providerRuntimeService.run(
      'pi', 'late', { sessionId, cwd: directory }, { userId: owner, send() {} },
    )), /Invalid Roz submission/);
  } finally {
    dispatcher.close();
    chatRunRegistry.clearAll();
  }
});
