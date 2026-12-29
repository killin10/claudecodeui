import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { rozDb } from '@/modules/database/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { backgroundReportInstructions } from '../roz-report.js';
import { rozOutputText } from '../roz-results.js';

test('next steps are optional, bounded plain text, never hidden instructions', async () => {
  const { parseRozNextSteps: parse } = await import('../../../../shared/roz.js');
  assert.deepEqual(parse([]), []);
  assert.deepEqual(parse([' 继续 ']), ['继续']);
  assert.deepEqual(parse(['🌊'.repeat(40), 'B', 'C']), ['🌊'.repeat(40), 'B', 'C']);
  for (const bad of [null, {}, 'A', ['A','B','C','D'], ['A', ' A '], [''], ['   '], ['x'.repeat(40) + ' '],
    ['🌊'.repeat(41)], ['中'.repeat(1500)], ['\nA'], ['A\t'], ['a\u2028'], ['\u202eB'], ['<tag>'], ['a|b'],
    ['https://example.com'], ['www.example.com'], ['javascript:x'], ['data:x'], ['[A]'], ['`cmd`'],
    [' /deploy'], ['!cmd'], ['$x'], [{ approve: true }], [['secret']]]) assert.equal(parse(bad), undefined);
});

test('output uses the final snapshot of each native assistant part', () => {
  const part = (id: string, content: string) =>
    ({ id, content, role: 'assistant', kind: 'text' }) as NormalizedMessage;
  assert.equal(rozOutputText([part('one', 'H'), part('one', 'Hello'), part('two', 'world')]), 'Hello\nworld');
  const result = '{"outcome":"completed","summary":"Read the file","artifacts":[]}';
  assert.equal(rozOutputText([part('before', 'Reading label.txt'), part('final', result)], true), result);
  assert.throws(() => rozOutputText([{ kind: 'history_truncated' } as NormalizedMessage]), /truncated/);
});

test('output ignores compaction headers and summaries even after the final answer', () => {
  const realAnswer = { id: 'a1', content: 'Final answer', role: 'assistant', kind: 'text' } as NormalizedMessage;
  const compactSummary = {
    id: 'compact-1:summary',
    content: 'Internal compaction summary that must not become the assistant output.',
    role: 'assistant',
    kind: 'text',
    isCompactSummary: true,
  } as NormalizedMessage;

  const header: NormalizedMessage = { ...realAnswer, id: 'compact-1', content: 'Context compacted', compact: { phase: 'done' } };
  const events = [realAnswer, header, compactSummary];
  assert.equal(rozOutputText(events), 'Final answer');
  assert.equal(rozOutputText(events, true), 'Final answer');
});

test('STATIC_REPORT_SCRIPT strips only Roz prefixes and leaves other tool names unchanged', async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-report-script-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');

  t.after(async () => {
    if (prevDb === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDb;
    }
    await rm(root, { recursive: true, force: true });
  });

  const sessionId = 'report-prefix-session';
  const token = 'a'.repeat(64);
  t.mock.method(rozDb, 'findReportingRunByToken', () => ({ session: sessionId }));
  t.mock.method(rozDb, 'findLiveRunByCapability', () => undefined);
  await backgroundReportInstructions(sessionId, token);
  const scriptPath = path.join(root, 'roz-report-clients', 'report.cjs');
  const { upgradeReportClient } = await import('../roz-report.js');
  await writeFile(scriptPath, '// legacy static script');
  await upgradeReportClient();
  const captureLog = path.join(root, 'captured-requests.jsonl');
  const fetchPreload = path.join(root, 'mock-fetch.cjs');

  await writeFile(
    fetchPreload,
    `'use strict';
const fs = require('node:fs');
globalThis.fetch = async (url, init) => {
  fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ url, headers: init.headers, body: JSON.parse(init.body) }) + '\\n');
  return {
    ok: true,
    status: 200,
    async json() {
      return { result: { content: [{ text: 'delivered' }], isError: false } };
    },
  };
};
`,
    'utf8',
  );

  const runReportScript = (toolArg: string) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['-r', fetchPreload, scriptPath, sessionId, toolArg], {
        env: { ...process.env, SERVER_PORT: '3999' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify({ summary: 'done', eventKey: 'evt-1' }));
    });

  for (const toolArg of [
    'mcp__cloudcli_roz__deliver_result',
    'cloudcli_roz:ask_user',
    'roz_notify_user',
    'mcp__cloudcli_assistant__deliver_result',
    'cloudcli_assistant:ask_user',
    'assistant_notify_user',
    'ask_user',
  ]) {
    const result = await runReportScript(toolArg);
    assert.equal(result.code, 0, `report.cjs failed for ${toolArg}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), 'delivered');
  }

  const captured = (await readFile(captureLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { headers: Record<string, string>; body: { params?: { name?: string } } });

  assert.deepEqual(
    captured.map((entry) => entry.body.params?.name),
    ['deliver_result', 'ask_user', 'notify_user', 'mcp__cloudcli_assistant__deliver_result',
      'cloudcli_assistant:ask_user', 'assistant_notify_user', 'ask_user'],
  );
  assert.ok(captured.every((entry) => entry.headers['X-CloudCLI-Report-Session'] === sessionId));
  assert.ok(captured.every((entry) => entry.headers.Authorization === `Bearer ${token}`));
});
