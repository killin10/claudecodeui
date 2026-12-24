import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { QuestionAnswerContent } from '@/modules/chat/tools/ContentRenderers/QuestionAnswerContent';

// Regression coverage for the chat-interface crash where an AskUserQuestion
// payload loaded from a session transcript arrives with a non-array `questions`
// or a question missing its `options` array. Rendering must degrade gracefully
// instead of throwing "TypeError: e.map is not a function".

test('renders without throwing when questions is a non-array value', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        // Malformed: object instead of an array
        questions: { 0: { question: 'q?', options: [{ label: 'a' }] } } as never,
        answers: {},
      }),
    );
  });
});

test('renders without throwing when a question is missing options[]', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', header: 'H' } as never],
        answers: { 'Pick one?': 'X' },
      }),
    );
  });
});

test('renders without throwing when options[] contains malformed entries', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', options: [null, 'oops', { label: 'A' }] } as never],
        answers: { 'Pick one?': 'A, Custom' },
      }),
    );
  });
});

test('renders without throwing when a questions entry is null/non-object', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [null, 'oops', { question: 'Ok?', options: [{ label: 'A' }] }] as never,
        answers: {},
      }),
    );
  });
});

test('renders without throwing when an answer is a non-string value', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', options: [{ label: 'A' }] }],
        // Malformed: answer is an object instead of the expected string
        answers: { 'Pick one?': { unexpected: true } } as never,
      }),
    );
  });
});

test('history preserves multiline prompts as phrasing content and toggles the answers', () => {
  const question = 'Pick one?\n**Details**\n' + 'x'.repeat(1024);
  const { getByRole, getByText, queryByText } = render(
    <QuestionAnswerContent questions={[{ question, header: 'Choice', options: [{ label: 'A' }, { label: 'B' }] }]}
      answers={{ [question]: 'A' }} />,
  );
  const toggle = getByRole('button');
  const prompt = getByText((_, element) => element?.textContent === question);
  assert.ok(toggle.contains(prompt));
  assert.equal(toggle.querySelectorAll(':not(span, svg, path)').length, 0);
  assert.ok(prompt.classList.contains('whitespace-pre-wrap'));
  assert.ok(prompt.classList.contains('leading-relaxed'));
  assert.ok(prompt.classList.contains('[overflow-wrap:anywhere]'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(getByText('A') && !queryByText('B'));
  fireEvent.click(prompt);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(getByText('B'));
  fireEvent.click(toggle);
  assert.ok(!queryByText('B'));
});

test('still renders a well-formed question + answer', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionAnswerContent, {
      questions: [{ question: 'Pick one?', header: 'H', options: [{ label: 'A' }, { label: 'B' }] }],
      answers: { 'Pick one?': 'A' },
    }),
  );
  assert.ok(html.includes('Pick one?'));
});

test('an option label containing ", " is kept as one answer', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionAnswerContent, {
      questions: [{ question: 'Pick one?', options: [{ label: 'Yes, always' }, { label: 'No' }] }],
      answers: { 'Pick one?': 'Yes, always' },
    }),
  );
  // Split on ", " would render "Yes" and "always" as two chips, both unmatched
  // by an option and therefore both labelled custom.
  assert.ok(html.includes('Yes, always'));
  assert.ok(!html.includes('(custom)'));
});

test('a multi-select answer with no exact option still splits on ", "', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionAnswerContent, {
      questions: [{ question: 'Pick some?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
      answers: { 'Pick some?': 'A, B' },
    }),
  );
  // Both halves must match an option, so neither is labelled custom and the
  // joined string never survives as a single chip.
  assert.ok(html.includes('>A</span>'));
  assert.ok(html.includes('>B</span>'));
  assert.ok(!html.includes('A, B'));
  assert.ok(!html.includes('(custom)'));
});
