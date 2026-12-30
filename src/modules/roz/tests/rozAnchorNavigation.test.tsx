import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContext, useState } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { rozTurnKey, type Followup, type FollowupSource, type RozThreadDetail } from '@shared/roz';
import { ChatHostExtensionContext, ChatInterface } from '@/modules/chat';
import { RozPage } from '@/modules/roz/RozPage';
import { useRozSession } from '@/modules/roz/hooks/useRozSession';
import { api } from '@/shared/api';
import { resetChatDrafts } from '@/shared/chatDrafts';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { SessionProtectionProvider, useSessionProtectionActions } from '@/shared/context/SessionProtectionContext';

vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
const listeners = new Set<(event: { kind: string }) => void>();
const subscribe = (listener: (event: { kind: string }) => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe, isConnected: true }),
  useOptionalWebSocket: () => ({ subscribe, isConnected: true }),
}));
vi.mock('@/modules/shell', () => ({}));
vi.mock('@/modules/task-master', () => ({ useTasksSettings: () => ({ tasksEnabled: false }) }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}), usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/roz/RozTasksView', () => ({ RozTasksView: () => null }));
vi.mock('@/modules/roz/RozSettings', () => ({ RozSettings: () => null }));

const send = vi.fn();
const start = Date.UTC(2026, 0, 1);
const session = () => Response.json({
  sessionId: 'main', execution: { provider: 'claude', model: 'default', permissionMode: 'default' },
  details: { project: { projectId: 'p', displayName: 'test', path: '/test', fullPath: '/test' } },
});
const messages = Array.from({ length: 40 }, (_, index) => ({
  id: `m${index}`, kind: 'text', role: 'user', content: `turn ${index}`, provider: 'claude',
  sessionId: 'main', timestamp: new Date(start + index * 1000).toISOString(),
}));
const events = [10, 30].map(id => ({
  id, task: `task-${id}`, title: `Task ${id}`, kind: 'question', body: `Question ${id}`,
  time: start + id * 1000 + 500, run: 'run', artifacts: [],
}));

function AnchorProbe() {
  const host = useContext(ChatHostExtensionContext);
  return <output data-testid="anchor">{host?.activeTimelineAnchorId}</output>;
}

function Workspace({ mobile }: { mobile: boolean }) {
  const { pathname, search, hash } = useLocation();
  const { markSessionProcessing, markSessionIdle } = useSessionProtectionActions();
  const main = pathname === '/roz';
  const roz = useRozSession(main, subscribe);
  // Preserve the workspace tab while the task route keeps the same session mounted.
  const [tab, setTab] = useState('chat');
  return <>
    <button onClick={() => markSessionProcessing('main')}>Start response</button>
    <button onClick={() => markSessionIdle('main')}>Finish response</button>
    <Link to="/roz#roz-event-41">Open question</Link>
    <Link to="/roz/tasks/task-30">Leave</Link>
    <Link to="/roz">Return</Link>
    <Link to="/roz#roz-event-30">Recent</Link>
    <Link to="/roz#roz-event-10">Older</Link>
    <Link to="/roz#roz-reply-30">Respond</Link>
    <Link to="/roz#roz-event-30" state={{ rozQuote: 'Question 30' }}>Quote</Link>
    <button onClick={() => setTab('files')}>Show files</button>
    <button onClick={() => setTab('chat')}>Show chat</button>
    <output data-testid="route">{tab}{hash}</output>
    <output data-testid="location">{pathname}{search}{hash}</output>
    <RozPage activeTab={tab} isMobile={mobile} onSelectChat={() => setTab('chat')}
      sessionState={{ ...roz, sessionId: roz.id, hasSession: Boolean(roz.selection) }}>
      <AnchorProbe />
      {roz.selection && <div hidden={tab !== 'chat'}>
        <ChatInterface isActive={main && roz.ready && tab === 'chat'} selectedProject={roz.selection.project}
          selectedSession={roz.selection.session} ws={null} sendMessage={send} />
      </div>}
    </RozPage>
  </>;
}

const originalScroll = Element.prototype.scrollIntoView;
const centers: string[] = [];
beforeEach(() => {
  resetChatDrafts();
  localStorage.clear();
  centers.length = 0;
  send.mockClear();
  Element.prototype.scrollIntoView = function (options) {
    const row = this.closest<HTMLElement>('[data-quote-host], [data-message-key]');
    if (row && typeof options === 'object' && options.block === 'center') {
      centers.push(row.closest('.hidden, [hidden]') ? 'hidden' : row.id || row.dataset.messageKey!);
    }
  };
  vi.stubGlobal('fetch', async () => Response.json([]));
  vi.spyOn(api.providers, 'capabilities').mockResolvedValue(Response.json({ success: true, data: { providers: [] } }));
  vi.spyOn(api.roz, 'eventLocation').mockImplementation(async eventId => Response.json({ eventId, threadId: null }));
  vi.spyOn(api.roz, 'archive').mockImplementation(async () => Response.json({ before: null, turns: [] }));
  vi.spyOn(api.roz, 'events').mockImplementation(async after => Response.json(after ? [] : events));
  vi.spyOn(api.roz, 'followups').mockImplementation(async () => Response.json({ mode: 'manual', items: [] }));
});
afterEach(() => {
  vi.restoreAllMocks();
  Element.prototype.scrollIntoView = originalScroll;
  vi.unstubAllGlobals();
});

const click = (text: string) => fireEvent.click(screen.getByText(text));
function renderWorkspace(path: string, mobile = false) {
  return render(
    <MemoryRouter initialEntries={[path]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <UiPreferencesProvider>
        <SessionProtectionProvider><Workspace mobile={mobile} /></SessionProtectionProvider>
      </UiPreferencesProvider>
    </MemoryRouter>,
  );
}

async function mount(mobile = false, path = '/roz', transcript = messages) {
  let resume!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { resume = resolve; });
  vi.spyOn(api.roz, 'openSession').mockResolvedValueOnce(session()).mockReturnValue(delayed);
  const pages = vi.spyOn(api.providers, 'sessionMessages').mockImplementation(async (_, options) => {
    const limit = options?.limit ?? transcript.length;
    const end = transcript.length - (options?.offset ?? 0);
    return Response.json({ messages: transcript.slice(Math.max(0, end - limit), end), total: transcript.length, hasMore: end > limit });
  });
  const { container } = renderWorkspace(path, mobile);
  if (path === '/roz/tasks') await openSource();
  await screen.findByText('Question 30');
  if (transcript.length) await waitFor(() => expect(container.querySelector('[data-message-key]')).not.toBeNull());
  if (path === '/roz' && transcript.length) expect(document.getElementById('roz-event-10')).toBeNull();
  const pane = container.querySelector<HTMLDivElement>('.chat-messages-pane')!;
  const fullLoads = () => pages.mock.calls.filter(([, options]) => options?.limit === null).length;
  const ready = async () => {
    await act(async () => resume(session()));
    expect(container.querySelector('.chat-messages-pane')).toBe(pane);
    expect(pane.closest('.hidden, [hidden]')).toBeNull();
  };
  return { pane, fullLoads, ready };
}

const choiceText = (mode: string) => 'Choose now?\n\n```roz-choices\nv1 ' + mode + '\n- [推荐] Alpha | Reason\n- Beta\n```';
const choiceTranscript = (mode: string) => messages.map((m, i) => i === 38 || i === 39
  ? { ...m, role: 'assistant', content: i === 38 ? choiceText(mode).replace('Beta', 'Gamma') : choiceText(mode) } : m);

async function checkChoiceReply(session: string) {
  const frame = send.mock.calls.find(([m]) => m.type === 'chat.send')![0];
  expect(frame.options.rozMessageReply).toEqual({ session, nativeId: 'm39', time: start + 39_000, body: 'Choose now?' });
  const header = document.querySelector('.chat-message.user [data-message-reply]')!;
  expect(header.textContent).toContain('Choose now?');
  expect(header.textContent).not.toContain('roz-choices');
  fireEvent.click(header.querySelector('button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:m39']));
}

it.each(['single', 'multiple'])('sends the last %s question once and only collapses on acceptance', async mode => {
  await mount(false, '/roz', choiceTranscript(mode));
  await receive(40, 'delivery');
  await screen.findByText('Update 40');
  const note = await screen.findByLabelText('Additional details');
  expect(screen.getAllByLabelText('Additional details')).toHaveLength(1);
  fireEvent.change(note, { target: { value: 'Context' } });
  if (mode === 'multiple') {
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.every(box => !box.checked)).toBe(true);
    fireEvent.click(boxes[1]);
    fireEvent.click(boxes[0]);
    expect(send.mock.calls.some(([m]) => m.type === 'chat.send')).toBe(false);
    fireEvent.submit(note.closest('form')!);
  } else {
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }));
  }
  await waitFor(() => expect(send.mock.calls.filter(([m]) => m.type === 'chat.send').map(([m]) => m.content))
    .toEqual([mode === 'multiple' ? 'Alpha、Beta\nContext' : 'Alpha\nContext']));
  await checkChoiceReply('main');
  expect(document.body.contains(note)).toBe(true);
  expect(note.closest('fieldset')?.disabled).toBe(true);
  await act(async () => listeners.forEach(fn => fn({ kind: 'roz_message_reply_accepted', ...{ sessionId: 'main', eventId: 80 } })));
  await waitFor(() => expect(screen.queryByLabelText('Additional details')).toBeNull());
});

function renderSideChat(transcript: typeof messages, detail: Partial<RozThreadDetail> = {}, mobile = true) {
  const id = '11111111-1111-4111-8111-111111111111';
  vi.spyOn(api.roz, 'thread').mockImplementation(async () => Response.json({ id, title: 'Side', version: 1, ...detail }));
  vi.spyOn(api.roz, 'openSession').mockImplementation(async () => Response.json({
    sessionId: 'side', execution: { provider: 'claude', model: 'default', permissionMode: 'default' },
    details: { project: { projectId: 'p', displayName: 'test', path: '/test', fullPath: '/test' } },
  }));
  vi.spyOn(api.providers, 'sessionMessages').mockImplementation(async () => Response.json({
    messages: transcript.map(m => ({ ...m, sessionId: 'side' })), total: transcript.length, hasMore: false,
  }));
  return renderWorkspace('/roz?thread=' + id, mobile);
}

it.each(['main', 'side'])('opens a Markdown task link beside the actual %s transcript without leaving it', async scope => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
  const task = { id: 'build', title: 'Build', status: 'running', latestSessionId: 'exec',
    latestReviewSessionId: 'review', activeSessionRole: 'reviewer' };
  vi.spyOn(api.roz, 'tasks').mockImplementation(async () => Response.json([task]));
  const sessionLookup = vi.spyOn(api.roz, 'taskSession').mockImplementation(async () => Response.json(null));
  const transcript = [...messages.slice(0, -1), { ...messages[39], role: 'assistant', content: '[**Inspect build**](/roz/tasks/build)' }];
  if (scope === 'side') renderSideChat(transcript, {}, false);
  else await mount(false, '/roz', transcript);
  const link = await screen.findByText('Inspect build');
  const route = screen.getByTestId('location').textContent;
  expect(fireEvent.click(link)).toBe(false);
  expect(screen.getByTestId('location').textContent).toBe(route);
  expect(sessionLookup).toHaveBeenCalledWith('review', expect.anything());
  expect(screen.getByRole('link', { name: 'Full page' }).getAttribute('href')).toBe('/session/review');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
});

it.each([false, true])('places one source above the scrolling Side Chat transcript (has messages: %s)', async populated => {
  vi.mocked(api.roz.events).mockImplementation(async () => Response.json([]));
  const table = '| Region | Cost |\n| --- | --- |\n' + '| West | 123 |\n'.repeat(50);
  const transcript = populated ? [messages[0], { ...messages[1], role: 'assistant', content: table }, messages[2]] : [];
  const { container } = renderSideChat(transcript, {
    source: { kind: 'task_delivery', ref: '39' },
    material: { title: 'Original', excerpt: 'Source excerpt', href: '/roz#roz-event-39',
      taskId: 'one', artifacts: [{ id: 'report', version: 1, title: 'Cost report' }] },
  });
  const source = await screen.findByText('Source excerpt');
  if (populated) await screen.findByRole('table');
  else await screen.findByText(i18n.t('chat:session.continue.title'));
  const content = container.querySelector('.chat-messages-pane .chat-content-width')!;
  expect(content.firstElementChild?.contains(source)).toBe(true);
  expect(content.firstElementChild?.contains(screen.getByText('Cost report'))).toBe(true);
  expect(content.querySelectorAll('[data-message-key]')).toHaveLength(transcript.length);
  fireEvent.click(source);
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-event-39');
  await waitFor(() => expect(screen.queryByText('Source excerpt')).toBeNull());
});

it.each(['single', 'multiple'])('scopes %s choices, edits and acknowledgements to the current Side Chat', async mode => {
  renderSideChat(choiceTranscript(mode).slice(-2));
  const note = await screen.findByLabelText('Additional details');
  fireEvent.change(note, { target: { value: 'side note' } });
  await act(async () => listeners.forEach(fn => fn({ kind: 'roz_message_reply_accepted', ...{ sessionId: 'main', eventId: 42 } })));
  expect(screen.getByDisplayValue('side note')).toBe(note);
  if (mode === 'single') fireEvent.click(screen.getByRole('button', { name: /Beta/ }));
  else {
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    fireEvent.keyDown(note, { key: 'Enter', ctrlKey: true });
  }
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.send', sessionId: 'side', content: 'Beta\nside note',
  })));
  await checkChoiceReply('side');
  await act(async () => listeners.forEach(fn => fn({ kind: 'roz_message_reply_accepted', ...{ sessionId: 'side', eventId: 43 } })));
  await waitFor(() => expect(screen.queryByLabelText('Additional details')).toBeNull());
});

it.each([
  { session: 'main', legacy: false },
  { session: 'side', legacy: false },
  { session: 'main', legacy: true },
])('locates the question after $session reload with new provider ids (legacy quote: $legacy)', async ({ session, legacy }) => {
  const transcript = [...choiceTranscript('single'), { ...messages[0], id: 'm40', content: 'Alpha',
    timestamp: new Date(start + 40_000).toISOString() }];
  const reply = { session, nativeId: 'streamed', time: start + 39_000, body: legacy ? choiceText('single') : 'Choose now?' };
  vi.mocked(api.roz.archive).mockImplementation(async () => Response.json({ turns: [], before: null,
    native: [{ id: 40, role: 'user', key: rozTurnKey('Alpha'), time: start + 40_000, reply }],
  }));
  if (session === 'side') renderSideChat(transcript.slice(-3));
  else await mount(false, '/roz', transcript);
  const header = await waitFor(() => {
    const button = document.querySelector('.chat-message.user [data-message-reply] button');
    expect(button?.textContent).toContain('Choose now?');
    return button!;
  });
  expect(header.textContent).not.toContain('roz-choices');
  fireEvent.click(header);
  await waitFor(() => expect(centers).toEqual(['assistant:m39']));
});

it('does not replace a manual reference when an inline choice is clicked', async () => {
  const transcript = choiceTranscript('single');
  transcript[38].content = 'Other question?';
  await mount(false, '/roz', transcript);
  const button = await screen.findByRole('button', { name: /Alpha/ });
  fireEvent.click(screen.getAllByRole('button', { name: i18n.t('roz:messageReply') })[0]);
  fireEvent.click(button);
  await screen.findByText('Send or clear your current draft first.');
  expect(send.mock.calls.some(([m]) => m.type === 'chat.send')).toBe(false);
  const input = document.querySelector<HTMLTextAreaElement>('.chat-composer-shell textarea')!;
  fireEvent.change(input, { target: { value: 'manual answer' } });
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.send', content: 'manual answer', options: expect.objectContaining({
      rozMessageReply: expect.objectContaining({ nativeId: 'm38', body: 'Other question?' }),
    }),
  })));
});

it('preserves selection and note after a refused socket write, without a user echo', async () => {
  await mount(false, '/roz', choiceTranscript('multiple'));
  const note = await screen.findByLabelText('Additional details');
  fireEvent.change(note, { target: { value: 'retry' } });
  fireEvent.click(screen.getAllByRole('checkbox')[0]);
  send.mockReturnValueOnce(false);
  fireEvent.submit(note.closest('form')!);
  await screen.findByText('Could not send. Please retry.');
  expect(screen.getByDisplayValue('retry')).toBe(note);
  expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByText('Alpha retry')).toBeNull();
});

it('does not revive a stored question on reconnect or after a newer native user message', async () => {
  const transcript = choiceTranscript('single');
  transcript.push({ ...messages[0], id: 'new', content: 'ordinary answer' });
  await mount(false, '/roz', transcript);
  expect(screen.queryByLabelText('Additional details')).toBeNull();
  await act(async () => listeners.forEach(fn => fn({ kind: 'websocket_reconnected' })));
  expect(screen.queryByLabelText('Additional details')).toBeNull();
});

it('keeps a composer draft intact and closes the choices when an ordinary reply is accepted', async () => {
  await mount(false, '/roz', choiceTranscript('single'));
  const button = await screen.findByRole('button', { name: /Alpha/ });
  const input = document.querySelector<HTMLTextAreaElement>('.chat-composer-shell textarea')!;
  fireEvent.change(input, { target: { value: 'typed instead' } });
  fireEvent.click(button);
  await screen.findByText('Send or clear your current draft first.');
  expect(input.value).toBe('typed instead');
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.send', content: 'typed instead' })));
  await act(async () => listeners.forEach(fn => fn({ kind: 'roz_message_reply_accepted', ...{ sessionId: 'main', eventId: 81 } })));
  await waitFor(() => expect(screen.queryByLabelText('Additional details')).toBeNull());
});

async function mountSteps() {
  const rows = [40, 41].map(id => ({
    ...events[1], id, task: 'job' + id, kind: 'delivery', time: start + id * 1000,
    title: 'Task ' + id, body: 'Delivery ' + id, nextSteps: ['Continue ' + id],
  }));
  vi.mocked(api.roz.events).mockImplementation(async (after, options) =>
    Response.json(!after ? [...events, ...rows] : rows.filter(row => row.id === options?.through)));
  await mount();
  const button = await screen.findByRole('button', { name: 'Quote and send: Continue 40' }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  const echo = () => [...document.querySelectorAll('.chat-message.user')].filter(el => el.textContent?.includes('Continue 40'));
  const frame = () => send.mock.calls.filter(([m]) => m.type === 'chat.send');
  const emit = (kind: string, extra = {}) => act(async () => {
    [...listeners].forEach(fn => fn({ kind, ...{ sessionId: 'main', ...extra } }));
  });
  return { rows, button, frame, echo, emit };
}

it('delivery buttons send one ordinary quote, wait for the exact receipt and retire all older suggestions', async () => {
  const command = vi.spyOn(api.roz, 'taskCommand');
  const { button, frame, echo, emit } = await mountSteps();
  const input = document.querySelector<HTMLTextAreaElement>('.chat-composer-shell textarea')!;
  fireEvent.change(input, { target: { value: 'draft' } });
  fireEvent.click(button);
  await screen.findByText('Send or clear your current draft first.');
  expect(frame()).toHaveLength(0);
  expect(input.value).toBe('draft');
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(frame()).toHaveLength(1));
  const [{ options, content, sessionId }] = frame()[0];
  expect(content).toBe('[Task 40](/roz#roz-event-40) Continue 40');
  expect(sessionId).toBe('main');
  expect(options.rozDeliveryReplyId).toBe(40);
  expect(options.receipt).toMatch(/^[a-f0-9]{32}$/);
  expect(options.rozMessageReply).toBeUndefined();
  expect(echo()).toHaveLength(0);
  const ack = { eventId: 51, receipt: options.receipt, rozDeliveryReplyId: 40 };
  await emit('roz_message_reply_accepted', { ...ack, sessionId: 'other' });
  await emit('roz_delivery_reply_rejected', { ...ack, rozDeliveryReplyId: 41 });
  await emit('roz_message_reply_accepted', { ...ack, receipt: 'other-tab' });
  expect(echo()).toHaveLength(0);
  expect(screen.queryByText('Continue 41')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  await emit('roz_message_reply_accepted', ack);
  await emit('roz_message_reply_accepted', ack);
  expect(echo()).toHaveLength(1);
  expect(screen.getByText('Delivery 40')).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  // Providers need not send any running status between acceptance and completion.
  expect(screen.getAllByRole('button', { name: 'Stop' }).length).toBeGreaterThan(0);
  await emit('complete', { success: true });
  await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Stop' })).toHaveLength(0));
});

it('a completion in the same tick as delivery acceptance leaves the session idle', async () => {
  const { button, frame, echo } = await mountSteps();
  fireEvent.click(button);
  await waitFor(() => expect(frame()).toHaveLength(1));
  const { options } = frame()[0][0];
  await act(async () => {
    const accepted = { kind: 'roz_message_reply_accepted', sessionId: 'main', ...options, eventId: 51 };
    const complete = { kind: 'complete', sessionId: 'main', success: true };
    [...listeners].forEach(fn => fn(accepted));
    [...listeners].forEach(fn => fn(complete));
  });
  expect(echo()).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
});

it.each(['expired', 'busy', 'complete', 'write'])('delivery failure refreshes without a phantom user turn: %s', async mode => {
  const { rows, button, frame, echo, emit } = await mountSteps();
  if (mode === 'write') send.mockReturnValueOnce(false);
  fireEvent.click(button);
  await waitFor(() => expect(frame()).toHaveLength(1));
  const { options } = frame()[0][0];
  if (mode === 'expired') {
    rows[0].nextSteps = [];
    await emit('roz_delivery_reply_rejected', { ...options, reason: 'expired' });
    await screen.findByText('This suggestion expired. Check the latest update.');
  } else if (mode === 'busy') await emit('protocol_error', { ...options, code: 'RUN_IN_PROGRESS' });
  else if (mode === 'complete') await emit('complete', { success: false });
  await waitFor(() => expect(api.roz.events).toHaveBeenCalledWith(39, expect.objectContaining({ through: 40 })));
  expect(echo()).toHaveLength(0);
  expect(frame()).toHaveLength(1);
  if (mode === 'expired') expect(screen.queryByText('Continue 40')).toBeNull();
  else await waitFor(() => expect(button.disabled).toBe(false));
});

it('a lost receipt reloads history and never retries or echoes a late acceptance', async () => {
  const { button, frame, echo, emit } = await mountSteps();
  const pages = vi.mocked(api.providers.sessionMessages);
  const before = pages.mock.calls.length;
  vi.useFakeTimers();
  try {
    fireEvent.click(button);
    await act(() => vi.advanceTimersByTimeAsync(10_001));
  } finally {
    vi.useRealTimers();
  }
  await waitFor(() => expect(pages.mock.calls.length).toBeGreaterThan(before));
  await emit('roz_message_reply_accepted', { ...frame()[0][0].options, eventId: 50 });
  expect(echo()).toHaveLength(0);
  expect(frame()).toHaveLength(1);
  expect(screen.queryByText('Continue 40')).toBeNull();
});

it('a reconnect before confirmation resyncs without overwriting an edit or resending', async () => {
  const { button, frame, echo, emit } = await mountSteps();
  fireEvent.click(button);
  await waitFor(() => expect(frame()).toHaveLength(1));
  const input = document.querySelector<HTMLTextAreaElement>('.chat-composer-shell textarea')!;
  fireEvent.change(input, { target: { value: 'new draft' } });
  await emit('websocket_reconnected');
  await screen.findByText('Delivery unconfirmed. Syncing this chat…');
  expect(frame()).toHaveLength(1);
  expect(echo()).toHaveLength(0);
  expect(input.value).toBe('new draft');
});

it('a task-only invalidation refreshes the old delivery even without a newer event', async () => {
  const { rows, emit } = await mountSteps();
  rows[0].nextSteps = [];
  await emit('roz_task_event', { taskId: 'job40', threadId: null });
  await waitFor(() => expect(screen.queryByText('Continue 40')).toBeNull());
  expect(screen.getByText('Continue 41')).toBeTruthy();
  await emit('roz_message_reply_accepted', { eventId: 55, quoted: false });
  expect(screen.queryByText('Continue 41')).toBeNull();
  click('Recent');
  expect(screen.queryByText('Continue 40')).toBeNull();
});

it.each([true, false])('refreshes a question behind the cursor after a text reply (form: %s)', async hasForm => {
  const form = hasForm ? { purpose: 'draft', revision: 3, questionId: 'run' } : undefined;
  const pending = { ...events[1], form, interaction: { status: 'pending' } };
  const answered = { ...events[1], answered: true, interaction: { status: 'answered', body: 'From chat' } };
  vi.mocked(api.roz.events).mockImplementation(async (after, options) => Response.json(
    !after ? [events[0], pending] : options?.through === 30 ? [answered] : []));
  await mount();
  await screen.findByText(hasForm ? 'Approve and continue' : 'Question 30');
  await act(async () => listeners.forEach(fn => fn({ kind: 'roz_task_event' })));
  await screen.findByText('From chat');
  expect(screen.getAllByText('Replied')).toHaveLength(2);
  expect(document.getElementById('roz-event-30')?.textContent).not.toContain('Needs your reply');
  expect(screen.queryByText('Approve and continue')).toBeNull();
});

async function receive(id: number, kind = 'progress') {
  vi.mocked(api.roz.events).mockResolvedValueOnce(Response.json([
    { ...events[1], id, kind, task: 't' + id, title: 'Task ' + id, body: 'Update ' + id, time: start + id * 1000 },
  ]));
  await act(async () => { listeners.forEach(listener => listener({ kind: 'roz_task_event' })); });
}

it('holds only new cards, reveals a question smoothly without stopping, then flushes the next batch on idle', async () => {
  const transcript = [...messages.slice(0, -1), {
    ...messages[39], role: 'assistant', content: 'Reply in progress', timestamp: new Date(start + 43000).toISOString(),
  }];
  const { pane } = await mount(false, '/roz', transcript);
  click('Start response');
  await receive(40);
  expect(screen.queryByText('Update 40')).toBeNull();
  expect(screen.getByText('Question 30')).toBeTruthy();
  expect(screen.getByRole('button', { name: '1 progress update View' })).toBeTruthy();
  await receive(41, 'question');
  expect(screen.queryByText('Update 41')).toBeNull();
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const sent = send.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: '2 updates · Reply needed View' }));
  expect(screen.getByText('Update 40')).toBeTruthy();
  expect(screen.getByText('Update 41')).toBeTruthy();
  const reply = pane.querySelector('[data-message-key="assistant:m39"]')!;
  expect(reply.compareDocumentPosition(document.getElementById('roz-event-40')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(centers.at(-1)).toBe('roz-event-41');
  expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
  expect(send.mock.calls.length).toBe(sent);
  expect(screen.queryByRole('button', { name: /^\d+ .* View$/ })).toBeNull();
  await receive(42);
  expect(screen.queryByText('Update 42')).toBeNull();
  expect(screen.getByRole('button', { name: '1 progress update View' })).toBeTruthy();
  click('Finish response');
  expect(screen.getByText('Update 42')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^\d+ .* View$/ })).toBeNull();
  expect([...pane.querySelectorAll('[data-quote-host]')].map(row => row.id))
    .toEqual(['roz-event-30', 'roz-event-40', 'roz-event-41', 'roz-event-42']);
});

it('upgrades the same streaming pill and reveals the first issue ahead of pending replies', async () => {
  await mount();
  click('Start response');
  await receive(40, 'delivery');
  const pill = screen.getByRole('button', { name: '1 task delivered View' });
  await receive(41, 'question');
  expect(screen.getByRole('button', { name: '2 updates · Reply needed View' })).toBe(pill);
  await receive(42, 'issue');
  await receive(43, 'progress');
  expect(screen.getByRole('button', { name: '4 updates · Error View' })).toBe(pill);
  expect(screen.queryByText('Update 42')).toBeNull();
  const sent = send.mock.calls.length;
  fireEvent.click(pill);
  expect(centers.at(-1)).toBe('roz-event-42');
  expect(send.mock.calls.length).toBe(sent);
  expect(screen.getByText('Update 41')).toBeTruthy();
  expect(screen.getByText('Update 43')).toBeTruthy();
});

it('lets a deep link reveal a deferred question without consuming another pending card', async () => {
  await mount();
  click('Start response');
  await receive(40);
  await receive(41, 'question');
  click('Open question');
  await screen.findByText('Update 41');
  expect(centers).toEqual(['roz-event-41']);
  expect(screen.queryByText('Update 40')).toBeNull();
  click('Return');
  expect(screen.getByText('Update 41')).toBeTruthy();
  expect(screen.getByRole('button', { name: '1 progress update View' })).toBeTruthy();
});

it('waits for mobile chat visibility, then centers once per navigation, not per tab change', async () => {
  const { pane, ready, fullLoads } = await mount(true);
  click('Leave');
  click('Recent');
  expect(pane.closest('.hidden')).not.toBeNull();
  expect(centers).toEqual([]);
  expect(screen.getByTestId('anchor').textContent).toBe('');
  await ready();
  expect(centers).toEqual(['roz-event-30']);
  vi.mocked(api.roz.events).mockResolvedValueOnce(Response.json([
    { ...events[1], id: 31, body: 'Later update', time: start + 31500 },
  ]));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Later update');
  expect(centers).toHaveLength(1);
  click('Show files');
  expect(screen.getByTestId('route').textContent).toBe('files#roz-event-30');
  click('Show chat');
  expect(centers).toHaveLength(1);
  click('Show files');
  click('Recent');
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-event-30');
  await waitFor(() => expect(centers).toEqual(['roz-event-30', 'roz-event-30']));
  expect(fullLoads()).toBe(0);
});

it('does not consume the history expansion while inactive; requests one older page and mounts the card', async () => {
  const { ready, fullLoads } = await mount();
  click('Leave');
  click('Older');
  expect(screen.getByTestId('anchor').textContent).toBe('');
  expect(fullLoads()).toBe(0);
  await ready();
  await screen.findByText('Question 10');
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
  expect(centers).toEqual(['roz-event-10']);
});

it('selects chat from Files but defers reply, focus and hash replacement until reactivation', async () => {
  const { ready } = await mount();
  const input = document.querySelector('textarea')!;
  click('Show files');
  click('Leave');
  click('Respond');
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-reply-30');
  expect(input.value).toBe('');
  expect(centers).toEqual([]);
  await ready();
  expect(input.value).toContain('[Task 30](/roz#roz-event-30)');
  expect(document.activeElement).toBe(input);
  expect(screen.getByTestId('route').textContent).toBe('chat#roz-event-30');
  expect(centers).toEqual(['roz-event-30']);
});

it('centers and highlights a quoted passage only after the retained chat is visible', async () => {
  const { ready } = await mount();
  click('Leave');
  click('Quote');
  expect(centers).toEqual([]);
  await ready();
  expect(centers).toEqual(['roz-event-30']);
  await waitFor(() => expect(screen.getByText('Question 30').classList.contains('search-highlight-flash')).toBe(true));
  expect(centers).toEqual(['roz-event-30', 'roz-event-30']);
});

const followup: Followup = {
  id: 19, version: 1, title: 'Saved item', point: 'What next?', updatedAt: start, state: 'open', snoozedUntil: null,
  anchor: { kind: 'main_message', ref: '4' }, source: { available: true, href: '/roz?followupSource=19' },
};
const delivery: Followup = {
  ...followup, anchor: { kind: 'task_delivery', ref: '10' }, source: { available: true, href: '/roz#roz-event-10' },
};
const native = { session: 'main', role: 'user', unique: true, truncated: false } as const;

function seed(item: Followup, excerpt: string, binding?: FollowupSource['native']) {
  vi.mocked(api.roz.followups).mockImplementation(async () =>
    Response.json({ mode: 'manual', serverNow: start, items: [item] }));
  return vi.spyOn(api.roz, 'followupSource').mockImplementation(async () =>
    Response.json({ anchor: item.anchor, href: item.source.href, excerpt, native: binding }));
}

it('keeps Follow-ups before navigation in a single header as the workspace toolbar comes and goes', async () => {
  seed(followup, 'turn 30', native);
  const { ready } = await mount();
  const nav = screen.getByRole('navigation');
  const trigger = await screen.findByRole('button', { name: 'Follow-ups 1' });
  const checkHeader = (path: string) => {
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute('href')).toBe(path);
    expect(nav.previousElementSibling).toBe(trigger);
    expect(nav.closest('header')?.lastElementChild).toBe(nav);
    expect(nav.closest('header')?.className).not.toContain('flex-wrap');
    expect(screen.getByRole('button', { name: /Switch conversation.*Main/ })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).querySelector('a')?.getAttribute('href')).toBe('/roz');
  };
  checkHeader('/roz');
  for (const path of ['/roz/tasks', '/roz/settings', '/roz']) {
    fireEvent.click(nav.querySelector(`a[href="${path}"]`)!);
    checkHeader(path);
  }
  await ready();
  checkHeader('/roz');
});

it('leaves no trailing separator or placeholder when there are no Follow-ups', async () => {
  await mount();
  const nav = screen.getByRole('navigation');
  expect(nav.closest('header')?.lastElementChild).toBe(nav);
  fireEvent.click(nav.querySelector('a[href="/roz/tasks"]')!);
  expect(nav.closest('header')?.lastElementChild).toBe(nav);
});

it('keeps the retry action from shrinking and removes it after an empty retry', async () => {
  vi.mocked(api.roz.followups).mockRejectedValueOnce(new Error('offline'));
  await mount();
  const nav = screen.getByRole('navigation');
  const retry = await screen.findByRole('button', { name: /Follow-ups.*↻/ });
  expect(nav.previousElementSibling).toBe(retry);
  expect(retry.classList.contains('shrink-0')).toBe(true);
  fireEvent.click(retry);
  await waitFor(() => expect(nav.closest('header')?.lastElementChild).toBe(nav));
});

it('can continue a Follow-up from a cold Settings visit without losing the reference', async () => {
  seed(followup, 'turn 30', native);
  vi.spyOn(api.roz, 'openSession').mockResolvedValueOnce(session());
  vi.spyOn(api.providers, 'sessionMessages').mockResolvedValueOnce(Response.json({ messages: [], total: 0, hasMore: false }));
  renderWorkspace('/roz/settings');
  click('Show files');
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  click('Continue chat');
  await screen.findByText('Question 30');
  expect(screen.getByTestId('route').textContent).toBe('chat');
  expect(document.querySelector('[data-followup-reference]')?.textContent).toContain('Saved item');
});

function olderOffsets() {
  return vi.mocked(api.providers.sessionMessages).mock.calls.map(([, options]) => options?.offset).filter(Boolean);
}

async function previewSource(item = followup) {
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  const historyCalls = vi.mocked(api.providers.sessionMessages).mock.calls.length;
  const archiveCalls = vi.mocked(api.roz.archive).mock.calls.length;
  const panel = screen.getByRole('dialog');
  fireEvent.click(panel.querySelector('button[aria-expanded]')!);
  const link = await screen.findByRole('link', { name: 'Go to original message' });
  expect(link.getAttribute('href')).toBe(item.source.href);
  expect(api.providers.sessionMessages).toHaveBeenCalledTimes(historyCalls);
  expect(api.roz.archive).toHaveBeenCalledTimes(archiveCalls);
  return link;
}

async function openSource(item = followup) {
  fireEvent.click(await previewSource(item));
  expect(screen.queryByRole('dialog')).toBeNull();
}

const longTranscript = [
  ...Array.from({ length: 120 }, (_, i) => ({
    ...messages[0], id: 'older' + i, content: 'older ' + i, timestamp: new Date(start + (i - 120) * 1000).toISOString(),
  })),
  ...messages,
];

it('previews in place before highlighting a first-page native message without paging', async () => {
  seed(followup, 'turn 30', native);
  const { fullLoads } = await mount();
  const locate = await previewSource();
  expect(screen.getByRole('dialog').textContent).toContain('turn 30');
  expect(screen.getByRole('dialog').textContent).not.toMatch(/could not locate/i);
  expect(centers).toEqual([]);
  fireEvent.click(locate);
  await waitFor(() => expect(centers).toEqual(['user:m30']));
  expect(document.querySelector('[data-message-key="user:m30"]')?.classList.contains('search-highlight-flash')).toBe(true);
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([]);
});

it.each([[90, 3], [40, 5], [21, 6]])('stops immediately when native turn %i is found on page %i', async (index, page) => {
  seed(followup, 'older ' + index, native);
  const { fullLoads } = await mount(false, '/roz', longTranscript);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['user:older' + index]), { timeout: 3000 });
  expect(olderOffsets()).toEqual([20, 40, 60, 80, 100, 120].slice(0, page));
  expect(fullLoads()).toBe(0);
});

it.each(['query', 'hash', 'unsaved hash'])('locates a %s deep link beyond five older pages without loading everything', async kind => {
  const card = kind !== 'query';
  if (kind !== 'unsaved hash') seed(card ? delivery : followup, 'older 2', card ? undefined : native);
  if (card) vi.mocked(api.roz.events).mockImplementation(async after => Response.json(after ? [] : [
    { ...events[0], kind: 'delivery', body: 'older 2', time: start - 118000 }, events[1],
  ]));
  const { fullLoads } = await mount(false, card ? '/roz#roz-event-10' : '/roz?followupSource=19', longTranscript);
  await waitFor(() => expect(centers).toEqual([card ? 'roz-event-10' : 'user:older2']), { timeout: 5000 });
  expect(screen.queryByRole('dialog')).toBeNull();
  click('Show files');
  click('Show chat');
  expect(olderOffsets()).toEqual([20, 40, 60, 80, 100, 120, 140]);
  expect(fullLoads()).toBe(0);
});

it('renders a safe, scrollable Markdown preview without requesting history', async () => {
  seed(followup, '### Results\n\n| Key | Value |\n|---|---|\n| Run | **Done** |\n\n[bad](javascript:alert) ![img](https://example.com/test) <script>bad()</script>');
  await mount();
  await previewSource();
  const panel = screen.getByRole('dialog');
  expect(panel.querySelector('.task-markdown h3')?.textContent).toBe('Results');
  expect(panel.querySelector('table strong')?.textContent).toBe('Done');
  expect(panel.querySelector('table')?.parentElement?.classList.contains('overflow-x-auto')).toBe(true);
  expect(panel.querySelector('.task-markdown')?.parentElement?.classList.contains('overflow-y-auto')).toBe(true);
  expect(panel.querySelector('script, img, a[href^="javascript:"], button a, a button')).toBeNull();
});

it.each(['cancel', 'close', 'escape', 'tab'])('aborts native paging on %s and ignores a late hit', async action => {
  seed(followup, 'turn 1', native);
  await mount(false, '/roz', longTranscript);
  let release!: (response: Response) => void;
  vi.mocked(api.providers.sessionMessages).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await openSource();
  await screen.findByText(/page 1/i);
  const signal = vi.mocked(api.providers.sessionMessages).mock.calls.at(-1)?.[2]?.signal;
  if (action === 'tab') {
    click('Show files');
    click('Show chat');
  } else if (action === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
  else if (action === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  else click('Cancel');
  expect(signal?.aborted).toBe(true);
  await act(async () => release(Response.json({ messages: longTranscript.slice(120, 140), total: 160, hasMore: true })));
  expect(olderOffsets()).toEqual([20]);
  expect(document.querySelector('[data-message-key="user:m1"]')).toBeNull();
  expect(screen.queryByText(/page 1/i)).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(centers).toEqual([]);
});

it.each(['empty', 'repeat', 'error'])('interrupts a native lookup on %s without claiming the start was reached', async kind => {
  seed(followup, 'absent', native);
  await mount();
  vi.mocked(api.providers.sessionMessages).mockResolvedValueOnce(kind === 'error'
    ? Response.json({}, { status: 503 })
    : Response.json({ messages: kind === 'empty' ? [] : messages.slice(20), total: 40, hasMore: true }));
  await openSource();
  await screen.findByText(/lookup interrupted/i);
  expect(olderOffsets()).toEqual([20]);
  expect(screen.queryByText(/could not locate/i)).toBeNull();
});

it('previews a delivery on Tasks after Files before locating its card', async () => {
  const source = seed(delivery, 'Question 10');
  vi.mocked(api.roz.events).mockImplementation(async after =>
    Response.json(after ? [] : [{ ...events[0], kind: 'delivery' }, events[1]]));
  const { ready, fullLoads } = await mount();
  click('Show files');
  click('Leave');
  await openSource(delivery);
  expect(centers).toEqual([]);
  await ready();
  await waitFor(() => expect(centers).toEqual(['roz-event-10']));
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
  expect(document.querySelector('#roz-event-10 .search-highlight-flash')).not.toBeNull();
  expect(source).toHaveBeenCalledTimes(1);
});

it('opens a visible native source directly from a cold Tasks visit without a full load', async () => {
  seed(followup, 'turn 30', native);
  const { fullLoads } = await mount(false, '/roz/tasks');
  await waitFor(() => expect(centers).toEqual(['user:m30']));
  expect(fullLoads()).toBe(0);
});

it('recovers an unavailable event with a delivery preview, not another link in the preview', async () => {
  const missing = { ...delivery, anchor: { ...delivery.anchor, ref: '11' },
    source: { available: true, href: '/roz#roz-event-11' } };
  const source = seed(missing, 'Saved delivery');
  await mount();
  await openSource(missing);
  const panel = await screen.findByRole('dialog');
  expect(panel.textContent).toContain('Saved delivery');
  expect(panel.querySelectorAll('a')).toHaveLength(1);
  expect(source).toHaveBeenCalledTimes(1);
  expect(centers).toEqual([]);
});

it('abandons an in-flight older page when another navigation takes over', async () => {
  seed(followup, 'older 2', native);
  const { fullLoads } = await mount(false, '/roz', longTranscript);
  let release!: (response: Response) => void;
  vi.mocked(api.providers.sessionMessages).mockImplementationOnce(() =>
    new Promise(resolve => { release = resolve; }));
  await openSource();
  await waitFor(() => expect(olderOffsets()).toEqual([20]));
  click('Recent');
  await act(async () => release(Response.json({
    messages: messages.slice(0, 20), total: longTranscript.length, hasMore: true,
  })));
  expect(olderOffsets()).toEqual([20]);
  expect(fullLoads()).toBe(0);
  expect(centers).toEqual(['roz-event-30']);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.getElementById('roz-event-10')).toBeNull();
});

it('discards a delayed source when a newer navigation takes over', async () => {
  const source = seed(followup, 'turn 30', native);
  let release!: (response: Response) => void;
  source.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await mount(false, '/roz?followupSource=19');
  await waitFor(() => expect(source).toHaveBeenCalledTimes(1));
  click('Recent');
  await act(async () => release(Response.json({ anchor: followup.anchor, excerpt: 'turn 30', native })));
  expect(centers).toEqual(['roz-event-30']);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('waits for visible Chat, expands native history once and centers again only for another click', async () => {
  const source = seed(followup, 'turn 4', native);
  const { ready, fullLoads } = await mount(true);
  click('Show files');
  click('Leave');
  await openSource();
  expect(source).toHaveBeenCalledTimes(1);
  await ready();
  await waitFor(() => expect(centers).toEqual(['user:m4']));
  expect(document.querySelector('[data-message-key="user:m4"]')?.classList.contains('search-highlight-flash')).toBe(true);
  click('Show files');
  expect(screen.getByTestId('route').textContent).toBe('files');
  click('Show chat');
  expect(centers).toHaveLength(1);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['user:m4', 'user:m4']));
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([20]);
});

it('direct links page the archive by id, never matching identical native text', async () => {
  seed(followup, 'turn 30', { ...native, session: 'retired' });
  vi.mocked(api.roz.archive).mockImplementation(async (_, before) => Response.json(before === 8
    ? { before: null, turns: [{ id: 4, role: 'user', time: start - 200, body: 'turn 30' }] }
    : { before: 8, turns: [{ id: 8, role: 'user', time: start - 100, body: 'newer' }] }));
  const { fullLoads } = await mount(false, '/roz?followupSource=19');
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(document.getElementById('roz-message-4')?.classList.contains('search-highlight-flash')).toBe(true);
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual([]);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['roz-message-4', 'roz-message-4']));
  expect(api.roz.archive).toHaveBeenCalledTimes(2);
});

const archivePage = (id: number, before: number | null = id) => Response.json({
  before, turns: [{ id, role: 'user', time: start + 25000 + id, body: 'archive ' + id }],
});

it('uses the durable target after a provider rotation and pages in the original assistant', async () => {
  vi.mocked(api.roz.archive).mockImplementation(async (_, before) => Response.json(before === 8
    ? { before: null, turns: [{ id: 4, role: 'assistant', time: start - 200, body: 'First answer' }] }
    : { before: 8, turns: [{ id: 8, role: 'user', time: start + 25000, body: 'ok',
      reply: { session: 'previous', archiveId: 4, nativeId: 'm31', body: 'First answer' } }] }));
  await mount();
  fireEvent.click(document.querySelector('#roz-message-8 [data-message-reply] button')!);
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(document.getElementById('roz-message-4')?.classList.contains('search-highlight-flash')).toBe(true);
});

it('locates an archived turn on page seven and stops before the next cursor', async () => {
  seed(followup, 'archive 4');
  vi.mocked(api.roz.archive).mockImplementation(async (_, before = 12) => archivePage(before - 1));
  const { fullLoads } = await mount();
  await openSource();
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(vi.mocked(api.roz.archive).mock.calls.map(call => call[1])).toEqual([undefined, 11, 10, 9, 8, 7, 6, 5]);
  expect(olderOffsets()).toEqual([]);
  expect(fullLoads()).toBe(0);
});

it.each(['empty', 'stalled', 'error', 'start'])('stops archive paging on %s and only reports a miss at the start', async kind => {
  seed(followup, 'saved text');
  vi.mocked(api.roz.archive).mockResolvedValueOnce(archivePage(10)).mockResolvedValueOnce(
    kind === 'empty' ? Response.json({ before: 9, turns: [] }) :
    kind === 'error' ? Response.json({}, { status: 503 }) : archivePage(9, kind === 'start' ? null : 10));
  await mount();
  await openSource();
  if (kind === 'start') {
    await screen.findByText(/could not locate/i);
    expect(screen.getByRole('dialog').textContent).toContain('saved text');
  } else {
    await screen.findByText(/lookup interrupted/i);
    expect(screen.queryByText(/could not locate/i)).toBeNull();
  }
  expect(api.roz.archive).toHaveBeenCalledTimes(2);
  expect(centers).toEqual([]);
});

it('retries the failed archive cursor only on another explicit lookup', async () => {
  seed(followup, 'archive 4');
  vi.mocked(api.roz.archive).mockResolvedValueOnce(archivePage(9))
    .mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(archivePage(4));
  await mount();
  await openSource();
  await screen.findByText(/lookup interrupted/i);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(vi.mocked(api.roz.archive).mock.calls.map(call => call[1])).toEqual([undefined, 9, 9]);
});

it('aborts an archive lookup on page two and allows a new visit to retry the same cursor', async () => {
  seed(followup, 'archive 4');
  let release!: (response: Response) => void;
  vi.mocked(api.roz.archive).mockResolvedValueOnce(archivePage(9)).mockResolvedValueOnce(archivePage(8))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValueOnce(archivePage(4));
  await mount();
  await openSource();
  await screen.findByText(/page 2/i);
  const signal = vi.mocked(api.roz.archive).mock.calls.at(-1)?.[2]?.signal;
  click('Cancel');
  expect(signal?.aborted).toBe(true);
  await act(async () => release(archivePage(7)));
  expect(api.roz.archive).toHaveBeenCalledTimes(3);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['roz-message-4']));
  expect(vi.mocked(api.roz.archive).mock.calls.map(call => call[1])).toEqual([undefined, 9, 8, 8]);
});

it.each([
  ['missing', native, 'turn 300'],
  ['wrong role', { ...native, role: 'assistant' } as const, 'turn 30'],
  ['ambiguous', { ...native, unique: false }, 'turn 30'],
] as const)('shows the excerpt instead of scrolling to a %s native message', async (_, binding, text) => {
  seed(followup, text, binding);
  const { fullLoads } = await mount();
  click('Show files');
  await openSource();
  await screen.findByText(/could not locate/i);
  expect(screen.getByRole('dialog').textContent).toContain(text);
  expect(screen.getByTestId('route').textContent).toBe('chat');
  expect(fullLoads()).toBe(0);
  expect(olderOffsets()).toEqual(binding.unique ? [20] : []);
  expect(centers).toEqual([]);
});

it('does not wait for another turn when the provider transcript has been cleared', async () => {
  seed(followup, 'Cleared reply', native);
  const { fullLoads } = await mount(false, '/roz', []);
  await openSource();
  expect((await screen.findByRole('dialog')).textContent).toContain('Cleared reply');
  expect(fullLoads()).toBe(0);
  expect(centers).toEqual([]);
});

it('matches a clipped assistant excerpt only as a prefix of the correct role', async () => {
  const prefix = '文'.repeat(599);
  seed(followup, prefix + '…', { ...native, role: 'assistant', truncated: true });
  const transcript = messages.map((m, index) => index === 30 ? { ...m, content: prefix + ' user' }
    : index === 31 ? { ...m, role: 'assistant', content: prefix + ' answer' } : m);
  const { fullLoads } = await mount(false, '/roz', transcript);
  await openSource();
  await waitFor(() => expect(centers).toEqual(['assistant:m31']));
  expect(fullLoads()).toBe(0);
});

it('attaches a one-line reply, centers the native assistant, and cancels without changing text', async () => {
  const transcript = messages.map((m, i) => i === 31 ? { ...m, role: 'assistant', content: 'Answer\nLast question?' } : m);
  await mount(true, '/roz', transcript);
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'ok' } });
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('roz:messageReply') }));
  const bar = document.querySelector('[data-message-reply]')!;
  expect(bar.textContent).toContain('Last question?');
  expect(input.value).toBe('ok');
  fireEvent.click(bar.querySelector('button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:m31']));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:cancelMessageReply') }));
  expect(document.querySelector('[data-message-reply]')).toBeNull();
  expect(input.value).toBe('ok');
});

it.each(['card', 'link'])('switches from a message reply to a task %s without sending a second reference', async kind => {
  const transcript = messages.map((m, i) => i === 31 ? { ...m, role: 'assistant', content: 'Old context' } : m);
  await mount(false, '/roz', transcript);
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'ok' } });
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('roz:messageReply') }));
  expect(document.querySelector('[data-message-reply]')).toBeTruthy();
  if (kind === 'card') fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:reply') }));
  else click('Respond');
  await waitFor(() => expect(input.value).toBe('[Task 30](/roz#roz-event-30) ok'));
  expect(document.querySelector('[data-message-reply]')).toBeNull();
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.send', content: '[Task 30](/roz#roz-event-30) ok',
    options: expect.not.objectContaining({ rozMessageReply: expect.anything() }),
  })));
});

it('switches from a task reply to a message reply without removing the draft or selected quote', async () => {
  const transcript = messages.map((m, i) => i === 31 ? { ...m, role: 'assistant', content: 'New context' } : m);
  await mount(false, '/roz', transcript);
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'ok\n\n> excerpt' } });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:reply') }));
  expect(input.value).toContain('[Task 30](/roz#roz-event-30)');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('roz:messageReply') }));
  expect(input.value).toBe('ok\n\n> excerpt');
  expect(document.querySelector('[data-message-reply]')?.textContent).toContain('New context');
});

it('sends only typed text, keeps a clickable header on the optimistic bubble, and clears the bar', async () => {
  const transcript = messages.map((m, i) => i === 31 ? { ...m, role: 'assistant', content: 'Last question?' } : m);
  await mount(false, '/roz', transcript);
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('roz:messageReply') }));
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'ok' } });
  fireEvent.submit(input.closest('form')!);
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.send', content: 'ok', options: expect.objectContaining({
      rozMessageReply: expect.objectContaining({ session: 'main', nativeId: 'm31', body: 'Last question?' }),
    }),
  })));
  const header = document.querySelector('.chat-message.user [data-message-reply]')!;
  expect(header.textContent).toContain('Last question?');
  expect(document.querySelector('.chat-composer-shell [data-message-reply]')).toBeNull();
  fireEvent.click(header.querySelector('button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:m31']));
});

it('restores only the replied-to ok and a saved bookmark after native history reload', async () => {
  const reply = { body: 'Last question?', session: 'main', nativeId: 'm31' };
  const transcript = messages.map((m, i) => i === 31 ? { ...m, role: 'assistant', content: reply.body }
    : [32, 36].includes(i) ? { ...m, content: 'ok' } : m);
  vi.mocked(api.roz.archive).mockImplementation(async () => Response.json({ turns: [], before: null,
    native: [31, 32, 36].map(i => ({ id: i, role: transcript[i].role, time: start + i * 1000,
      key: rozTurnKey(transcript[i].content), ...(i === 32 && { reply }) })),
  }));
  vi.mocked(api.roz.followups).mockImplementation(async () => Response.json({ mode: 'manual', items: [
    { ...followup, anchor: { kind: 'main_message', ref: '31' } },
  ] }));
  await mount(false, '/roz', transcript);
  expect(document.querySelectorAll('[data-message-reply]')).toHaveLength(1);
  const header = document.querySelector('[data-message-reply]')!;
  expect(header.closest('[data-message-key]')?.getAttribute('data-message-key')).toBe('user:m32');
  expect(document.querySelector('[data-message-key="assistant:m31"] .lucide-bookmark.fill-current')).toBeTruthy();
  fireEvent.click(header.querySelector('button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:m31']));
});

it.each([
  { nativeId: 'pi-live-uuid', expected: 'm31' },
  { nativeId: 'opencode_text_0', expected: 'm31' },
  { nativeId: 'm23', expected: 'm23' },
])('matches a reloaded reply by exact id or nearest equal assistant body ($nativeId)', async ({ nativeId, expected }) => {
  const reply = { body: 'Repeat?', session: 'main', nativeId, time: start + 28_000 };
  const transcript = messages.map((m, i) => [23, 31].includes(i) ? { ...m, role: 'assistant', content: reply.body }
    : i === 28 ? { ...m, content: reply.body } : m);
  vi.mocked(api.roz.archive).mockImplementation(async () => Response.json({ turns: [], before: null,
    native: [{ id: 33, role: 'user', time: start + 33_000, key: rozTurnKey('turn 33'), reply }],
  }));
  await mount(false, '/roz', transcript);
  fireEvent.click(document.querySelector('.chat-message.user [data-message-reply] button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:' + expected]));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('loads the older page instead of jumping to a newer repetition of the same answer', async () => {
  const reply = { body: 'Repeat?', session: 'main', nativeId: 'm15', time: start + 15_000 };
  const transcript = messages.map((m, i) => [15, 31].includes(i) ? { ...m, role: 'assistant', content: reply.body } : m);
  vi.mocked(api.roz.archive).mockImplementation(async () => Response.json({ turns: [], before: null,
    native: [{ id: 33, role: 'user', time: start + 33_000, key: rozTurnKey('turn 33'), reply }],
  }));
  await mount(false, '/roz', transcript);
  fireEvent.click(document.querySelector('.chat-message.user [data-message-reply] button')!);
  await waitFor(() => expect(centers).toEqual(['assistant:m15']));
  expect(olderOffsets()).toEqual([20]);
});

it('keeps Continue independent of source jumps and preserves the composer draft', async () => {
  const source = seed(followup, 'turn 30', native);
  const mutate = vi.spyOn(api.roz, 'changeFollowup');
  await mount();
  const input = document.querySelector('textarea')!;
  fireEvent.change(input, { target: { value: 'my draft' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Follow-ups 1' }));
  click('Continue chat');
  expect(document.querySelector('[data-followup-reference]')?.textContent).toContain('Saved item');
  expect(input.value).toBe('my draft');
  expect(mutate).not.toHaveBeenCalled();
  expect(source).not.toHaveBeenCalled();
  expect(centers).toEqual([]);
});

it('allows ordinary reading restoration on a return without an anchor', async () => {
  const { pane, ready } = await mount();
  Object.defineProperties(pane, { clientHeight: { value: 500 }, scrollHeight: { value: 4000 } });
  // Move the row while away: restoration must use the reading anchor, not the old scrollTop.
  let layoutShift = 0;
  pane.querySelectorAll<HTMLElement>('[data-message-key], [data-quote-host]').forEach((row, index) => {
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, index * 100 + layoutShift - pane.scrollTop, 300, 100));
  });
  pane.scrollTop = 1200;
  fireEvent.wheel(pane, { deltaY: -100 });
  fireEvent.scroll(pane);
  click('Leave');
  layoutShift = 50;
  pane.scrollTop = 0;
  click('Return');
  await ready();
  await waitFor(() => expect(pane.scrollTop).toBe(1250));
  expect(centers).toEqual([]);
});
