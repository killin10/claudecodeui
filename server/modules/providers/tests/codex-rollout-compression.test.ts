import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import zlib from 'node:zlib';

import chokidar, { FSWatcher } from 'chokidar';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';

// Registry construction captures the home directory. Never scan real sessions.
const root = await mkdtemp(path.join(os.tmpdir(), 'codex-compression-'));
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DATABASE_PATH: process.env.DATABASE_PATH };
Object.assign(process.env, { HOME: root, USERPROFILE: root, DATABASE_PATH: ':memory:' });
const { sessionSynchronizerService: sync } = await import('../services/session-synchronizer.service.js');
const { sessionsService } = await import('../services/sessions.service.js');
const { searchConversations } = await import('../services/session-conversations-search.service.js');
const { providerTokenUsageService } = await import('../services/provider-token-usage.service.js');
const { isProviderNativeHistoryAvailable } = await import('../services/roz-directory.service.js');
const { initializeSessionsWatcher, closeSessionsWatcher } = await import('../services/sessions-watcher.service.js');
const { providerRegistry } = await import('../provider.registry.js');
const { readCodexPlanUsage } = await import('../list/codex/codex-plan-usage.provider.js');

const sessions = path.join(root, '.codex', 'sessions');
const day = path.join(sessions, '2026', '12', '01');
const plain = path.join(day, 'rollout-native.jsonl');
const compressed = plain + '.zst';
const codex = providerRegistry.resolveProvider('codex');
const nativeZstd = { skip: !zlib.zstdCompressSync };

beforeEach(async () => {
  closeConnection();
  await initializeDatabase();
  await rm(sessions, { recursive: true, force: true });
  await mkdir(day, { recursive: true });
});
after(async () => {
  closeConnection();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

const transcript = [
  { type: 'session_meta', payload: { id: 'native', cwd: root } },
  { type: 'event_msg', payload: { type: 'item_completed',
    item: { type: 'UserMessage', content: [{ type: 'input_text', text: 'cold needle' }] } } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: '压缩回答' }] } },
  { type: 'event_msg', payload: { type: 'token_count',
    info: { last_token_usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } },
    rate_limits: { plan_type: 'plus', primary: { used_percent: 20, window_minutes: 300 } } } },
  { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Cold title' } },
].map(row => JSON.stringify({ timestamp: '2026-12-01T12:00:00Z', ...row })).join('\n') + '\n';

test('compression and resume only repoint the app session, including watcher overlap', nativeZstd, async () => {
  await writeFile(plain, transcript);
  sessionsDb.createAppSession('app', 'codex', root, 'My  custom title');
  sessionsDb.assignProviderSessionId('app', 'native');
  await codex.sessionSynchronizer.synchronize();
  const db = getConnection();
  db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
    INSERT INTO session_pins(user_id,session_id) VALUES(1,'app');
    INSERT INTO session_extensions(session_id,context_used) VALUES('app',123);
    INSERT INTO session_digests(session_id,owner,status,digest_version,summary) VALUES('app',1,'ready',2,'keep');
    UPDATE sessions SET isArchived=1, updated_at='2020-01-01T00:00:00Z' WHERE session_id='app';`);
  const original = sessionsDb.getSessionById('app');
  const check = (file: string) => {
    assert.deepEqual(sessionsDb.getSessionById('app'), { ...original, jsonl_path: file });
    assert.equal(sessionsDb.getSessionById('native'), null);
    assert.deepEqual(db.prepare(`SELECT context_used,summary,user_id FROM session_extensions
      JOIN session_digests USING(session_id) JOIN session_pins USING(session_id) WHERE session_id='app'`).get(),
    { context_used: 123, summary: 'keep', user_id: 1 });
  };
  await writeFile(compressed, zlib.zstdCompressSync(transcript));
  assert.equal(codex.sessions.isWatchTargetFile?.(compressed), true);
  assert.equal(codex.sessions.isWatchTargetFile?.(compressed + '.tmp'), false);
  await sync.synchronizeProviderFile('codex', compressed);
  check(plain);
  await rm(plain);
  assert.equal((await sync.synchronizeSessions()).prunedOrphans, 0);
  check(compressed);
  assert.deepEqual((await sync.synchronizeProviderFile('codex', compressed)).sessionIds, ['app']);
  check(compressed);
  await writeFile(plain, transcript);
  assert.equal(await codex.sessionSynchronizer.synchronize(), 1);
  check(plain);
  await rm(compressed);
  assert.equal((await sync.synchronizeSessions()).prunedOrphans, 0);
  check(plain);
});

test('compressed history, search and usage work before and after path repair; corrupt neighbors are isolated', nativeZstd, async () => {
  const broken = path.join(day, 'a.jsonl.zst');
  await writeFile(broken, 'not zstd');
  await writeFile(compressed, zlib.zstdCompressSync(transcript));
  assert.equal(await codex.sessionSynchronizer.synchronize(), 1);
  assert.equal(sessionsDb.getSessionById('native')?.custom_name, 'Cold title');
  sessionsDb.createSession('broken', 'codex', root, 'broken', undefined, undefined, broken);
  assert.equal((await sessionsService.fetchHistory('broken')).total, 0);
  assert.equal((await providerTokenUsageService.getSessionTokenUsage('broken')).contextUnavailable, true);
  for (const file of [compressed, plain]) {
    getConnection().prepare('UPDATE sessions SET jsonl_path=? WHERE session_id=?').run(file, 'native');
    assert.equal(isProviderNativeHistoryAvailable('codex', 'native'), true);
    const page = await sessionsService.fetchHistory('native', { limit: 1, offset: 1 });
    assert.equal(page.total, 2);
    assert.equal(page.messages[0].content, 'cold needle');
    assert.equal((await searchConversations('cold needle')).totalMatches, 1);
    assert.equal((await searchConversations('压缩回答')).results[0].sessions[0].sessionId, 'native');
    assert.equal((await providerTokenUsageService.getSessionTokenUsage('native')).used, 14);
  }
  assert.equal((await readCodexPlanUsage(sessions)).plan, 'plus');
  await writeFile(plain, transcript);
  await sessionsService.deleteOrArchiveSessionById('native', { force: true, deletedFromDisk: true });
  assert.ok(!existsSync(compressed) && !existsSync(plain) && existsSync(broken));
});

test('prune repairs both variants outside the scan even for unreadable contents; true loss is logged', async (t) => {
  const file = path.join(root, 'external.jsonl');
  sessionsDb.createSession('external', 'codex', root, 'external', undefined, undefined, file);
  const log = t.mock.method(console, 'warn', () => {});
  for (const target of [file + '.zst', file]) {
    await writeFile(target, 'corrupt');
    assert.equal((await sync.synchronizeSessions()).prunedOrphans, 0);
    assert.equal(sessionsDb.getSessionById('external')?.jsonl_path, target);
    await rm(target);
  }
  assert.equal(isProviderNativeHistoryAvailable('codex', 'external'), false);
  assert.equal((await sync.synchronizeSessions('startup')).prunedOrphans, 1);
  const event = JSON.parse(log.mock.calls.find(call => call.arguments[0] === '[Sessions] Pruned orphaned sessions')?.arguments[1] ?? 'null');
  assert.ok(Number.isFinite(Date.parse(event.timestamp)));
  assert.equal(event.source, 'startup');
  assert.equal(event.count, 1);
  assert.deepEqual(event.sessions, [{ sessionId: 'external', provider: 'codex' }]);
});

test('list refresh only prunes verified losses, not transient failures or a concurrently repointed row', async (t) => {
  const original = fs.lstat;
  const errors = new Map<string, string>();
  const add = (id: string) => {
    const file = path.join(root, id + '.jsonl');
    sessionsDb.createSession(id, 'codex', root, id, undefined, undefined, file);
    return file;
  };
  for (const code of ['EACCES', 'EBUSY', 'EMFILE']) {
    errors.set(add(code), code);
    errors.set(add(code + '-alternate') + '.zst', code);
  }
  const old = add('moved');
  add('gone');
  const log = t.mock.method(console, 'warn', () => {});
  t.mock.method(fs, 'lstat', async (file: string) => {
    if (errors.has(file)) throw Object.assign(new Error('unavailable'), { code: errors.get(file) });
    if (file === old) sessionsDb.replaceTranscriptPath('moved', old, plain);
    return original(file);
  });
  const result = await sync.synchronizeSessions();
  assert.equal(result.prunedOrphans, 1);
  assert.equal(sessionsDb.getSessionById('moved')?.jsonl_path, plain);
  assert.equal(sessionsDb.getSessionById('gone'), null);
  const event = JSON.parse(log.mock.calls.find(call => call.arguments[0] === '[Sessions] Pruned orphaned sessions')?.arguments[1] ?? 'null');
  assert.equal(event.source, 'list-refresh');
  assert.deepEqual(event.sessions, [{ sessionId: 'gone', provider: 'codex' }]);
});

test('a resume between the two missing-file probes does not delete the row', async (t) => {
  const file = path.join(root, 'racing.jsonl');
  sessionsDb.createSession('racing', 'codex', root, 'racing', undefined, undefined, file + '.zst');
  const original = fs.lstat;
  t.mock.method(fs, 'lstat', async (target: string) => {
    if (target === file) {
      await writeFile(file, transcript);
      throw Object.assign(new Error('swapped'), { code: 'ENOENT' });
    }
    return original(target);
  });
  assert.equal((await sync.synchronizeSessions()).prunedOrphans, 0);
  assert.equal(sessionsDb.getSessionById('racing')?.jsonl_path, file);
});

test('history cache follows the writable rollout during resume before the watcher runs', nativeZstd, async () => {
  await writeFile(compressed, zlib.zstdCompressSync(transcript));
  await codex.sessionSynchronizer.synchronize();
  assert.equal((await sessionsService.fetchHistory('native')).messages[0].content, 'cold needle');
  await writeFile(plain, transcript.replace('cold needle', 'resumed'));
  assert.equal((await sessionsService.fetchHistory('native')).messages[0].content, 'resumed');
  await rm(plain);
  await sessionsService.deleteOrArchiveSessionById('native', { force: true, deletedFromDisk: true });
  assert.ok(!existsSync(compressed));
});

test('Codex watcher handles add, unlink after overlap, and compressed changes', nativeZstd, async (t) => {
  const watcher = new FSWatcher();
  t.mock.method(providerRegistry, 'listProviders', () => [codex]);
  t.mock.method(chokidar, 'watch', () => watcher);
  const indexed = t.mock.method(sync, 'synchronizeProviderFile');
  const emit = async (event: 'add' | 'change' | 'unlink', file: string) => {
    const call = indexed.mock.callCount();
    watcher.emit(event, file);
    assert.equal(indexed.mock.callCount(), call + 1);
    await indexed.mock.calls[call].result;
  };
  try {
    await writeFile(plain, transcript);
    await initializeSessionsWatcher();
    await writeFile(compressed, zlib.zstdCompressSync(transcript));
    await emit('add', compressed);
    assert.equal(sessionsDb.getSessionById('native')?.jsonl_path, plain);
    await rm(plain);
    await emit('unlink', plain);
    assert.equal(sessionsDb.getSessionById('native')?.jsonl_path, compressed);
    await emit('change', compressed);
    assert.deepEqual(sessionsDb.getAllSessions().map(row => row.session_id), ['native']);
  } finally {
    await closeSessionsWatcher();
  }
});
