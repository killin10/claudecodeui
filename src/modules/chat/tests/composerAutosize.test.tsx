import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { PromptInputTextarea } from '@/modules/chat/composer/PromptInput';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';

const DRAFT = 'first\nsecond\nthird';
const observers = new Map<Element, () => void>();

function Composer({ session = 'A', mounted = true, active = true }: {
  session?: string; mounted?: boolean; active?: boolean;
}) {
  const {
    input, textareaRef, inputHighlightRef, isTextareaExpanded, handleInputChange, handleTextareaInput, handleClearInput,
  } = useChatComposerState({
    isActive: active, selectedProject: null,
    selectedSession: { id: session }, currentSessionId: session,
    provider: 'claude', permissionMode: 'default', cyclePermissionMode() {},
    resolvePermissionModeForProvider: () => 'default',
    currentProviderModel: 'test', currentProviderEffort: 'medium', isLoading: false,
    canAbortSession: false, tokenBudget: null, sendMessage() {}, scrollToBottom() {},
    addMessage() {}, setIsUserScrolledUp() {}, setPendingPermissionRequests() {},
  });

  return mounted && <>
    <div ref={inputHighlightRef} data-testid="overlay" />
    <PromptInputTextarea ref={textareaRef} value={input} data-expanded={isTextareaExpanded}
      onChange={handleInputChange} onInput={handleTextareaInput} />
    <button onClick={handleClearInput}>Clear</button>
  </>;
}

beforeEach(() => {
  resetChatDrafts();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  // jsdom has no layout. Deliver size changes explicitly, including height-only notifications.
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      observers.set(target, () => this.callback([
        { target, contentRect: { width: target.clientWidth } } as ResizeObserverEntry,
      ], this));
    }
    unobserve(target: Element) { observers.delete(target); }
    disconnect() { observers.clear(); }
  });
  writeDraftText('A', DRAFT);
});

afterEach(() => {
  resetChatDrafts();
  observers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function layout(width: number, height: number) {
  const size = { width, height };
  vi.spyOn(HTMLTextAreaElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.width);
  vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => size.height);
  return size;
}

const textarea = () => screen.getByRole<HTMLTextAreaElement>('textbox');

async function notifyResize() {
  await act(async () => {
    observers.get(textarea())?.();
    await new Promise(requestAnimationFrame);
  });
}

test.each([[0, 0], [0, 88], [420, 0]])('unmeasurable draft (%i × %i) waits for layout', async (width, height) => {
  const size = layout(width, height);
  render(<Composer />);
  await notifyResize();
  assert.equal(textarea().style.height, '');
  Object.assign(size, { width: 420, height: 88 });
  await notifyResize();
  assert.equal(textarea().style.height, '88px');
  assert.equal(textarea().dataset.expanded, 'true');
});

test('returning to a multiline draft while hidden preserves the old height until visible', async () => {
  const size = layout(420, 88);
  writeDraftText('B', 'short');
  const view = render(<Composer />);
  await notifyResize();
  assert.equal(textarea().style.height, '88px');
  size.height = 40;
  view.rerender(<Composer session="B" />);
  assert.equal(textarea().style.height, '40px');
  Object.assign(size, { width: 0, height: 0 });
  await notifyResize();
  view.rerender(<Composer />);
  assert.equal(textarea().value, DRAFT);
  assert.equal(textarea().style.height, '40px');
  Object.assign(size, { width: 420, height: 88 });
  await notifyResize();
  assert.equal(textarea().style.height, '88px');
});

test('identical drafts are remeasured on session change and tab activation without waiting for an observer', () => {
  writeDraftText('B', DRAFT);
  const size = layout(420, 88);
  const view = render(<Composer />);
  size.height = 112;
  view.rerender(<Composer session="B" />);
  assert.equal(textarea().style.height, '112px');
  view.rerender(<Composer session="B" active={false} />);
  size.height = 136;
  view.rerender(<Composer session="B" />);
  assert.equal(textarea().style.height, '136px');
});

test('an unchanged draft is measured on remount and observers follow the node', () => {
  layout(420, 88);
  const view = render(<Composer />);
  const previous = textarea();
  view.rerender(<Composer mounted={false} />);
  assert.ok(!observers.has(previous));
  view.rerender(<Composer />);
  assert.notEqual(textarea(), previous);
  assert.equal(textarea().style.height, '88px');
  assert.ok(observers.has(textarea()));
  view.unmount();
  assert.equal(observers.size, 0);
});

test('rewrapping syncs the overlay; height-only notifications do not resize again', async () => {
  const size = layout(420, 88);
  render(<Composer />);
  await notifyResize();
  Object.assign(size, { width: 210, height: 160 });
  textarea().scrollTop = 24;
  await notifyResize();
  assert.equal(textarea().style.height, '160px');
  assert.equal(screen.getByTestId('overlay').scrollTop, 24);
  size.height = 200;
  await notifyResize();
  assert.equal(textarea().style.height, '160px');
});

test('clearing collapses to one row and the same draft can expand again', () => {
  layout(420, 88);
  render(<Composer />);
  fireEvent.click(screen.getByRole('button'));
  assert.equal(textarea().value, '');
  assert.equal(textarea().rows, 1);
  assert.equal(textarea().style.height, 'auto');
  assert.equal(textarea().dataset.expanded, 'false');
  act(() => writeDraftText('A', DRAFT));
  assert.equal(textarea().style.height, '88px');
});
