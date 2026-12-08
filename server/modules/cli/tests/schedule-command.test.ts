import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runSessionCli } from '../session-cli.js';
import { parseSessionCommand, resolveCliFamily, sessionHelp } from '../session-command.js';

const parse = (args: string[]) => parseSessionCommand(args, 'schedule');
test('schedule parser requires named IDs, rejects irrelevant flags, and separates cron from run-at', () => {
  assert.throws(() => parse(['show', 'task-id']), /positional/);
  assert.throws(() => parse(['show', '--schedule-id', 'a', '--cron', '* * * * *']), /not valid/);
  assert.throws(
    () =>
      parse([
        'preview',
        '--cron',
        '* * * * *',
        '--run-at',
        '2030-01-01T00:00:00Z',
        '--timezone',
        'UTC',
      ]),
    /exactly one/,
  );
  assert.throws(
    () =>
      parse([
        'create',
        '--session-id',
        's',
        '--name',
        'n',
        '--timezone',
        'UTC',
        '--cron',
        '* * * * *',
      ]),
    /message/,
  );
  assert.throws(() => parse(['update', '--schedule-id', 's']), /revision/);
  assert.throws(
    () =>
      parse(['update', '--schedule-id', 's', '--revision', '1', '--model', 'a', '--inherit-model']),
    /mutually exclusive/,
  );
  const input = parse([
    'create',
    '--session-id',
    's',
    '--name',
    'n',
    '--timezone',
    'UTC',
    '--cron',
    '* * * * *',
    '--stdin',
  ]);
  assert.equal(input.options.stdin, true);
  assert.match(sessionHelp('', 'schedule'), /five numeric fields/);
  assert.match(sessionHelp('', 'schedule'), /not model completion/);
});

test('schedule family restricts list query keys to pagination only', async () => {
  const family = resolveCliFamily('schedule');
  assert.deepEqual(family.listQueryKeys, ['starting-token']);
  const sessionFamily = resolveCliFamily('session');
  assert.deepEqual(sessionFamily.listQueryKeys, [
    'provider',
    'project-path',
    'search',
    'archive-state',
    'execution-state',
    'starting-token',
  ]);

  const requestedUrls: string[] = [];
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-schedule-test-'));
  const configFile = path.join(configDir, 'cli.json');
  await writeFile(configFile, JSON.stringify({ endpoint: 'http://127.0.0.1:3001' }), 'utf8');
  await chmod(configFile, 0o600);

  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.CLOUDCLI_API_KEY;
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.env.CLOUDCLI_API_KEY = 'test-key';
  process.stdout.write = (() => true) as typeof process.stdout.write;
  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify({ items: [], nextToken: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    assert.equal(await runSessionCli(['list', '--starting-token', 'tok1', '--config-file', configFile], 'schedule'), 0);
    assert.equal(await runSessionCli(['run', 'list', '--schedule-id', 'sched-1', '--starting-token', 'tok2', '--config-file', configFile], 'schedule'), 0);
    assert.equal(await runSessionCli(['list', '--provider', 'codex', '--archive-state', 'active', '--starting-token', 'tok3', '--config-file', configFile], 'session'), 0);
    assert.equal(await runSessionCli(['message', 'list', '--session-id', 'sess-1', '--starting-token', 'tok4', '--config-file', configFile], 'session'), 0);
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
    if (originalApiKey === undefined) {
      delete process.env.CLOUDCLI_API_KEY;
    } else {
      process.env.CLOUDCLI_API_KEY = originalApiKey;
    }
    await rm(configDir, { recursive: true, force: true });
  }

  assert.equal(requestedUrls.length, 4);
  const scheduleListUrl = new URL(requestedUrls[0]);
  assert.deepEqual([...scheduleListUrl.searchParams.keys()].sort(), ['maxItems', 'startingToken']);
  const scheduleRunListUrl = new URL(requestedUrls[1]);
  assert.deepEqual([...scheduleRunListUrl.searchParams.keys()].sort(), ['maxItems', 'startingToken']);
  const sessionListUrl = new URL(requestedUrls[2]);
  assert.deepEqual([...sessionListUrl.searchParams.keys()].sort(), ['archiveState', 'maxItems', 'provider', 'startingToken']);
  const sessionMessageListUrl = new URL(requestedUrls[3]);
  assert.deepEqual([...sessionMessageListUrl.searchParams.keys()].sort(), ['maxItems', 'startingToken']);
});
