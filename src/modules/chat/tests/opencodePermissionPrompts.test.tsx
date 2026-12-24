import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * OpenCode asks through the same banner and question panel as Claude but
 * answers in its own vocabulary: "Always allow" is OpenCode's own `always`,
 * never Claude's saved allow rules; a question is answered with one list of
 * labels per question; and Dismiss rejects the question instead of skipping it.
 */

type Decision = { ids: string | string[]; decision: Record<string, unknown> };

// Element checks compare booleans: a failing `assert.equal(element, null)` makes
// node:assert print the jsdom element, whose object graph exhausts memory.
const renderBanner = (requests: PendingPermissionRequest[], providerLabel: string) => {
  const decisions: Decision[] = [];
  const grants: unknown[] = [];
  const view = render(
    <PermissionRequestsBanner
      pendingPermissionRequests={requests}
      providerLabel={providerLabel}
      handlePermissionDecision={(ids, decision) => decisions.push({ ids, decision })}
      handleGrantToolPermission={(suggestion) => {
        grants.push(suggestion);
        return { success: true };
      }}
    />,
  );
  return { ...view, decisions, grants };
};

const opencodePermission: PendingPermissionRequest = {
  requestId: 'per_1',
  toolName: 'bash',
  input: { command: 'git status', patterns: ['git status'] },
  context: { patterns: ['git status'], always: ['git status *'] },
};

const opencodeQuestion: PendingPermissionRequest = {
  requestId: 'que_1',
  toolName: 'AskUserQuestion',
  input: {
    questions: [
      {
        question: 'Which color?',
        header: 'Color',
        options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'calm' }],
        multiSelect: false,
      },
      {
        question: 'Which sizes?',
        header: 'Sizes',
        options: [{ label: 'Small', description: '' }, { label: 'Large, wide', description: '' }],
        multiSelect: true,
      },
    ],
  },
  context: { answerFormat: 'label-lists' },
};

const renderQuestion = (question: string) => renderBanner([{
  ...opencodeQuestion,
  input: { questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }] },
}], 'OpenCode');

test('question prose keeps soft breaks, paragraphs, lists and inline formatting', () => {
  const question = 'First line\nSecond line\n\n**Choose**\n\n- `fast`\n- safe\n\n1. Check\n2. Confirm';
  const { container, getByRole } = renderQuestion(question);
  const first = container.querySelector('p');
  assert.ok(first && first.querySelector('br'));
  assert.equal(first.nextElementSibling?.querySelector('strong')?.textContent, 'Choose');
  assert.equal(container.querySelector('ul li code')?.textContent, 'fast');
  assert.equal(container.querySelectorAll('ol li').length, 2);
  assert.equal(getByRole('radiogroup').getAttribute('aria-label'), question);
});

test('question links only open HTTP(S) externally and Enter on a link never submits', () => {
  const { container, getByRole, decisions } = renderQuestion(
    '[Docs](https://example.org/doc) [bad](javascript:alert(1)) [local](/reload) [data](data:text/html,bad)\n'
    + '![pixel](https://example.org/pixel) <img src=x onerror=alert(1)>',
  );
  assert.equal(container.querySelectorAll('img, script, [onerror]').length, 0);
  const link = getByRole('link');
  assert.equal(link.getAttribute('href'), 'https://example.org/doc');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  link.focus();
  assert.ok(fireEvent.keyDown(link, { key: 'Enter' }));
  assert.equal(decisions.length, 0);
  fireEvent.keyDown(link, { key: 'Escape' });
  assert.deepEqual(decisions[0].decision, { allow: false });
});

test('long questions scroll separately from options and actions, keeping keyboard selection', () => {
  const token = 'x'.repeat(1024);
  const { container, getByRole, decisions } = renderQuestion('Details\n'.repeat(70) + token);
  const body = container.querySelector('p')?.parentElement;
  assert.ok(body && body.textContent?.includes(token));
  assert.ok(body.classList.contains('[overflow-wrap:anywhere]'));
  assert.ok(body.classList.contains('overflow-y-auto') && body.classList.contains('scrollbar-thin'));
  assert.match(body.className, /max-h-/);
  const group = getByRole('radiogroup');
  assert.ok(!body.contains(group) && !body.contains(getByRole('button', { name: /submit/i })));
  assert.ok(group.classList.contains('overflow-y-auto') && group.classList.contains('min-h-12'));
  const card = body.parentElement;
  assert.ok(card && card.classList.contains('max-h-[inherit]') && card.classList.contains('flex-col'));
  const panel = container.querySelector('[aria-busy]');
  assert.ok(panel && panel.classList.contains('max-h-[inherit]') && document.activeElement === panel);
  fireEvent.keyDown(panel, { key: '2' });
  fireEvent.keyDown(panel, { key: 'Enter' });
  assert.deepEqual(decisions[0].decision.updatedInput, { answers: [['No']] });
});

test('short questions occupy one paragraph with no extra controls or line breaks', () => {
  const { getByText } = renderQuestion('Continue?');
  const prompt = getByText('Continue?');
  assert.equal(prompt.tagName, 'P');
  assert.equal(prompt.childElementCount, 0);
  assert.equal(prompt.parentElement?.childElementCount, 1);
  assert.ok(prompt.parentElement?.classList.contains('leading-relaxed'));
});

test('an external MCP form exposes its link and requires an explicit acknowledgement', () => {
  const { getByRole, getByText, decisions } = renderBanner([{
    ...opencodeQuestion,
    input: { questions: [{ question: 'Finish signing in, then continue.', header: 'Sign in',
      externalUrl: 'https://example.com/auth', options: [{ label: 'Continue' }], custom: false }] },
  }], 'OpenCode');
  const link = getByRole('link');
  assert.equal(link.getAttribute('href'), 'https://example.com/auth');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(decisions.length, 0);
  fireEvent.click(getByText('Continue'));
  fireEvent.click(getByRole('button', { name: /submit/i }));
  assert.deepEqual(decisions[0]?.decision.updatedInput, { answers: [['Continue']] });
});

test('external form links cannot use executable URL schemes', () => {
  const { queryByRole } = renderBanner([{
    ...opencodeQuestion,
    input: { questions: [{ question: 'Sign in', externalUrl: 'javascript:alert(1)', options: [] }] },
  }], 'OpenCode');
  assert.equal(queryByRole('link'), null);
});

test('an OpenCode permission shows what Always allow covers and answers with OpenCode\'s always', () => {
  const { getByText, queryByText, decisions, grants } = renderBanner([opencodePermission], 'OpenCode');

  assert.ok(getByText('git status *'));
  assert.ok(getByText(/Always allow covers/));
  // Claude's allow-rule line and its settings-backed button do not apply.
  assert.equal(queryByText(/Allow rule/) === null, true);
  assert.equal(queryByText('Allow & remember') === null, true);

  fireEvent.click(getByText('Always allow'));
  assert.deepEqual(decisions, [{ ids: 'per_1', decision: { allow: true, rememberEntry: 'always' } }]);
  assert.deepEqual(grants, [], 'Always allow must not write Claude\'s allowed tools');
});

test('an OpenCode permission can be allowed once or denied', () => {
  const { getByText, decisions } = renderBanner([opencodePermission], 'OpenCode');

  fireEvent.click(getByText('Allow once'));
  fireEvent.click(getByText('Deny'));

  assert.deepEqual(decisions[0], { ids: 'per_1', decision: { allow: true } });
  assert.equal(decisions[1].ids, 'per_1');
  assert.equal(decisions[1].decision.allow, false);
});

test('a Claude permission still builds and saves its allow rule', () => {
  const { getByText, decisions, grants } = renderBanner([{
    requestId: 'claude_1',
    toolName: 'Bash',
    input: { command: 'npm test' },
  }], 'Claude');

  assert.ok(getByText('Bash(npm:*)'));
  fireEvent.click(getByText('Allow & remember'));

  assert.deepEqual(grants, [{ entry: 'Bash(npm:*)', toolName: 'Bash' }]);
  assert.deepEqual(decisions, [{ ids: ['claude_1'], decision: { allow: true, rememberEntry: 'Bash(npm:*)' } }]);
});

test('an OpenCode question is answered with one label list per question, in option order', () => {
  const { getByText, queryByText, decisions } = renderBanner([opencodeQuestion], 'OpenCode');

  assert.ok(getByText('OpenCode needs your input'));
  fireEvent.click(getByText('Red'));
  fireEvent.click(getByText('Next'));
  // Picked out of order; a label may itself contain ", ".
  fireEvent.click(getByText('Large, wide'));
  fireEvent.click(getByText('Small'));
  fireEvent.click(getByText('Submit'));

  assert.deepEqual(decisions, [{
    ids: 'que_1',
    decision: { allow: true, updatedInput: { answers: [['Red'], ['Small', 'Large, wide']] } },
  }]);
  assert.equal(queryByText('Skip all') === null, true);
});

test('an OpenCode question is dismissed, not skipped', () => {
  const { getByText, decisions } = renderBanner([opencodeQuestion], 'OpenCode');

  fireEvent.click(getByText('Dismiss'));

  assert.deepEqual(decisions, [{ ids: 'que_1', decision: { allow: false } }]);
});

test('a question that offers its options only has no typed answer', () => {
  const { getByText, queryByText } = renderBanner([{
    ...opencodeQuestion,
    input: {
      questions: [{
        question: 'Proceed?',
        header: 'Go',
        options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }],
        custom: false,
      }],
    },
  }], 'OpenCode');

  assert.ok(getByText('Yes'));
  assert.equal(queryByText('Other...') === null, true);
});

test('a Claude question keeps Skip and its answers keyed by question text', () => {
  const { getByText, decisions } = renderBanner([{
    requestId: 'claude_q',
    toolName: 'AskUserQuestion',
    input: {
      questions: [{
        question: 'Which color?',
        header: 'Color',
        options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }],
      }],
    },
  }], 'Claude');

  assert.ok(getByText('Claude needs your input'));
  fireEvent.click(getByText('Blue'));
  fireEvent.click(getByText('Submit'));
  fireEvent.click(getByText('Skip'));

  assert.deepEqual(decisions[0].decision, {
    allow: true,
    updatedInput: {
      questions: [{
        question: 'Which color?',
        header: 'Color',
        options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }],
      }],
      answers: { 'Which color?': 'Blue' },
    },
  });
  assert.equal(decisions[1].decision.allow, true);
});


test('Codex remembers permissions in its native session without writing Claude rules', () => {
  const { getByText, queryByText, decisions, grants } = renderBanner([{
    requestId: 'codex-approval', toolName: 'Bash', input: { command: 'npm test' },
    context: { approvalPersistence: 'session' },
  }], 'Codex');
  assert.equal(queryByText('Allow & remember') === null, true);
  assert.equal(queryByText(/Allow rule/) === null, true);
  fireEvent.click(getByText('Allow for this session'));
  assert.deepEqual(decisions, [{ ids: 'codex-approval', decision: { allow: true, rememberEntry: 'session' } }]);
  assert.deepEqual(grants, []);
});
