import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { FormInfo } from '@opencode/client';

import { isOpenCodeFormPermissionRequest } from '@/modules/chat/utils/providerPermissionPolicy';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import type { PendingPermissionRequest } from '@/shared/types';
import '@/modules/i18n';

const form: FormInfo = { id: 'frm_native', sessionID: 'ses_test', title: 'Configure', fields: [
  { type: 'boolean', key: 'enabled', title: 'Enabled', default: false },
  { type: 'integer', key: 'count', title: 'Count', required: true, minimum: 1, maximum: 5, when: [{ key: 'enabled', op: 'eq', value: true }] },
  { type: 'string', key: 'color', title: 'Color', options: [{ value: 'red', label: 'Red' }], custom: false, default: 'red' },
] };

const choices: FormInfo = { ...form, title: 'Questions', fields: [
  { type: 'string', key: 'color', title: 'Color', custom: false, default: 'r', options: [
    { value: 'r', label: 'Red' }, { value: 'b', label: 'Blue', description: 'Deep ocean blue' },
  ] },
  { type: 'multiselect', key: 'sizes', title: 'Sizes', custom: true, options: [{ value: 'l', label: 'Large, wide' }] },
] };

test('choice-only forms use the question keyboard and send native values, keeping custom text on retry', () => {
  const onDecision = vi.fn();
  const banner = (validationError?: string) => <PermissionRequestsBanner pendingPermissionRequests={[{
    requestId: 'frm', toolName: 'AskUserQuestion', input: { form: choices },
    context: { answerFormat: 'label-lists', waitForResolution: true, validationError },
  }]} providerLabel="OpenCode" handlePermissionDecision={onDecision} handleGrantToolPermission={() => ({ success: false })} />;
  const view = render(banner());
  const options = view.getByRole('radiogroup');
  expect(view.getByText('Deep ocean blue')).toBeTruthy();
  expect(view.getByText('Red').closest('button')?.getAttribute('aria-pressed')).toBe('true');
  expect(view.queryByText('Other...')).toBeNull();
  fireEvent.keyDown(options, { key: '2' });
  fireEvent.keyDown(options, { key: 'Enter' });
  const sizes = view.getByRole('group', { name: 'Sizes' });
  fireEvent.keyDown(sizes, { key: '1' });
  fireEvent.keyDown(sizes, { key: '0' });
  const editor = view.getByRole('textbox');
  // Typed text matching a label must not be mapped to the option value.
  fireEvent.change(editor, { target: { value: 'Large, wide' } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  fireEvent.keyDown(sizes, { key: 'Enter' });
  expect(onDecision).toHaveBeenCalledTimes(1);
  expect(onDecision).toHaveBeenCalledWith('frm', { allow: true, updatedInput: { answer: { color: 'b', sizes: ['l', 'Large, wide'] } } });
  expect(view.getByText('Submit').closest('button')?.disabled).toBe(true);
  view.rerender(banner('Try again'));
  expect(view.getByRole('alert').classList.contains('text-destructive')).toBe(true);
  expect(view.getByRole('alert').textContent).toBe('Try again');
  expect((view.getByRole('textbox') as HTMLInputElement).value).toBe('Large, wide');
  fireEvent.click(view.getByText('Submit'));
  expect(onDecision.mock.calls[1]).toEqual(onDecision.mock.calls[0]);
  view.rerender(banner('Try again'));
  expect(view.getByText('Submit').closest('button')?.disabled).toBe(false);
});

test.each([
  { when: [{ key: 'a', op: 'eq', value: 'r' }] }, { hidden: true }, { format: 'uri' }, { pattern: '.*' },
  { minLength: 0 }, { maxLength: 5 }, { type: 'multiselect', minItems: 0 }, { type: 'multiselect', maxItems: 2 },
  { options: [] }, { type: 'external' }, { type: 'number' }, { type: 'integer' }, { type: 'boolean' },
])('a structured field keeps the full form: %j', (constraint) => {
  const fields = [choices.fields[0], { ...choices.fields[0], key: 'extra', ...constraint }];
  expect(isOpenCodeFormPermissionRequest({ input: { form: { ...choices, fields } } })).toBe(true);
});

test('mixed form field descriptions preserve line breaks and wrap long tokens', () => {
  const description = 'Check this:\n' + 'x'.repeat(512);
  const input = { ...form, fields: [{ ...form.fields[0], description }] };
  const view = render(<PermissionRequestsBanner pendingPermissionRequests={[{ requestId: 'frm', toolName: 'AskUserQuestion',
    input: { form: input } }]} providerLabel="OpenCode" handlePermissionDecision={vi.fn()}
    handleGrantToolPermission={() => ({ success: false })} />);
  const prompt = view.getByText((_, element) => element?.textContent === description);
  expect(prompt.className).toContain('whitespace-pre-wrap');
  expect(prompt.className).toContain('[overflow-wrap:anywhere]');
  expect(prompt.className).toContain('leading-relaxed');
});

test('mixed forms expose full radio cards and a separate custom answer without filtering', () => {
  const onDecision = vi.fn();
  const input = { ...form, title: 'Questions', fields: [...form.fields, {
    type: 'string', key: 'style', title: 'Style', custom: true, required: true,
    options: [{ value: 's', label: 'Simple', description: 'Full explanation' }],
  }] };
  const view = render(<PermissionRequestsBanner pendingPermissionRequests={[{ requestId: 'frm', toolName: 'AskUserQuestion',
    input: { form: input }, context: { waitForResolution: true } }]} providerLabel="OpenCode"
    handlePermissionDecision={onDecision} handleGrantToolPermission={() => ({ success: false })} />);
  expect(view.container.querySelector('datalist, input[list]')).toBeNull();
  expect(view.getByText('OpenCode needs your input')).toBeTruthy();
  expect(view.queryByText('OpenCode: Questions')).toBeNull();
  expect((view.getByRole('radio', { name: 'Red' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(view.getByText('Full explanation'));
  const radio = view.getByRole('radio', { name: /Simple/ }) as HTMLInputElement;
  expect(radio.checked).toBe(true);
  const editor = view.getByRole('textbox', { name: 'Style' });
  fireEvent.change(editor, { target: { value: 'simple custom' } });
  expect(radio.checked).toBe(false);
  fireEvent.click(view.getByRole('button', { name: 'Submit' }));
  expect(onDecision).toHaveBeenCalledWith('frm', { allow: true, updatedInput: { answer: { color: 'red', enabled: false, style: 'simple custom' } } });
  expect((view.getByRole('button', { name: 'Submit' }) as HTMLButtonElement).disabled).toBe(true);
});

test('native form respects defaults/conditions and keeps answers after a server validation error', () => {
  const onDecision = vi.fn();
  const request: PendingPermissionRequest = { requestId: 'frm_native', toolName: 'AskUserQuestion', input: { form }, context: { waitForResolution: true } };
  const banner = (pending: PendingPermissionRequest) => <PermissionRequestsBanner pendingPermissionRequests={[pending]} providerLabel="OpenCode"
    handlePermissionDecision={onDecision} handleGrantToolPermission={() => ({ success: false })} />;
  const view = render(banner(request));
  expect(view.queryByRole('spinbutton')).toBeNull();
  fireEvent.change(view.getByLabelText('Enabled'), { target: { value: 'true' } });
  const number = view.getByRole('spinbutton');
  expect(number.getAttribute('min')).toBe('1');
  expect(number.getAttribute('max')).toBe('5');
  expect(number.getAttribute('step')).toBe('1');
  fireEvent.change(number, { target: { value: '3' } });
  fireEvent.click(view.getByRole('button', { name: 'Submit' }));
  expect(onDecision).toHaveBeenLastCalledWith('frm_native', { allow: true, updatedInput: { answer: { enabled: true, count: 3, color: 'red' } } });
  view.rerender(banner({ ...request, context: { waitForResolution: true, validationError: 'Try again' } }));
  expect(view.getByRole('alert').textContent).toBe('Try again');
  expect((view.getByRole('spinbutton') as HTMLInputElement).value).toBe('3');
  fireEvent.change(view.getByLabelText('Enabled'), { target: { value: 'false' } });
  fireEvent.click(view.getByRole('button', { name: 'Submit' }));
  expect(onDecision).toHaveBeenLastCalledWith('frm_native', { allow: true, updatedInput: { answer: { enabled: false, color: 'red' } } });
});

test('native multiselect sends values without splitting labels and external URLs require acknowledgement', () => {
  const onDecision = vi.fn();
  const input: FormInfo = { ...form, fields: [
    { key: 'sizes', title: 'Sizes', type: 'multiselect', options: [{ value: 'large', label: 'Large, wide' }], custom: false },
    { key: 'signIn', title: 'Sign in', type: 'external', url: 'https://example.com/auth' },
  ] };
  const view = render(<PermissionRequestsBanner pendingPermissionRequests={[{ requestId: 'frm', toolName: 'AskUserQuestion', input: { form: input } }]}
    handlePermissionDecision={onDecision} handleGrantToolPermission={() => ({ success: false })} />);
  fireEvent.click(view.getByLabelText('Large, wide'));
  expect(view.getByRole('link').getAttribute('rel')).toBe('noopener noreferrer');
  fireEvent.click(view.getByLabelText('Continue'));
  fireEvent.click(view.getByRole('button', { name: 'Submit' }));
  expect(onDecision).toHaveBeenCalledWith('frm', { allow: true, updatedInput: { answer: { sizes: ['large'], signIn: true } } });
});

test('custom multiselect values preserve newlines while editing and submit separate values', () => {
  const onDecision = vi.fn();
  const input: FormInfo = { ...form, fields: [
    { key: 'tags', title: 'Tags', type: 'multiselect', options: [], custom: true },
  ] };
  const view = render(<PermissionRequestsBanner pendingPermissionRequests={[{ requestId: 'frm', toolName: 'AskUserQuestion', input: { form: input } }]}
    handlePermissionDecision={onDecision} handleGrantToolPermission={() => ({ success: false })} />);
  const editor = view.getByLabelText('Tags: additional values') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: 'first\n' } });
  expect(editor.value).toBe('first\n');
  fireEvent.change(editor, { target: { value: `${editor.value}second` } });
  fireEvent.click(view.getByRole('button', { name: 'Submit' }));
  expect(onDecision).toHaveBeenCalledWith('frm', { allow: true, updatedInput: { answer: { tags: ['first', 'second'] } } });
});
