import assert from 'node:assert/strict';
import test from 'node:test';

import type { NormalizedMessage } from '@/shared/types.js';

import { assistantText } from '../agent-results.js';

test('output uses the final snapshot of each native assistant part', () => {
  const part = (id: string, content: string) =>
    ({ id, content, role: 'assistant', kind: 'text' }) as NormalizedMessage;
  assert.equal(assistantText([part('one', 'H'), part('one', 'Hello'), part('two', 'world')]), 'Hello\nworld');
  const result = '{"outcome":"completed","summary":"Read the file","artifacts":[]}';
  assert.equal(assistantText([part('before', 'Reading label.txt'), part('final', result)], true), result);
  assert.throws(() => assistantText([{ kind: 'history_truncated' } as NormalizedMessage]), /truncated/);
});

test('output ignores Pi compaction summary rows', () => {
  const realAnswer = { id: 'a1', content: 'Final answer', role: 'assistant', kind: 'text' } as NormalizedMessage;
  const compactSummary = {
    id: 'compact-1:summary',
    content: 'Internal compaction summary that must not become the assistant output.',
    role: 'assistant',
    kind: 'text',
    isCompactSummary: true,
  } as NormalizedMessage;

  assert.equal(assistantText([realAnswer, compactSummary]), 'Final answer');
  assert.equal(assistantText([realAnswer, compactSummary], true), 'Final answer');
});
