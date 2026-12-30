import assert from 'node:assert/strict';

import { test } from 'vitest';

import { normalizeInlineCodeFences, stripProposedPlanEnvelope } from '@/modules/chat/utils/chatFormatting';

test('inline fence cleanup preserves longer fences and literal triples inside them', () => {
  const feedback = '````ts\nconst label = "```retry```";\n````';
  assert.equal(normalizeInlineCodeFences(feedback), feedback);
  assert.equal(normalizeInlineCodeFences('See ```foo```.'), 'See `foo`.');
});

test('stripProposedPlanEnvelope removes a complete outer plan envelope', () => {
  assert.equal(
    stripProposedPlanEnvelope('<proposed_plan>\n# Session Timeline\n\nPlan body\n</proposed_plan>'),
    '# Session Timeline\n\nPlan body',
  );
});

test('stripProposedPlanEnvelope removes the opening tag while a plan is streaming', () => {
  assert.equal(
    stripProposedPlanEnvelope('<proposed_plan>\n# Partial plan'),
    '# Partial plan',
  );
});

test('stripProposedPlanEnvelope preserves tags that are not the outer envelope', () => {
  const content = 'Use `<proposed_plan>` only for plans.';
  assert.equal(stripProposedPlanEnvelope(content), content);
});

test('stripProposedPlanEnvelope preserves an unmatched terminal closing tag', () => {
  const content = 'Ordinary text that mentions a terminal tag.\n</proposed_plan>';
  assert.equal(stripProposedPlanEnvelope(content), content);
});
