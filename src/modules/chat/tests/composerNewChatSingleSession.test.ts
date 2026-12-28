import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import { readInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { readDraftText } from '@/shared/chatDrafts';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import type { LLMProvider, PermissionMode, Project, ProjectSession, SessionEstablishedContext } from '@/shared/types';

/**
 * The first message of a brand-new chat allocates its session id with
 * `POST /api/providers/sessions` and only then sends. Nothing in the composer
 * changes while that request is out — the text stays, the send button stays
 * enabled — so on a slow server the user presses Enter (or clicks send) again.
 * Each of those submits used to allocate its own session and send the same
 * first message to it: one chat, two sessions, two agents doing the same work
 * (#1306).
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

type PendingCreate = { resolve: (response: Response) => void };

let pendingCreates: PendingCreate[] = [];
let createdCount = 0;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Answers the session gateway only when the test says so, the way a busy
// server leaves the first request hanging while the user tries again.
const releaseCreates = async (status = 201) => {
  const waiting = pendingCreates;
  pendingCreates = [];
  await act(async () => {
    for (const pending of waiting) {
      createdCount += 1;
      pending.resolve(status === 201
        ? jsonResponse({ success: true, data: { sessionId: `session-${createdCount}`, sessionName: 'hello' } }, 201)
        : jsonResponse({ success: false, error: 'boom' }, status));
    }
    // Let every awaiting submit run to its end.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const createRequests = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
  .filter(([url, init]) => String(url) === '/api/providers/sessions' && (init as RequestInit | undefined)?.method === 'POST');

const renderComposer = (initialSession: ProjectSession | null, provider: LLMProvider = 'claude', mode: PermissionMode = 'default', explicit = false) => {
  const sent: Array<{ type: string; sessionId?: string; content?: string }> = [];
  const established: string[] = [];
  const contexts: SessionEstablishedContext[] = [];
  const view = renderHook(({ session, trigger = 0 }: { session: ProjectSession | null; trigger?: number }) =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: session,
      currentSessionId: session?.id ?? null,
      newSessionTrigger: trigger,
      provider,
      permissionMode: mode,
      permissionModeExplicit: explicit,
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => mode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: false,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (message) => { sent.push(message as { type: string }); },
      onSessionEstablished: (sessionId, context) => {
        established.push(sessionId);
        contexts.push(context);
      },
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  { initialProps: { session: initialSession, trigger: 0 } as { session: ProjectSession | null; trigger?: number } });
  return { view, established, contexts, chatSends: () => sent.filter((message) => message.type === 'chat.send') };
};

const renderNewChat = () => renderComposer(null);

let fetchMock: ReturnType<typeof vi.fn>;
let pendingUploads: PendingCreate[] = [];

const uploadRequests = () => fetchMock.mock.calls
  .filter(([url, init]) => String(url) === '/api/assets/files' && (init as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  pendingCreates = [];
  pendingUploads = [];
  createdCount = 0;
  fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === '/api/providers/sessions' && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pendingCreates.push({ resolve }); });
    }
    if (String(url) === '/api/assets/files' && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pendingUploads.push({ resolve }); });
    }
    return Promise.resolve(jsonResponse(String(url).includes('capabilities') ? { success: true, data: { providers: [] } } : []));
  });
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('submitting again while the new chat\'s session is being created allocates one session and sends once', async () => {
  const { view, established, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });

  const secondSubmit = { preventDefault: vi.fn() };
  await act(async () => {
    // Enter, then Enter (or a click on send) while the first request is out.
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    void view.result.current.handleSubmit(secondSubmit as never);
  });
  assert.equal(readDraftText('project:project-1'), 'hello');
  assert.deepEqual(readInputHistory('project:project-1'), []);
  await releaseCreates();
  assert.deepEqual(readInputHistory('session-1'), ['hello']);
  assert.equal(readDraftText('project:project-1'), '');

  assert.equal(createRequests(fetchMock).length, 1, 'one POST /api/providers/sessions');
  assert.deepEqual(established, ['session-1']);
  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-1', 'hello']],
    'the first message goes to one session, once',
  );
  // The ignored submit may come from the form: without this the browser would
  // run a native form submission and reload the page.
  assert.equal(secondSubmit.preventDefault.mock.calls.length, 1);
});

test('a failed history write also leaves the draft in the newly allocated chat', async () => {
  const { view, established, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('not yet sent'); });
  const write = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'chat-input-history') throw new DOMException('denied', 'SecurityError');
    write.call(this, key, value);
  });
  try {
    await act(async () => { void view.result.current.handleSubmit({ preventDefault: vi.fn() } as never); });
    await releaseCreates();
    assert.deepEqual(chatSends(), []);
    assert.deepEqual(established, ['session-1']);
    view.rerender({ session: { id: 'session-1' } });
    assert.equal(view.result.current.input, 'not yet sent');
  } finally {
    spy.mockRestore();
  }
});

test('a failed session creation does not block the retry', async () => {
  const { view, established, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await releaseCreates(500);
  assert.equal(chatSends().length, 0);
  assert.equal(view.result.current.input, 'hello', 'the text stays for the retry');

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await releaseCreates();

  assert.equal(createRequests(fetchMock).length, 2);
  assert.deepEqual(established, ['session-2']);
  assert.deepEqual(chatSends().map((message) => message.sessionId), ['session-2']);
});

test('submitting again while an attachment uploads sends the message once', async () => {
  const { view, chatSends } = renderComposer({ id: 'session-existing' });
  const image = new File(['png'], 'shot.png', { type: 'image/png' });
  await act(async () => {
    view.result.current.setInput('look at this');
    view.result.current.handlePaste({
      clipboardData: { items: [{ type: 'image/png', getAsFile: () => image }], files: [] },
    } as never);
  });

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  await act(async () => {
    for (const pending of pendingUploads) {
      pending.resolve(jsonResponse({ attachments: [{ name: 'shot.png', mimeType: 'image/png' }] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  assert.equal(uploadRequests().length, 1, 'the attachment is uploaded once');
  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-existing', 'look at this']],
  );
});

test('a pending new chat does not hold up a submit in another session', async () => {
  const { view, chatSends } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  // The user leaves the new chat while its session is still being created.
  view.rerender({ session: { id: 'session-other' } });
  await act(async () => { view.result.current.setInput('elsewhere'); });
  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });

  assert.deepEqual(
    chatSends().map((message) => [message.sessionId, message.content]),
    [['session-other', 'elsewhere']],
  );
  await releaseCreates();
});


test('a new Codex session keeps its draft policy before navigation', async () => {
  const { view, established } = renderComposer(null, 'codex', 'bypassPermissions', true);
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
  await releaseCreates();
  assert.deepEqual(established, ['session-1']);
  assert.equal(localStorage.getItem('permissionMode-session-1'), 'bypassPermissions');
});


test('an inherited Codex default is not saved as an explicit session override', async () => {
  const { view } = renderComposer(null, 'codex', 'bypassPermissions');
  await act(async () => { view.result.current.setInput('hello'); });
  await act(async () => { void view.result.current.handleSubmit({ preventDefault: () => undefined } as never); });
  await releaseCreates();
  assert.equal(localStorage.getItem('permissionMode-session-1'), null);
});

test('the established session reports the New Session trigger its send started under', async () => {
  const { view, contexts } = renderNewChat();
  await act(async () => { view.result.current.setInput('hello'); });

  await act(async () => {
    void view.result.current.handleSubmit({ preventDefault: () => undefined } as never);
  });
  // New Session while the session gateway is still answering.
  view.rerender({ session: null, trigger: 1 });
  await releaseCreates();

  assert.equal(contexts[0]?.newSessionTrigger, 0);
});
