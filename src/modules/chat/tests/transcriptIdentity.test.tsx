import { fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { TranscriptExportDocument } from '@/modules/chat/export/TranscriptExportDocument';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

const user: ChatMessage = { type: 'user', content: 'Review this', timestamp: 1 };
const reply: ChatMessage = { type: 'assistant', content: 'Reviewed.', timestamp: 6 };
const thinking: ChatMessage = { type: 'assistant', content: 'Hidden reasoning', isThinking: true, timestamp: 2 };
const tool = (timestamp: number, toolName = 'Read'): ChatMessage => ({
  type: 'assistant', timestamp, isToolUse: true, toolName, toolId: String(timestamp),
  toolInput: { file_path: `/file-${timestamp}.ts` },
});
const group = [tool(3), tool(4)];
const noop = () => undefined;

function renderPane(messages: ChatMessage[], author?: string, showThinking = false) {
  return render(
    <UiPreferencesProvider>
      <ChatHostExtensionContext.Provider value={{ assistantAuthorLabel: author }}>
        <ChatMessagesPane
          renderHostEvent={(message) => message.content}
          readOnly provider="opencode" selectedSession={{ id: 'test' }} currentSessionId="test"
          scrollContainerRef={createRef<HTMLDivElement>()} onWheel={noop} onTouchMove={noop}
          chatMessages={messages} visibleMessages={messages} sessionMessagesCount={messages.length}
          visibleMessageCount={messages.length} totalMessages={messages.length} showThinking={showThinking}
          isLoadingSessionMessages={false} isLoadingMoreMessages={false} hasMoreMessages={false}
          allMessagesLoaded loadEarlierMessages={noop} loadAllMessages={noop} isLoadingAllMessages={false}
          loadAllJustFinished={false} showLoadAllOverlay={false} createDiff={() => []}
        />
      </ChatHostExtensionContext.Provider>
    </UiPreferencesProvider>,
  );
}

test.each([{ tools: [] }, { tools: group }])('visible reasoning defers the turn time to the reply even across grouped tools %#', ({ tools }) => {
  const body = { ...reply, model: 'claude-opus-5', timestamp: 60000 };
  const ui = renderPane([user, thinking, ...tools, body, { ...thinking, timestamp: 70000 }, { ...reply, timestamp: 80000 }], undefined, true);
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  const rows = ui.container.querySelectorAll('.chat-message.assistant');
  expect(rows[0].textContent).not.toContain(new Date(2).toLocaleTimeString());
  const label = ui.getByTitle('Answered by claude-opus-5');
  expect(label.parentElement?.textContent).toContain(new Date(60000).toLocaleTimeString());
  expect(ui.queryByText(new Date(80000).toLocaleTimeString())).toBeNull();
});

test('thinking alone has no orphan footer, and export keeps time with the answer', () => {
  const ui = renderPane([thinking], undefined, true);
  expect(ui.queryByText(new Date(2).toLocaleTimeString())).toBeNull();
  ui.unmount();
  const doc = render(<TranscriptExportDocument messages={[thinking, { ...reply, timestamp: 60000 }]} createDiff={() => []} provider="pi" />);
  expect(doc.queryByText(new Date(2).toLocaleTimeString())).toBeNull();
  expect(doc.getByText(new Date(60000).toLocaleTimeString())).toBeTruthy();
});

test('the leading tool group owns the only author above its toggle, even when expanded', () => {
  const ui = renderPane([user, ...group, tool(5, 'Edit'), reply]);
  const toggle = ui.getByRole('button', { name: /x2/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toggle.previousElementSibling?.textContent).toBe('OpenCode');
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expect(ui.getByText('Reviewed.')).toBeTruthy();
});

test('a group after hidden reasoning shows the host author', () => {
  const ui = renderPane([user, thinking, ...group, reply], 'Host author');
  expect(ui.queryByText('Hidden reasoning')).toBeNull();
  expect(ui.getByRole('button', { name: /x2/ }).previousElementSibling?.textContent).toBe('Host author');
  expect(ui.getAllByText('Host author')).toHaveLength(1);
});

test('a synthetic host event keeps its own label and icon without claiming the following group', () => {
  const event = { ...reply, timestamp: 2, content: 'Notice', hostEvent: {
    id: 'event', anchorId: 'note', authorLabel: 'Event author', data: null,
  } };
  const ui = renderPane([user, event, ...group, reply], 'Host author');
  expect(ui.getByText('Event author').closest('section')?.querySelector('svg.lucide-bot')).toBeTruthy();
  expect(ui.getAllByText('Host author')).toHaveLength(1);
});

test.each<Partial<ChatMessage>>([
  thinking, { compact: { phase: 'done' } }, { contextCleared: true }, { isTaskNotification: true }, { type: 'system' },
])('a non-author row %j cannot consume the next reply header', (row) => {
  const ui = renderPane([user, { type: 'assistant', timestamp: 2, ...row }, reply, { ...thinking, timestamp: 7 }, ...group]);
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expect(ui.getByText('Reviewed.').closest('.chat-message')?.textContent).toContain('OpenCode');
});

test('export expands tool details without moving or duplicating the group header', () => {
  const ui = render(<TranscriptExportDocument messages={[user, ...group, reply]} createDiff={() => []} provider="pi" />);
  expect(ui.container.querySelectorAll('.chat-message.tool .chat-message')).toHaveLength(2);
  expect(ui.getByRole('button', { name: /x2/ }).previousElementSibling?.textContent).toBe('Pi');
  expect(ui.getAllByText('Pi')).toHaveLength(1);
});
