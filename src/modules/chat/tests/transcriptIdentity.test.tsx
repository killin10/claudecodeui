import { fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { TranscriptExportDocument } from '@/modules/chat/export/TranscriptExportDocument';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';

const user: ChatMessage = { type: 'user', content: 'Review this', timestamp: 1 };
const reply: ChatMessage = { type: 'assistant', content: 'Reviewed.', model: 'gpt-6.3-astra', timestamp: 60000 };
const thinking: ChatMessage = { type: 'assistant', content: 'Hidden reasoning', isThinking: true, timestamp: 2 };
const tool = (timestamp: number, toolName = 'Read'): ChatMessage => ({
  type: 'assistant', timestamp, isToolUse: true, toolName, toolId: String(timestamp),
  toolInput: { file_path: `/file-${timestamp}.ts` },
});
const group = [tool(30000), tool(40000)];
const noop = () => undefined;

function renderPane(messages: ChatMessage[], author?: string, showThinking = false, messageAction?: ChatHostExtension['messageAction']) {
  return render(
    <UiPreferencesProvider>
      <ChatHostExtensionContext.Provider value={{ assistantAuthorLabel: author, messageAction }}>
        <ChatMessagesPane
          renderHostEvent={(message) => message.content} onOpenQuoteSource={noop}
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

function renderExport(messages: ChatMessage[]) {
  return render(<TranscriptExportDocument messages={messages} createDiff={() => []} provider="opencode" />);
}

const clock = (timestamp: number) => new Date(timestamp).toLocaleTimeString(undefined, { hourCycle: 'h23' });

test('reply timestamps use a 00–23 clock even at midnight', () => {
  const midnight = new Date(2026, 0, 1, 0, 5).getTime();
  const afternoon = new Date(2026, 0, 1, 14, 35).getTime();
  const view = renderPane([{ ...reply, timestamp: midnight }, { ...reply, timestamp: afternoon }]);
  expect(view.getByText('00:05:00')).toBeTruthy();
  expect(view.getByText('14:35:00')).toBeTruthy();
});

function expectReplyTime(ui: ReturnType<typeof render>, timestamp: number) {
  const time = ui.getByText(clock(timestamp));
  expect(time.parentElement?.textContent).toContain('gpt-6.3-astra');
  expect(time.closest('.chat-message')?.getAttribute('data-message-timestamp')).toBe(String(timestamp));
}

test.each([
  { view: 'chat with reasoning', show: (messages: ChatMessage[]) => renderPane(messages, undefined, true) },
  { view: 'export', show: renderExport },
])('$view keeps each reply time after reasoning and grouped tools', ({ show }) => {
  const ui = show([thinking, ...group, reply, { ...reply, content: 'Details.', timestamp: 80000 }]);
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expect(ui.queryByText(clock(2))).toBeNull();
  expectReplyTime(ui, 60000);
  expectReplyTime(ui, 80000);
});

test.each([
  { view: 'chat', show: renderPane },
  { view: 'export', show: renderExport },
])('$view renders OpenCode receipts without a copy bar or stealing the reply header', ({ show }) => {
  const notifications = normalizedToChatMessages(['Shell · completed · exit 143', 'Subagent review · completed'].map((summary, i) => ({
    id: String(i), sessionId: 'test', provider: 'opencode', kind: 'task_notification',
    timestamp: new Date(10000 + i).toISOString(), summary, status: i ? 'completed' : 'failed',
  })));
  const ui = show([user, ...notifications, reply]);
  for (const notification of notifications) {
    const row = ui.getByText(notification.content!).closest('.chat-message');
    expect(row?.textContent).toBe(notification.content);
    expect(row?.querySelector('button')).toBeNull();
  }
  expect(ui.getByText('Reviewed.').closest('.chat-message')?.textContent).toContain('OpenCode');
  expectReplyTime(ui, 60000);
});

test.each([
  { view: 'chat', show: renderPane },
  { view: 'export', show: renderExport },
])('$view folds OpenCode Markdown under a single compaction header', ({ show }) => {
  const base = {
    sessionId: 'test', provider: 'opencode', timestamp: new Date(10000).toISOString(), kind: 'text', role: 'assistant',
  } as const;
  const ui = show(normalizedToChatMessages([
    { ...base, id: 'msg_0', compact: { phase: 'done' }, content: 'Context compacted' },
    { ...base, id: 'msg_0:summary', isCompactSummary: true, content: '## Objective\n\n**Details**' },
  ]));
  const row = ui.getByText('Context compacted').closest('.chat-message');
  const details = row?.querySelector('details');
  expect(details?.open).toBe(false);
  expect(details?.querySelector('summary')?.textContent).toBe('full summary');
  expect(details?.querySelector('h2')?.textContent).toBe('Objective');
  expect(details?.querySelector('strong')?.textContent).toBe('Details');
  expect(ui.container.querySelectorAll('.chat-message')).toHaveLength(1);
});

test('a reply directly after visible reasoning keeps its own time', () => {
  const ui = renderPane([thinking, reply], undefined, true);
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expectReplyTime(ui, 60000);
});

test('thinking alone has no orphan footer', () => {
  const ui = renderPane([thinking], undefined, true);
  expect(ui.queryByText(clock(2))).toBeNull();
});

test.each([false, true])('a leading tool group owns only the author, not the reply time (showThinking=%s)', (showThinking) => {
  const ui = renderPane([user, ...group, reply], undefined, showThinking);
  const toggle = ui.getByRole('button', { name: /x2/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toggle.previousElementSibling?.textContent).toBe('OpenCode');
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expectReplyTime(ui, 60000);
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expect(ui.getByText('Reviewed.')).toBeTruthy();
  expect(ui.queryByText(clock(30000))).toBeNull();
  expectReplyTime(ui, 60000);
});

test.each([
  { view: 'chat', show: renderPane },
  { view: 'export', show: renderExport },
])('$view shows time on the reply but not on a leading single tool', ({ show }) => {
  const ui = show([tool(30000), reply]);
  expect(ui.getAllByText('OpenCode')).toHaveLength(1);
  expect(ui.queryByText(clock(30000))).toBeNull();
  expectReplyTime(ui, 60000);
});

test('consecutive errors show their own times', () => {
  const error: ChatMessage = { type: 'error', content: 'Failed', timestamp: 60000 };
  const ui = renderPane([error, { ...error, timestamp: 80000 }]);
  const rows = ui.container.querySelectorAll('.chat-message.error');
  expect(rows[0].textContent).toContain(clock(60000));
  expect(rows[1].textContent).toContain(clock(80000));
});

test('an empty timestamp leaves the model label without a time', () => {
  const ui = renderPane([{ ...reply, timestamp: '' }]);
  expect(ui.getByText('gpt-6.3-astra').nextElementSibling).toBeNull();
});

test('a group after hidden reasoning shows the host author', () => {
  const ui = renderPane([user, thinking, ...group, tool(50000, 'Edit'), reply], 'Host author');
  expect(ui.queryByText('Hidden reasoning')).toBeNull();
  expectReplyTime(ui, 60000);
  expect(ui.getByRole('button', { name: /x2/ }).previousElementSibling?.textContent).toBe('Host author');
  expect(ui.getAllByText('Host author')).toHaveLength(1);
});

test('host cards and replies share the footer action even when a card has no copyable text', () => {
  const card = { ...reply, hostEvent: { id: '7', anchorId: 'card', data: {} } };
  const files = { ...card, content: '', hostEvent: { id: '8', anchorId: 'files', data: {} } };
  const ui = renderPane([user, reply, card, files], undefined, false, () => <button>Save</button>);
  const userAction = ui.getByText(clock(1)).previousElementSibling;
  expect(userAction?.textContent).toBe('Save');
  expect(userAction?.previousElementSibling?.querySelector('button')).toBeTruthy();
  const footers = ui.getAllByText(clock(60000)).map(time => time.parentElement!);
  expect(footers).toHaveLength(3);
  for (const footer of footers) {
    const action = footer.querySelector(':scope > button');
    expect(action?.textContent).toBe('Save');
    expect(action?.nextElementSibling?.textContent).toBe('gpt-6.3-astra');
  }
  expect(footers[2].querySelectorAll('button')).toHaveLength(1);
});

test('archived user turns keep interactive quotes in the host timeline', () => {
  const ui = renderPane([{
    ...user, content: '[Report](/roz#roz-event-12)\n\n> First step',
    hostEvent: { id: '13', anchorId: 'roz-message-13', data: null },
  }]);
  expect(ui.getByText('First step').closest('blockquote')?.getAttribute('role')).toBe('link');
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
  expect(ui.queryByText(clock(30000))).toBeNull();
  expectReplyTime(ui, 60000);
});
