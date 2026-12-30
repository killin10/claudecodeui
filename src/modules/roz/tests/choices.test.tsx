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
    prompt.replace('v1', '\nv1'), prompt.replace('v1', 'v1 '), prompt.replace('- B', '\n  '),
    prompt.replace('- B', '- B\n- C\n- D\n- E\n- F\n- G')]) {
    expect(parseChatChoices(raw), raw).toBeUndefined();
    expect(rozReplyBody(raw)).toBe(raw);
  }
});

it.each([[41, 101], [80, 160]])('preserves %i label and %i description characters without truncation', (labelLength, descriptionLength) => {
  const label = '🌊'.repeat(labelLength);
  const description = '文'.repeat(descriptionLength);
  const raw = prompt.replace('A | Details', label + ' | ' + description);
  expect(parseChatChoices(raw)?.choices.items[0]).toEqual({ id: '1', recommended: true, label, description });
});

it('ignores blank option lines without shifting IDs and accepts spaces on either side of a single pipe', () => {
  const raw = prompt.replace('- [推荐] A | Details\n- B', '\n- [推荐] A|理由\n   \n- B |二\n- C| 三\n- D  |  四\n- E\n- F\n');
  expect(parseChatChoices(raw)?.choices.items).toEqual([
    { id: '1', label: 'A', description: '理由', recommended: true },
    { id: '2', label: 'B', description: '二' },
    { id: '3', label: 'C', description: '三' },
    { id: '4', label: 'D', description: '四' },
    { id: '5', label: 'E' },
    { id: '6', label: 'F' },
  ]);
  expect(rozReplyBody(raw)).toBe('Choose?');
});

it('keeps the entire fence as text for malformed, unsafe or oversized options', () => {
  for (const option of ['B|', 'B |', 'B |   ', '|理由', 'B||理由', 'B|一|二', 'B | link | action', 'B|理由|', '<img>',
    '文'.repeat(81), 'B|' + '文'.repeat(161), 'B\n\t', 'B\n\u2028', 'B\n\ufeff', ' A |duplicate']) {
    const raw = prompt.replace('- B', '- ' + option);
    expect(parseChatChoices(raw), option).toBeUndefined();
    expect(rozReplyBody(raw)).toBe(raw);
  }
  for (const unsafe of ['\t', '\u0000', '\u202e', '\u2028', '\u2029', '<', '>', 'https://x', 'HTTP://x', 'JavaScript:', 'data:', '](']) {
    for (const option of ['B' + unsafe + '|理由', 'B|' + unsafe + '理由']) {
      expect(parseChatChoices(prompt.replace('- B', '- ' + option)), option).toBeUndefined();
    }
  }
});

it('counts blank lines toward the 4096-byte fence limit before filtering them', () => {
  const padding = 4096 - new TextEncoder().encode('\n' + fence + '\n').length;
  const raw = prompt.replace('- B', ' '.repeat(padding) + '\n- B');
  expect(parseChatChoices(raw)?.choices.items).toHaveLength(2);
  expect(parseChatChoices(raw.replace('- B', '\n- B'))).toBeUndefined();
});

it('removes choices before bounding a long quoted question', () => {
  const body = '🌊'.repeat(1600) + 'Which?';
  expect(rozReplyBody(body + '\n' + fence)).toBe(rozReplyBody(body));
});

it('bounds plain answer data and rejects duplicates, extra capabilities and control characters', () => {
  for (const item of [{ label: 'A' }, { id: 'a' }, { label: ' ' }, { label: 'url https://example.test' },
    { id: 'x'.repeat(33) }, { label: 'x'.repeat(81) }, { description: 'x'.repeat(161) }, { description: 'line\nbreak' }, { callback: 'wrong' },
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
  const approve = screen.getByText('Approve and continue') as HTMLButtonElement;
  expect(approve.parentElement).toBe(screen.getByText('Send feedback').parentElement);
  expect(approve.parentElement?.className).toContain('flex-nowrap');
  fireEvent.click(screen.getAllByRole('radio')[0]);
  expect(approve.disabled).toBe(true);
  expect(approve.className).toContain('bg-primary');
  expect(screen.getByText('Send feedback').className).not.toContain('bg-primary');
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Clear selection'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Extra' } });
  fireEvent.click(approve);
  await screen.findByText('offline');
  fireEvent.click(approve);
  await screen.findByText('Extra');
  expect(screen.getAllByText('Approved')).toHaveLength(2);
  expect(screen.queryByText('Needs your reply')).toBeNull();
  expect(command.mock.calls[0]).toEqual(['t', { revision: 3, questionId: 'q', action: 'approve_draft', approve: true, body: 'Extra', requestId: expect.any(String) }]);
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
  expect(screen.queryByRole('radio')).toBeNull();
});

it('keeps draft approval primary even without options and quotes without submitting', () => {
  const reply = vi.fn();
  const command = vi.spyOn(api.roz, 'taskCommand');
  const row = { ...event, form: { ...event.form!, choices: undefined } };
  render(<MemoryRouter><RozTaskEventCard event={row} onReply={reply} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: 'Approve and continue' }).className).toContain('bg-primary');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Edit this' } });
  fireEvent.click(screen.getByRole('button', { name: 'Quote to discuss' }));
  expect(reply).toHaveBeenCalledWith(9, 'Draft');
  expect(command).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('Edit this')).toBeTruthy();
});

it.each(['single', 'multiple'] as const)('lights up %s task submission with a selection or text alone', async mode => {
  const command = vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({}));
  const form = { ...event.form!, purpose: 'clarify' as const, choices: { ...choices, mode } };
  render(<MemoryRouter><RozTaskEventCard event={{ ...event, form }} onReply={vi.fn()} /></MemoryRouter>);
  const send = screen.getByRole('button', { name: 'Submit reply' }) as HTMLButtonElement;
  const note = screen.getByRole('textbox', { name: 'Additional details (optional)' });
  expect(send.disabled).toBe(true);
  expect(screen.getByText('Quote to discuss').className).not.toContain('bg-amber');
  fireEvent.click(screen.getAllByRole(mode === 'single' ? 'radio' : 'checkbox')[0]);
  expect(send.disabled).toBe(false);
  expect(send.classList.contains('bg-primary')).toBe(true);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Clear selection'));
  fireEvent.change(note, { target: { value: '  ' } });
  expect(send.disabled).toBe(true);
  fireEvent.change(note, { target: { value: 'Another option' } });
  expect(send.disabled).toBe(false);
  fireEvent.click(send);
  await screen.findByText('Another option');
  expect(command.mock.calls[0][1]).toEqual({ action: 'answer_question', requestId: expect.any(String),
    revision: 3, questionId: 'q', selectedIds: [], text: 'Another option' });
  expect(screen.queryByText('Quote to discuss')).toBeNull();
  expect(screen.getByText('Reply to task').className).not.toContain('bg-amber');
});

it('uses only the main composer for a free-text question and keeps its answer visible', () => {
  const reply = vi.fn();
  const card = (row: RozTaskEvent) => <MemoryRouter><RozTaskEventCard event={row} onReply={reply} /></MemoryRouter>;
  const form = { ...event.form!, purpose: 'clarify' as const, choices: undefined };
  const { container, rerender } = render(card({ ...event, form }));
  expect(container.querySelector('textarea,form')).toBeNull();
  expect(screen.queryByText('Send reply')).toBeNull();
  const button = screen.getByRole('button', { name: 'Reply to task' });
  expect(button.className).toContain('bg-amber');
  fireEvent.click(button);
  expect(reply).toHaveBeenCalledWith(9, 'Draft');
  rerender(card({ ...event, form: { ...form, choices: { mode: 'single', items: [] } } }));
  expect(container.querySelector('form')).toBeNull();
  rerender(card({ ...event, form: undefined, interaction: { status: 'answered', body: 'From chat' } }));
  expect(screen.getByText('From chat')).toBeTruthy();
  expect(screen.getByText('Reply to task').className).not.toContain('bg-amber');
});

it('switches the whole card after submission, preserving choice order, plain text and server precedence', async () => {
  vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({}));
  const renderCard = (row: RozTaskEvent) => <MemoryRouter><RozTaskEventCard event={row} onReply={vi.fn()} /></MemoryRouter>;
  const { container, rerender } = render(renderCard({
    ...event, form: { ...event.form!, choices: { ...choices, mode: 'multiple' } },
  }));
  expect(screen.getByText('Needs your reply').className).toContain('amber');
  expect(container.firstElementChild?.className).toContain('border-s-amber');
  expect(screen.getByText('Quote to discuss').className).toContain('border-border');
  expect(screen.queryByText('Reply to task')).toBeNull();
  const boxes = screen.getAllByRole('checkbox');
  fireEvent.click(boxes[1]);
  fireEvent.click(boxes[0]);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  <img src=x>  ' } });
  fireEvent.click(screen.getByText('Send feedback'));
  await screen.findByText('A、B <img src=x>');
  expect(container.querySelector('img, form')).toBeNull();
  expect(screen.getAllByText('Replied')).toHaveLength(2);
  expect(container.innerHTML).not.toContain('amber');
  expect(screen.getByText('Reply to task')).toBeTruthy();
  rerender(renderCard({ ...event, form: undefined, answered: true, interaction: { status: 'answered', body: 'Server reply' } }));
  expect(screen.getByText('Server reply')).toBeTruthy();
  expect(screen.queryByText(/img src/)).toBeNull();
  rerender(renderCard({ ...event, id: 10 }));
  expect(screen.getByText('Needs your reply')).toBeTruthy();
});

it('folds long plain text, and falls back to the old boolean when no reply was stored', () => {
  const body = 'a'.repeat(600) + 'tail';
  const card = (row: RozTaskEvent) => <MemoryRouter><RozTaskEventCard event={row} /></MemoryRouter>;
  const { rerender } = render(card({ ...event, form: undefined, interaction: { status: 'approved', body } }));
  const expand = screen.getByRole('button', { name: 'Show full text' });
  expect(expand.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(expand);
  expect(screen.getByText(body)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
  rerender(card({ ...event, form: undefined, answered: true }));
  expect(screen.getAllByText('Replied')).toHaveLength(2);
  expect(screen.queryByText(/tail/)).toBeNull();
});

it('keeps unsent text separate from a question cancelled elsewhere', () => {
  const card = (row: RozTaskEvent) => <MemoryRouter><RozTaskEventCard event={row} /></MemoryRouter>;
  const { rerender } = render(card(event));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsent draft' } });
  rerender(card({ ...event, form: undefined, interaction: { status: 'cancelled' } }));
  expect(screen.getByRole('alert').textContent).toContain('Unsent draft');
  expect(screen.queryByText('Replied')).toBeNull();
});

it.each([['rejected', 'Rejected'], ['expired', 'Expired'], ['cancelled', 'Cancelled'], ['verified', 'Verified']] as const)(
  'does not prompt again for a %s question', (status, label) => {
    const { container } = render(<MemoryRouter><RozTaskEventCard event={{ ...event, interaction: { status } }} /></MemoryRouter>);
    expect(screen.getAllByText(label)).toHaveLength(2);
    expect(container.querySelector('form')).toBeNull();
    expect(container.innerHTML).not.toContain('amber');
  },
);

it.each(['single', 'multiple'] as const)('sends %s feedback without an approval and keeps a conflict copy', async mode => {
  const command = vi.spyOn(api.roz, 'taskCommand').mockResolvedValue(Response.json({ error: 'stale' }, { status: 409 }));
  const form = { ...event.form!, choices: { ...choices, mode } };
  const refresh = vi.fn();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><RozTaskEventCard event={{ ...event, form }} onRefresh={refresh} /></MemoryRouter>);
  fireEvent.click(screen.getAllByRole(mode === 'single' ? 'radio' : 'checkbox')[1]);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '通过' } });
  fireEvent.click(screen.getByText('Send feedback'));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(command.mock.calls[0][1]).toEqual({ action: 'answer_question', requestId: expect.any(String), revision: 3,
    questionId: 'q', selectedIds: ['b'], text: '通过' });
  expect(screen.getByText(/通过/)).toBeTruthy();
  expect(screen.queryByText('Approve and continue')).toBeNull();
});
