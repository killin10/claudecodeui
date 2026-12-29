import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { api } from '@/shared/api';
import type { ChatHostExtension } from '@/shared/types';
import type * as Drafts from '@/shared/chatDrafts';
import { appendQueuedMessage, readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import { readInputHistory } from '@/modules/chat/hooks/useInputHistory';

vi.mock('@/shared/chatDrafts', async (importOriginal) => ({
  ...(await importOriginal<typeof Drafts>()),
  appendQueuedMessage: vi.fn(),
}));
afterEach(() => {
  resetChatDrafts();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountComposer(loading: boolean, host: boolean, scope?: string, sessionId = 'one') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(url.includes('capabilities') ? { success: true, data: { providers: [] } } : []),
    ),
  );
  const sendMessage = vi.fn();
  const accepted = vi.fn();
  const compose = vi.fn(async (body: string) => 'REF ' + body);
  const extension: ChatHostExtension = { draftScope: scope, draftReference: { session: 'one', bar: <i />, compose, accepted } };
  const args: Parameters<typeof useChatComposerState>[0] = {
    selectedProject: { projectId: 'test', displayName: 'test', fullPath: '/project' },
    selectedSession: { id: 'one' },
    currentSessionId: 'one',
    provider: sessionId === 'one' ? 'pi' : 'antigravity',
    supportsSteering: true,
    permissionMode: 'default',
    cyclePermissionMode: vi.fn(),
    resolvePermissionModeForProvider: () => 'default',
    currentProviderModel: 'test',
    currentProviderEffort: 'medium',
    isLoading: loading,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage,
    onSessionProcessing: vi.fn(),
    scrollToBottom: vi.fn(),
    addMessage: vi.fn(),
    setIsUserScrolledUp: vi.fn(),
    setPendingPermissionRequests: vi.fn(),
  };
  const view = renderHook(
    (session: string) =>
      useChatComposerState({
        ...args,
        selectedSession: { id: session },
        currentSessionId: session,
      }),
    {
      initialProps: sessionId,
      wrapper: ({ children }) => (
        <ChatHostExtensionContext.Provider value={host ? extension : undefined}>
          {children}
        </ChatHostExtensionContext.Provider>
      ),
    },
  );
  const type = (body: string) => act(() => view.result.current.setInput(body));
  const submit = (queued?: Parameters<typeof view.result.current.handleSubmit>[1]) =>
    act(async () => {
      await view.result.current.handleSubmit({ preventDefault: vi.fn() } as never, queued);
    });
  return { args, sendMessage, view, compose, accepted, submit, type, extension };
}

function composer(loading = false, host = true) {
  const mounted = mountComposer(loading, host);
  mounted.type('draft');
  return mounted;
}

test.each(['accept', 'reject', 'switch', 'echoed'])('inline receipt waits before echo: %s', async outcome => {
  const { view, args, sendMessage } = mountComposer(false, false);
  let release!: (ok: boolean) => void;
  let copies = 0;
  args.userMessageCount = () => copies;
  view.rerender('one');
  const pending = view.result.current.sendHostText('Continue', { receipt: 'private' }, (send, onAccepted) => {
    send();
    return new Promise<void>(resolve => {
      release = ok => {
        if (ok) onAccepted();
        resolve();
      };
    });
  });
  await act(async () => {});
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(args.addMessage).not.toHaveBeenCalled();
  expect(args.onSessionProcessing).not.toHaveBeenCalled();
  if (outcome === 'switch') view.rerender('two');
  if (outcome === 'echoed') copies++;
  await act(async () => { release(outcome !== 'reject'); await pending; });
  expect(args.addMessage).toHaveBeenCalledTimes(outcome === 'accept' ? 1 : 0);
  if (outcome === 'reject') expect(args.onSessionProcessing).not.toHaveBeenCalled();
  else expect(args.onSessionProcessing).toHaveBeenCalledExactlyOnceWith('one', { statusText: null, canInterrupt: true });
  expect(view.result.current.input).toBe('');
  expect(readInputHistory('one')).toEqual([]);
});

test.each([true, false])('host metadata follows a plain draft without entering its text (busy: %s)', async busy => {
  const { args, sendMessage, compose, extension, submit, view } = composer(busy);
  const options = { rozMessageReply: { body: 'original', session: 'one' } };
  extension.draftReference!.options = options;
  extension.restoreReference = vi.fn();
  compose.mockImplementation(async value => value);
  vi.mocked(appendQueuedMessage).mockImplementationOnce(async (_key, draft) => ({ queuedMessage: draft, appended: false }) as never);
  await submit();
  const sent = busy ? view.result.current.queuedDraft : sendMessage.mock.calls[0][0];
  expect(sent.content).toBe('draft');
  expect(sent.options).toMatchObject(options);
  if (busy) {
    act(() => view.result.current.editQueuedDraft());
    expect(extension.restoreReference).toHaveBeenCalledWith(expect.objectContaining(options));
  } else expect(args.addMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'draft', hostReference: options }));
});

test('host attaches once only on successful ordinary send, never on a queued retry', async () => {
  const { sendMessage, compose, accepted, submit, view } = composer();
  sendMessage.mockReturnValueOnce(false);
  await submit();
  expect(accepted).not.toHaveBeenCalled();
  expect(view.result.current.input).toBe('draft');
  await submit();
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'REF draft' }));
  expect(accepted).toHaveBeenCalledTimes(1);
  await submit({ content: 'REF draft', attachments: [], uploadedAttachments: [] });
  expect(compose).toHaveBeenCalledTimes(2);
  expect(readInputHistory('one')).toEqual(['draft']);
  expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'REF draft' }));
});
test('failed persistence restores plain text and keeps the reference; queue snapshots it once', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { view, accepted, submit } = composer(true);
  vi.mocked(appendQueuedMessage).mockRejectedValueOnce(Error('offline'));
  await submit();
  expect(view.result.current.input).toBe('draft');
  expect(accepted).not.toHaveBeenCalled();
  vi.mocked(appendQueuedMessage).mockImplementationOnce(
    async (_key, draft) => ({ queuedMessage: draft, appended: false }) as never,
  );
  await submit();
  expect(view.result.current.queuedDraft?.content).toBe('REF draft');
  expect(accepted).toHaveBeenCalledTimes(1);
});
test('side questions, steering and slash commands never borrow host context', async () => {
  const { type, view, compose, submit, accepted } = composer();
  type('/btw why?');
  await submit();
  type('steer');
  await act(async () => {
    await view.result.current.handleSendMenuChoice('steer');
  });
  expect(compose).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
});
test('admission refusal or a superseded draft never clears new input', async () => {
  const { view, submit, extension, type, accepted } = composer();
  extension.draftReference!.dispatch = async () => false;
  await submit();
  expect(accepted).not.toHaveBeenCalled();
  expect(view.result.current.input).toBe('draft');
  extension.draftReference!.dispatch = async () => {
    view.result.current.setInput('newer');
    return true;
  };
  await submit();
  expect(accepted).toHaveBeenCalledOnce();
  expect(view.result.current.input).toBe('newer');
  type('reset');
});
test.each(['', 'later edit'])('receipt after navigation only cleans the submitted draft: %s', async (edited) => {
  const { args, view, extension, accepted, type } = composer();
  let release!: (ok: boolean) => void;
  const receipt = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const dispatch = vi.fn(() => receipt);
  extension.draftReference!.dispatch = dispatch;
  const file = new File(['body'], 'note.txt', { type: 'text/plain' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(
        url === '/api/assets/files' ? { attachments: [{ path: '/assets/note.txt', mimeType: 'text/plain' }] } : [],
      ),
    ),
  );
  act(() => view.result.current.setAttachedFiles([file]));
  let sending!: Promise<void>;
  await act(async () => {
    sending = view.result.current.handleSubmit({ preventDefault: vi.fn() } as never);
  });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(readDraftText('one')).toBe('draft');
  view.rerender('two');
  type('other session');
  if (edited) writeDraftText('one', edited);
  const otherFile = new File(['next'], 'new.txt');
  act(() => view.result.current.setAttachedFiles([file, otherFile]));
  await act(async () => {
    release(true);
    await sending;
  });
  expect(accepted).toHaveBeenCalledOnce();
  expect(args.addMessage).not.toHaveBeenCalled();
  expect(args.setIsUserScrolledUp).not.toHaveBeenCalled();
  expect(args.onSessionProcessing).toHaveBeenCalledWith('one', expect.anything());
  expect(readInputHistory('one').at(-1)).toBe('draft');
  expect(view.result.current.attachedFiles).toEqual([otherFile]);
  expect(readDraftText('one')).toBe(edited);
  expect(readDraftText('two')).toBe('other session');
  expect(view.result.current.input).toBe('other session');
  view.rerender('one');
  expect(view.result.current.input).toBe(edited);
});

test('upload failure keeps both draft and pending chip, without composing or sending', async () => {
  const { view, submit, sendMessage, accepted, compose } = composer();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('upload failed');
    }),
  );
  act(() => view.result.current.setAttachedFiles([new File(['text'], 'note.txt', { type: 'text/plain' })]));
  await submit();
  expect(sendMessage).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();
  expect(view.result.current.input).toBe('draft');
});
test('an edited turn does not carry a new reference', async () => {
  const { view, submit, sendMessage, accepted } = composer();
  act(() =>
    view.result.current.beginEditMessage({
      type: 'user',
      content: 'replacement',
      timestamp: 1,
      transcriptAnchorId: 't',
    }),
  );
  await submit();
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.edit-send', content: 'replacement' }));
  expect(accepted).not.toHaveBeenCalled();
});
test('logical host drafts survive binding rotation without crossing conversations', async () => {
  const { extension, type, view } = composer();
  extension.draftScope = 'roz:7:main';
  view.rerender('one');
  type('Main only');
  extension.draftScope = 'roz:7:side';
  view.rerender('two');
  expect(view.result.current.input).toBe('');
  type('Side only');
  extension.draftScope = 'roz:7:main';
  await act(async () => { view.rerender('new-binding'); });
  expect(view.result.current.input).toBe('Main only');
  expect(readDraftText('roz:7:side')).toBe('Side only');
});

test('a host upload finishing after unmount cannot dispatch or erase a newer draft', async () => {
  const { extension, view, sendMessage, type } = composer();
  extension.draftReference = undefined;
  extension.draftScope = 'roz:7:side';
  view.rerender('two');
  type('old');
  let finish!: (res: Response) => void;
  vi.spyOn(api.assets, 'uploadFiles').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  act(() => view.result.current.setAttachedFiles([new File(['text'], 'note.txt', { type: 'text/plain' })]));
  const pending = view.result.current.handleSubmit({ preventDefault: vi.fn() } as never);
  view.unmount();
  writeDraftText('roz:7:side', 'new');
  finish(Response.json({ attachments: [{ name: 'note.txt', type: 'text/plain' }] }));
  await pending;
  expect(sendMessage).not.toHaveBeenCalled();
  expect(readDraftText('roz:7:side')).toBe('new');
});

test.each([
  ['roz:7:main', 'direct'],
  ['roz:7:side', 'queue'],
  ['roz:7:side', 'steer'],
  [undefined, 'direct'],
] as const)('recall after reload: %s / %s saves the original before dispatch', async (scope, route) => {
  const text = '  first line\nsecond line  ';
  const key = scope ?? 'one';
  const { args, view, sendMessage, type, submit } = mountComposer(route !== 'direct', Boolean(scope), scope);
  type(text);
  const seen: string[][] = [];
  sendMessage.mockImplementation(() => { seen.push(readInputHistory(key)); });
  vi.mocked(args.addMessage).mockImplementation(() => { seen.push(readInputHistory(key)); });
  let pending: Promise<void> | undefined;
  let release!: () => void;
  if (route === 'queue') {
    vi.mocked(appendQueuedMessage).mockImplementationOnce((_id, draft) => new Promise(resolve => {
      seen.push(readInputHistory(key));
      release = () => resolve({ queuedMessage: draft, appended: false } as never);
    }));
    await act(async () => { pending = view.result.current.handleSubmit({ preventDefault: vi.fn() } as never); });
  } else if (route === 'steer') {
    await act(async () => { await view.result.current.handleSendMenuChoice('steer'); });
  } else {
    await submit();
  }
  expect(seen.length).toBeGreaterThan(0);
  for (const history of seen) expect(history).toEqual([text]);
  expect(readDraftText(key)).toBe('');
  if (scope) expect(readInputHistory('one')).toEqual([]);
  view.unmount();
  const next = mountComposer(false, Boolean(scope), scope, scope ? 'other-provider' : 'one');
  expect(next.view.result.current.input).toBe('');
  await act(async () => {
    next.view.result.current.handleKeyDown({
      key: 'ArrowUp', currentTarget: { value: '' }, preventDefault: vi.fn(),
    } as never);
  });
  expect(next.view.result.current.input).toBe(text);
  expect(next.sendMessage).not.toHaveBeenCalled();
  if (pending) {
    release();
    await pending;
  }
});

test.each(['direct', 'queue', 'steer'])('a failed history write keeps the draft and warns before %s', async route => {
  const scope = 'roz:7:main';
  const { args, view, sendMessage, type, submit } = mountComposer(route !== 'direct', true, scope);
  type('keep me');
  vi.mocked(appendQueuedMessage).mockClear();
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'chat-input-history') throw new DOMException('full', 'QuotaExceededError');
    write.call(this, key, value);
  });
  if (route === 'steer') {
    await act(async () => { await view.result.current.handleSendMenuChoice('steer'); });
  } else await submit();
  expect(view.result.current.input).toBe('keep me');
  expect(readDraftText(scope)).toBe('keep me');
  expect(localStorage.getItem('chat-drafts')).toContain('keep me');
  expect(view.result.current.pendingSteers).toEqual([]);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(appendQueuedMessage).not.toHaveBeenCalled();
  expect(args.addMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', content: expect.stringMatching(/history|历史/i) }));
});

test('a non-host chat still sends exactly the draft', async () => {
  const { submit, sendMessage } = composer(false, false);
  await submit();
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'draft' }));
});
