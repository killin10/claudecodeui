import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

async function withStore(run: (fixture: {
  root: string;
  native: Database.Database;
  synchronizer: OpenCodeSessionSynchronizer;
}) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-delete-'));
  const saved = { DATABASE_PATH: process.env.DATABASE_PATH, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.XDG_DATA_HOME = root;
  closeConnection();
  await initializeDatabase();
  await mkdir(path.join(root, 'opencode'));
  const native = new Database(path.join(root, 'opencode', 'opencode.db'));
  native.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session_message (session_id TEXT, time_updated INTEGER);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT,
      title TEXT, metadata TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
  `);
  native.prepare('INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)')
    .run('ses_delete', root, 'Delete me', 1700000000000, 1700000000000);
  sessionsDb.createAppSession('app-delete', 'opencode', root);
  sessionsDb.assignProviderSessionId('app-delete', 'ses_delete');
  const adapter = providerRegistry.resolveProvider('opencode').sessions;
  const original = adapter.deleteSessionData;
  try {
    await run({ root, native, synchronizer: new OpenCodeSessionSynchronizer() });
  } finally {
    adapter.deleteSessionData = original;
    native.close();
    closeConnection();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

test('native deletion keeps the mapped index until success and scans cannot resurrect it', async () => {
  await withStore(async ({ native, synchronizer }) => {
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const release = new Promise<void>((resolve) => { finish = resolve; });
    providerRegistry.resolveProvider('opencode').sessions.deleteSessionData = async (id) => {
      assert.equal(id, 'ses_delete', 'use the provider id, not the app id');
      entered();
      await release;
      native.prepare('DELETE FROM session_v2 WHERE id = ?').run(id);
      return true;
    };
    const deletion = sessionsService.deleteOrArchiveSessionById('app-delete', { force: true, deletedFromDisk: true });
    await started;
    await synchronizer.synchronizeFile('opencode.db-wal');
    assert.ok(sessionsDb.getSessionById('app-delete'), 'retain the index while native deletion is pending');
    finish();
    assert.equal((await deletion).deletedFromDisk, true);
    await synchronizer.synchronizeFile('opencode.db-wal');
    await new OpenCodeSessionSynchronizer().synchronize();
    assert.equal(sessionsDb.getSessionById('app-delete'), null);
    assert.equal(sessionsDb.getSessionByProviderSessionId('ses_delete'), null);
  });
});

test('native deletion failure preserves the index and is retryable', async () => {
  await withStore(async ({ native }) => {
    const adapter = providerRegistry.resolveProvider('opencode').sessions;
    adapter.deleteSessionData = async () => { throw new Error('native delete failed'); };
    await assert.rejects(
      sessionsService.deleteOrArchiveSessionById('app-delete', { force: true, deletedFromDisk: true }),
      /native delete failed/,
    );
    assert.ok(sessionsDb.getSessionById('app-delete'));
    assert.deepEqual(native.prepare('SELECT count(*) AS n FROM session_v2').get(), { n: 1 });
    native.prepare('DELETE FROM session_v2 WHERE id = ?').run('ses_delete');
    adapter.deleteSessionData = async () => false;
    const result = await sessionsService.deleteOrArchiveSessionById('app-delete', { force: true, deletedFromDisk: true });
    assert.equal(result.deletedFromDisk, false, 'an already absent native session allows index cleanup');
    assert.equal(sessionsDb.getSessionById('app-delete'), null);
  });
});

test('permanent deletion removes superseded native branches without touching another conversation', async () => {
  await withStore(async ({ root, native, synchronizer }) => {
    const insert = native.prepare('INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)');
    insert.run('ses_old', root, 'Before edit', 1700000000000, 1700000000000);
    insert.run('ses_other', root, 'Another conversation', 1700000000000, 1700000000000);
    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: 'ses_old', provider: 'opencode', sessionId: 'app-delete', jsonlPath: null,
    });
    const deleted: string[] = [];
    providerRegistry.resolveProvider('opencode').sessions.deleteSessionData = async (id) => {
      deleted.push(id);
      return native.prepare('DELETE FROM session_v2 WHERE id = ?').run(id).changes > 0;
    };
    await sessionsService.deleteOrArchiveSessionById('app-delete', { force: true, deletedFromDisk: true });
    assert.deepEqual(deleted.sort(), ['ses_delete', 'ses_old']);
    assert.deepEqual(native.prepare('SELECT id FROM session_v2').all(), [{ id: 'ses_other' }]);
    await synchronizer.synchronize();
    assert.equal(sessionsDb.getSessionByProviderSessionId('ses_old'), null);
    assert.ok(sessionsDb.getSessionByProviderSessionId('ses_other'));
  });
});

test('archive and draft deletion do not delete native data', async () => {
  await withStore(async ({ root, native }) => {
    providerRegistry.resolveProvider('opencode').sessions.deleteSessionData = async () => {
      assert.fail('must not delete native data');
    };
    await sessionsService.deleteOrArchiveSessionById('app-delete');
    assert.equal(sessionsDb.getSessionById('app-delete')?.isArchived, 1);
    sessionsDb.createAppSession('draft', 'opencode', root);
    await sessionsService.deleteOrArchiveSessionById('draft', { force: true, deletedFromDisk: true });
    assert.equal(sessionsDb.getSessionById('draft'), null);
    assert.deepEqual(native.prepare('SELECT count(*) AS n FROM session_v2').get(), { n: 1 });
  });
});

test('permanent deletion refuses a running session before invoking the provider', async (t) => {
  await withStore(async () => {
    t.mock.method(chatRunRegistry, 'isProcessing', () => true);
    providerRegistry.resolveProvider('opencode').sessions.deleteSessionData = async () => {
      assert.fail('must not delete an active run');
    };
    await assert.rejects(
      sessionsService.deleteOrArchiveSessionById('app-delete', { force: true, deletedFromDisk: true }),
      { code: 'SESSION_BUSY' },
    );
    assert.ok(sessionsDb.getSessionById('app-delete'));
  });
});

test('file-backed deletion still removes Codex transcripts and keeps project files', async () => {
  await withStore(async ({ root }) => {
    const transcript = path.join(root, 'rollout.jsonl');
    const source = path.join(root, 'source.ts');
    await writeFile(transcript, '{}');
    await writeFile(source, 'keep');
    sessionsDb.createSession('codex-delete', 'codex', root, 'Codex', undefined, undefined, transcript);
    const result = await sessionsService.deleteOrArchiveSessionById('codex-delete', { force: true, deletedFromDisk: true });
    assert.equal(result.deletedFromDisk, true);
    assert.equal(existsSync(transcript), false);
    assert.equal(existsSync(source), true);
    assert.ok(projectsDb.getProjectPath(root));
  });
});

const agyId = '2d8f3e95-dcbc-4068-8a72-57cd2378ef25';
const childId = '11111111-1111-4111-8111-111111111113';
const otherId = '11111111-1111-4111-8111-111111111114';
const single = 'Matched 1 conversation(s) to delete (23.1 MB on disk):';
const tree = 'Matched 1 main conversation(s) and 2 subagent(s) to delete (25.5 MB on disk):';
const main = `  ${agyId}     23.1 MB   2026-12-12  main      Example`;
const branch = `  ├─ ${childId}  1.6 MB    2026-12-11  subagent  (untitled)`;
const leaf = `  └─ ${otherId}  896.0 KB  2026-12-11  subagent  (untitled)`;

async function fakeAgy(t: test.TestContext, summary: string | null, rows: readonly string[], confirmation = '') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-clean-preview-'));
  const originalPath = process.env.PATH;
  t.after(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  });
  const table = [summary, '  ID  SIZE  MODIFIED  ROLE  TITLE', ...rows].join('\n');
  await writeFile(path.join(root, 'agy'), `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(__filename + '.calls', args.join(' ') + '\\n');
if (${summary === null}) {
  console.error('Error: conversation "' + args[3] + '" not found');
  process.exit(1);
}
console.log(${JSON.stringify(table)});
console.log(args[2] === '--dry-run' ? '\\nDry run only; no changes made.' : ${JSON.stringify(confirmation)});
`, { mode: 0o700 });
  process.env.PATH = root; // Never fall back to an installed agy.
  return {
    remove: providerRegistry.resolveProvider('antigravity').sessions.deleteSessionData!,
    calls: () => readFile(path.join(root, 'agy.calls'), 'utf8'),
  };
}

const dryRun = `conversations clean --dry-run ${agyId}\n`;
for (const [summary, rows, confirmation] of [
  [single, [main], 'Deleted 1 conversation(s), reclaimed 23.1 MB.'],
  [tree, [main, branch, leaf], 'Deleted 3 conversation(s), reclaimed 25.5 MB.'],
  [tree.replace('2 subagent', '1 subagent'), [main, leaf], 'Deleted 2 conversation(s), reclaimed 24.0 MB.'],
] as const) {
  test(`Antigravity deletes the target and its ${rows.length - 1} subagent(s)`, async (t) => {
    const { remove, calls } = await fakeAgy(t, summary, rows, confirmation);
    assert.equal(await remove(agyId), true);
    assert.equal(await calls(), dryRun + `conversations clean --yes ${agyId}\n`);
  });
}

const otherMain = main.replace(agyId, childId);
for (const [reason, summary, rows] of [
  ['multiple conversations', single.replace('Matched 1', 'Matched 2'), [main, otherMain]],
  ['multiple trees', 'Matched 2 main conversation(s) and 1 subagent(s) to delete (48 MB on disk):', [main, leaf, otherMain]],
  ['undeclared extra main', single, [main, otherMain]],
  ['target missing', single, [otherMain]],
  ['target only in a subtree', tree, [otherMain, branch.replace(childId, agyId), leaf]],
  ['subagent role with main in title', single, [main.replace('main', 'subagent  main')]],
  ['unmarked subagent', tree, [main, branch.replace('├─ ', ''), leaf]],
  ['tree row marked main', tree, [main, branch.replace('subagent', 'main'), leaf]],
  ['missing subagent', tree, [main, leaf]],
  ['duplicate target', tree, [main, branch.replace(childId, agyId), leaf]],
  ['zero subagents in tree', tree.replace('2 subagent', '0 subagent'), [main]],
] as const) {
  test(`Antigravity refuses deletion before --yes: ${reason}`, async (t) => {
    const { remove, calls } = await fakeAgy(t, summary, rows);
    await assert.rejects(remove(agyId), { statusCode: 409, code: 'AGY_DELETE_CONFLICT' });
    assert.equal(await calls(), dryRun);
  });
}

test('Antigravity requires confirmation of the total including subagents', async (t) => {
  const { remove } = await fakeAgy(t, tree, [main, branch, leaf], 'Deleted 1 conversation(s), reclaimed 23.1 MB.');
  await assert.rejects(remove(agyId), /did not confirm deletion/);
});

for (const [reason, confirmation] of [
  ['missing', ''],
  ['partial', 'Deleted 1 conversation(s) with errors'],
  ['contradictory', 'Deleted 1 conversation(s)\nDeleted 2 conversation(s)'],
]) {
  test(`Antigravity rejects a ${reason} deletion confirmation`, async (t) => {
    const { remove } = await fakeAgy(t, single, [main], confirmation);
    await assert.rejects(remove(agyId), /did not confirm deletion/);
  });
}

test('Antigravity rejects invalid IDs and returns false for an absent conversation', async (t) => {
  const { remove, calls } = await fakeAgy(t, null, []);
  await assert.rejects(remove(''), { code: 'INVALID_SESSION_ID' });
  assert.equal(await remove(agyId), false);
  assert.equal(await calls(), dryRun);
});
