import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { RozTaskEventCard } from '@/modules/roz/RozTaskEventCard';
import { api } from '@/shared/api';
import { parseChatChoices, parseRozChoices, rozReplyBody, type RozTaskEvent } from '@shared/roz';

const fence = '```roz-choices\nv1 single\n- [推荐] A | Details\n- B\n```';
const prompt = 'Choose?\n' + fence;
const choices = parseRozChoices({ mode: 'single', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })!;
const event: RozTaskEvent = { id: 9, task: 't', title: 'Draft', kind: 'question', time: 2, run: 'q', body: 'Choose?', artifacts: [],
  form: { questionId: 'q', revision: 3, purpose: 'draft', choices } };

afterEach(() => vi.restoreAllMocks());

it.each([
  '1. 先确认读者？\n2. 再确认范围？',
  '- 按角色划分？\n- 按场景划分？',
  '### 先讨论哪一项？',
  '先讨论哪一项？\n\n---',
])('keeps the original Markdown before a top-level choice fence: %s', body => {
  for (const mode of ['single', 'multiple']) {
    const parsed = parseChatChoices(body + '\n' + fence.replace('single', mode));
    expect(parsed?.body).toBe(body);
    expect(rozReplyBody((body + '\n\n' + fence.replace('single', mode)).replace(/\n/g, '\r\n') + '  ')).toBe(body);
    expect(parsed?.choices.mode).toBe(mode);
  }
});

it('requires nonempty question content outside quotes and code examples', () => {
  for (const prefix of ['###', '- ', '---', '> Choose?', '```md\nChoose?\n```']) {
    expect(parseChatChoices(prefix + '\n' + fence), prefix).toBeUndefined();
  }
});

it('accepts only one closed, trailing, top-level question fence and bounded plain options', () => {
  expect(parseChatChoices(prompt)?.choices.items[0]).toMatchObject({ recommended: true, label: 'A', description: 'Details' });
  for (const raw of [fence, prompt + '\nextra', prompt.slice(0,-1), prompt.replace('v1', 'v2'), prompt + '\n' + fence,
    '````md\n' + prompt, '> ' + prompt.replace(/\n/g, '\n> '), prompt.replace('- B', '- A'), prompt.replace('- B', '- [推荐] B'),
    prompt.replace('- B', '- <img>'), prompt.replace('- B', '- B | link | action'), prompt.replace('- B', '- ' + '文'.repeat(41))]) {
    expect(parseChatChoices(raw), raw).toBeUndefined();
    expect(rozReplyBody(raw)).toBe(raw);
  }
});

it('removes choices before bounding a long quoted question', () => {
  const body = '🌊'.repeat(1600) + 'Which?';
  expect(rozReplyBody(body + '\n' + fence)).toBe(rozReplyBody(body));
});

it('bounds plain answer data and rejects duplicates, extra capabilities and control characters', () => {
  for (const item of [{ label: 'A' }, { id: 'a' }, { label: ' ' }, { label: 'url https://example.test' },
    { id: 'x'.repeat(33) }, { description: 'x'.repeat(101) }, { description: 'line\nbreak' }, { callback: 'wrong' },
    { recommended: 1 }, { label: 'a'.padEnd(4100) }]) {
    expect(parseRozChoices({ mode: 'multiple', items: [choices.items[0], { ...choices.items[1], ...item }] })).toBeUndefined();
  }
  expect(parseRozChoices({ ...choices, items: [choices.items[0]] })).toBeUndefined();
  expect(parseRozChoices({ ...choices, items: Array.from({ length: 7 }, (_, i) => ({ id: String(i), label: String(i) })) })).toBeUndefined();
});

it('only writable deliveries show equal plain next steps outside the quote and form', () => {
  const onNextStep = vi.fn();
  const delivery = { ...event, kind: 'delivery' as const, form: undefined, nextSteps: ['Continue', 'Compare'] };
  const card = (row: RozTaskEvent, send?: typeof onNextStep) => <MemoryRouter>
    <RozTaskEventCard event={row} onNextStep={send} onReply={vi.fn()} />
  </MemoryRouter>;
  const { container, rerender } = render(card(delivery, onNextStep));
  const button = screen.getByRole('button', { name: 'Quote and send: Continue' });
  expect(button.closest('[data-quote-ignore]')).toBeTruthy();
  expect(button.className).toBe(screen.getByText('Compare').className);
  expect(container.querySelector('textarea,input,form')).toBeNull();
  expect(button.compareDocumentPosition(container.querySelector('.roz-card-controls')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(button);
  expect(onNextStep).toHaveBeenCalledWith('Continue');
  for (const row of [{ ...delivery, nextSteps: [] }, { ...delivery, deleted: 1 }, { ...event, nextSteps: ['Continue'] }]) {
    rerender(card(row, onNextStep));
    expect(screen.queryByText('Next steps (optional)')).toBeNull();
  }
  rerender(card(delivery));
  expect(screen.queryByText('Continue')).toBeNull();
});

it('requires a separate submit for task radio choices, then retries the same approval with its note', async () => {
  const command = vi.spyOn(api.roz, 'taskCommand').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(Response.json({}));
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><RozTaskEventCard event={event} /></MemoryRouter>);
  const approve = screen.getByText('Approve draft') as HTMLButtonElement;
  expect(approve.parentElement).toBe(screen.getByText('Send feedback').parentElement);
  expect(approve.parentElement?.className).toContain('flex-nowrap');
  fireEvent.click(screen.getAllByRole('radio')[0]);
  expect(approve.disabled).toBe(true);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Clear selection'));
  fireEvent.change(screen.getByLabelText('Additional details'), { target: { value: 'Extra' } });
  fireEvent.click(approve);
  await screen.findByText('offline');
  fireEvent.click(approve);
  await screen.findByText('Replied');
  expect(command.mock.calls[0]).toEqual(['t', { revision: 3, questionId: 'q', action: 'approve_draft', approve: true, body: 'Extra', requestId: expect.any(String) }]);
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
  expect(screen.queryByRole('radio')).toBeNull();
});

it.each(['single', 'multiple'] as const)('sends %s feedback without an approval and keeps a conflict copy', async mode => {
  const command = vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({ error: 'stale' }, { status: 409 }));
  const form = { ...event.form!, choices: { ...choices, mode } };
  const refresh = vi.fn();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><RozTaskEventCard event={{ ...event, form }} onRefresh={refresh} /></MemoryRouter>);
  fireEvent.click(screen.getAllByRole(mode === 'single' ? 'radio' : 'checkbox')[1]);
  fireEvent.change(screen.getByLabelText('Additional details'), { target: { value: '通过' } });
  fireEvent.click(screen.getByText('Send feedback'));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(command.mock.calls[0][1]).toEqual({ action: 'answer_question', requestId: expect.any(String), revision: 3,
    questionId: 'q', selectedIds: ['b'], text: '通过' });
  expect(screen.getByText(/通过/)).toBeTruthy();
  expect(screen.queryByText('Approve draft')).toBeNull();
});
