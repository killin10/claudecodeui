import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useOpenCodeAgentMode } from '@/modules/chat/hooks/useOpenCodeAgentMode';
import { resolveOpenCodeSessionMode } from '@/modules/chat/utils/providerPermissionPolicy';
import type { PermissionMode } from '@/shared/types';

const readAgent = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { providers: { opencodeSessionAgent: readAgent } } }));
const response = (agent: string) => ({ ok: true, json: async () => ({ success: true, data: { agent } }) });

const OPENCODE_MODES: PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan'];

beforeEach(() => readAgent.mockReset());

test('fetches native agent cleanly and resets immediately across session switches', async () => {
  readAgent.mockResolvedValueOnce(response('plan'));
  const hook = renderHook(({ id }: { id?: string }) => useOpenCodeAgentMode('opencode', id), {
    initialProps: { id: 'native' as string | undefined },
  });

  expect(hook.result.current).toEqual({ nativeAgent: null, loading: true });
  await waitFor(() => expect(hook.result.current).toEqual({ nativeAgent: 'plan', loading: false }));

  let resolveSecond!: (value: ReturnType<typeof response>) => void;
  readAgent.mockReturnValueOnce(new Promise((done) => { resolveSecond = done; }));
  hook.rerender({ id: 'two' });
  // Stale agent from the previous session is never leaked while the next session loads.
  expect(hook.result.current).toEqual({ nativeAgent: null, loading: true });

  await act(async () => resolveSecond(response('reviewer')));
  expect(hook.result.current).toEqual({ nativeAgent: 'reviewer', loading: false });
});

test('does not fetch for non-opencode providers or draft chats without a session id', () => {
  const claude = renderHook(() => useOpenCodeAgentMode('claude', 's1'));
  expect(claude.result.current).toEqual({ nativeAgent: null, loading: false });

  const draft = renderHook(() => useOpenCodeAgentMode('opencode', undefined));
  expect(draft.result.current).toEqual({ nativeAgent: null, loading: false });
  expect(readAgent).not.toHaveBeenCalled();
});

test('ignores a late response from an abandoned session after switching', async () => {
  let resolveFirst!: (value: ReturnType<typeof response>) => void;
  readAgent.mockReturnValueOnce(new Promise((done) => { resolveFirst = done; }));
  const hook = renderHook(({ id }) => useOpenCodeAgentMode('opencode', id), { initialProps: { id: 'one' } });

  readAgent.mockResolvedValueOnce(response('build'));
  hook.rerender({ id: 'two' });
  await waitFor(() => expect(hook.result.current).toEqual({ nativeAgent: 'build', loading: false }));

  await act(async () => resolveFirst(response('plan')));
  expect(hook.result.current).toEqual({ nativeAgent: 'build', loading: false });
});

test('resolveOpenCodeSessionMode maps native agent and stored approval policy deterministically', () => {
  expect(resolveOpenCodeSessionMode('acceptEdits', null, OPENCODE_MODES)).toBe('acceptEdits');
  expect(resolveOpenCodeSessionMode('acceptEdits', 'plan', OPENCODE_MODES)).toBe('plan');
  expect(resolveOpenCodeSessionMode('plan', 'build', OPENCODE_MODES)).toBe('default');
  expect(resolveOpenCodeSessionMode('bypassPermissions', 'build', OPENCODE_MODES)).toBe('bypassPermissions');
  expect(resolveOpenCodeSessionMode('unknown', null, OPENCODE_MODES)).toBe('default');
});
