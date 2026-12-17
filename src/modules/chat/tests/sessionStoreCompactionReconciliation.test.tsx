import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const createRow = (overrides: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: 'msg-1',
  kind: 'text',
  role: 'assistant',
  provider: 'pi',
  sessionId: 'pi-session-1',
  content: '',
  timestamp: '2026-01-01T00:00:01.000Z',
  ...overrides,
} as NormalizedMessage);

const BASE_HISTORY: NormalizedMessage[] = [
  createRow({ id: 'u1', role: 'user', content: 'Summarize the repo', timestamp: '2026-01-01T00:00:01.000Z' }),
  createRow({ id: 'a1', role: 'assistant', content: 'Here is the summary.', timestamp: '2026-01-01T00:00:02.000Z' }),
];

const mockServerHistory = (messages: NormalizedMessage[]) => {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
};

beforeEach(() => {
  sessionMessages.mockReset();
  mockServerHistory(BASE_HISTORY);
});

afterEach(() => {
  vi.resetModules();
});

async function loadPiSessionStore(initialHistory = BASE_HISTORY) {
  mockServerHistory(initialHistory);
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());
  await act(async () => {
    await view.result.current.fetchFromServer('pi-session-1', { limit: 20, offset: 0 });
  });
  return view;
}

describe('useSessionStore compaction live-to-history reconciliation', () => {
  it('keeps one completed OpenCode row and summary across replay and a stale running refresh', async () => {
    const { normalizedToChatMessages } = await import('@/modules/chat/hooks/useChatMessages');
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    const base = { provider: 'opencode', sessionId: 'oc', id: 'msg_compact_0' } as const;
    const running = createRow({ ...base, content: 'Compacting conversation…', compact: { phase: 'running' } });
    const done = createRow({ ...base, content: 'Context compacted · 0.0s', compact: { phase: 'done' } });
    const summary = createRow({ ...base, id: 'msg_compact_0:summary', content: '## Objective', isCompactSummary: true });
    const check = (title: string) => {
      const messages = result.current.getMessages('oc');
      assert.deepEqual(messages.map(row => row.id), [base.id, summary.id]);
      const rows = normalizedToChatMessages(messages);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, title);
      assert.equal(rows[0].compactSummary, summary.content);
    };
    act(() => {
      for (const row of [running, done, summary, done, summary]) result.current.appendRealtime('oc', row);
    });
    check(done.content!);
    mockServerHistory([running]);
    await act(async () => { await result.current.refreshLatestFromServer('oc'); });
    check(done.content!);
    mockServerHistory([{ ...done, content: 'Context compacted' }, { ...summary }]);
    await act(async () => { await result.current.refreshLatestFromServer('oc'); });
    check('Context compacted');
  });

  it('prunes live compact row, live summary, and optimistic /compact bubble when a newly persisted compact row arrives', async () => {
    const { result } = await loadPiSessionStore();

    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_1700000000',
        role: 'user',
        content: '/compact focus on auth',
        timestamp: '2026-01-01T00:00:03.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:live-uuid',
        content: 'Context compacted · 82.1k → 12.4k tokens · 1.2s',
        compact: { phase: 'done', trigger: 'manual', preTokens: 82_100, postTokens: 12_400, durationMs: 1200 },
        timestamp: '2026-01-01T00:00:04.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction-summary:live-uuid',
        content: 'Compacted summary body',
        isCompactSummary: true,
        timestamp: '2026-01-01T00:00:04.100Z',
      }));
    });

    const persistedHistory = [
      ...BASE_HISTORY,
      createRow({
        id: 'pi-compaction:entry-42',
        content: 'Context compacted · 82.1k tokens',
        compact: { phase: 'done', trigger: 'manual', preTokens: 82_100 },
        timestamp: '2026-01-01T00:00:04.500Z',
      }),
      createRow({
        id: 'pi-compaction-summary:entry-42',
        content: 'Compacted summary body',
        isCompactSummary: true,
        timestamp: '2026-01-01T00:00:04.600Z',
      }),
    ];
    mockServerHistory(persistedHistory);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    const merged = result.current.getMessages('pi-session-1');
    assert.deepEqual(
      merged.map((message) => message.id),
      ['u1', 'a1', 'pi-compaction:entry-42', 'pi-compaction-summary:entry-42'],
    );
  });

  it('keeps live running/failed compaction rows and optimistic /compact bubble when no newly persisted compact row exists', async () => {
    const historyWithOlderCompaction = [
      ...BASE_HISTORY,
      createRow({
        id: 'pi-compaction:older-entry',
        content: 'Context compacted · 50k tokens',
        compact: { phase: 'done', trigger: 'auto', preTokens: 50_000 },
        timestamp: '2026-01-01T00:00:02.500Z',
      }),
    ];
    const { result } = await loadPiSessionStore(historyWithOlderCompaction);

    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_1700000001',
        role: 'user',
        content: '/compact',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:live-running',
        content: 'Compacting conversation…',
        compact: { phase: 'running', trigger: 'manual' },
        timestamp: '2026-01-01T00:00:05.100Z',
      }));
    });

    // Server refresh returns the same history (only the already-known older compaction).
    mockServerHistory(historyWithOlderCompaction);
    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi-compaction:older-entry', 'local_1700000001', 'pi-compaction:live-running'],
    );

    // A failed compaction also stays visible until a persisted compaction replaces it.
    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:live-running',
        content: 'Compaction failed: context still too large',
        compact: { phase: 'failed', trigger: 'manual', error: 'context still too large' },
        timestamp: '2026-01-01T00:00:05.500Z',
      }));
    });

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    const failedRow = result.current
      .getMessages('pi-session-1')
      .find((message) => message.id === 'pi-compaction:live-running');
    assert.equal(failedRow?.compact?.phase, 'failed');
  });

  it('does not prune non-/compact optimistic user messages when a newly persisted compact row arrives', async () => {
    const { result } = await loadPiSessionStore();

    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_normal',
        role: 'user',
        content: 'Please continue with the refactor',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:live-auto',
        content: 'Context compacted · 82.1k → 12.4k tokens · 1.2s',
        compact: { phase: 'done', trigger: 'auto', preTokens: 82_100, postTokens: 12_400 },
        timestamp: '2026-01-01T00:00:04.000Z',
      }));
    });

    mockServerHistory([
      ...BASE_HISTORY,
      createRow({
        id: 'pi-compaction:entry-99',
        content: 'Context compacted · 82.1k tokens',
        compact: { phase: 'done', trigger: 'auto', preTokens: 82_100 },
        timestamp: '2026-01-01T00:00:04.500Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi-compaction:entry-99', 'local_normal'],
    );
  });

  it('prunes both live thinking and assistant text rows on a Pi reasoning turn without duplicating either', async () => {
    const { result } = await loadPiSessionStore();

    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_user_2',
        role: 'user',
        content: 'Explain why this fails',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-thinking-uuid',
        kind: 'thinking',
        role: 'assistant',
        content: 'Let me trace the branch carefully.',
        timestamp: '2026-01-01T00:00:05.100Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-text-uuid',
        kind: 'text',
        role: 'assistant',
        content: 'It fails because of a null check.',
        timestamp: '2026-01-01T00:00:05.200Z',
      }));
    });

    mockServerHistory([
      ...BASE_HISTORY,
      createRow({
        id: 'pi:u2:user',
        role: 'user',
        content: 'Explain why this fails',
        timestamp: '2026-01-01T00:00:05.000Z',
      }),
      createRow({
        id: 'pi:a2:thinking:0',
        kind: 'thinking',
        role: 'assistant',
        content: 'Let me trace the branch carefully.',
        timestamp: '2026-01-01T00:00:06.000Z',
      }),
      createRow({
        id: 'pi:a2:text:1',
        kind: 'text',
        role: 'assistant',
        content: 'It fails because of a null check.',
        timestamp: '2026-01-01T00:00:06.000Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    const merged = result.current.getMessages('pi-session-1');
    assert.deepEqual(
      merged.map((message) => message.id),
      ['u1', 'a1', 'pi:u2:user', 'pi:a2:thinking:0', 'pi:a2:text:1'],
    );
  });

  it('does not let fetchMore loading an older compaction prune an active live compaction row', async () => {
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: BASE_HISTORY, total: 4, hasMore: true } }),
    });
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());
    await act(async () => {
      await result.current.fetchFromServer('pi-session-1', { limit: 2, offset: 0 });
    });

    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_compact_live',
        role: 'user',
        content: '/compact',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:live-active',
        content: 'Compacting conversation…',
        compact: { phase: 'running', trigger: 'manual' },
        timestamp: '2026-01-01T00:00:05.100Z',
      }));
    });

    const olderPage = [
      createRow({ id: 'u0', role: 'user', content: 'Earlier prompt', timestamp: '2026-01-01T00:00:00.100Z' }),
      createRow({
        id: 'pi-compaction:ancient',
        content: 'Context compacted · 40k tokens',
        compact: { phase: 'done', trigger: 'auto', preTokens: 40_000 },
        timestamp: '2026-01-01T00:00:00.500Z',
      }),
    ];
    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: olderPage, total: 4, hasMore: false } }),
    });

    await act(async () => {
      await result.current.fetchMore('pi-session-1', { limit: 2 });
    });

    const ids = result.current.getMessages('pi-session-1').map((message) => message.id);
    assert.ok(ids.includes('pi-compaction:ancient'));
    assert.ok(ids.includes('local_compact_live'));
    assert.ok(ids.includes('pi-compaction:live-active'));
  });

  it('ignores retained failed /compact optimistic bubbles when aligning subsequent turns', async () => {
    const { result } = await loadPiSessionStore();

    act(() => {
      // A failed /compact bubble remains visible in realtimeMessages.
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_failed_compact',
        role: 'user',
        content: '/compact',
        timestamp: '2026-01-01T00:00:03.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'pi-compaction:failed',
        content: 'Compaction failed: too small',
        compact: { phase: 'failed', trigger: 'manual', error: 'too small' },
        timestamp: '2026-01-01T00:00:03.100Z',
      }));
      // Next real turn arrives.
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_real_turn',
        role: 'user',
        content: 'Next real question',
        timestamp: '2026-01-01T00:00:04.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-reply-after-failed-compact',
        kind: 'text',
        role: 'assistant',
        content: 'Direct answer',
        timestamp: '2026-01-01T00:00:04.500Z',
      }));
    });

    mockServerHistory([
      ...BASE_HISTORY,
      createRow({
        id: 'pi:u2',
        role: 'user',
        content: 'Next real question',
        timestamp: '2026-01-01T00:00:04.000Z',
      }),
      createRow({
        id: 'pi:a2',
        role: 'assistant',
        content: 'Direct answer',
        timestamp: '2026-01-01T00:00:04.800Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    const merged = result.current.getMessages('pi-session-1');
    const answers = merged.filter((message) => message.content === 'Direct answer');
    assert.equal(answers.length, 1);
    assert.equal(answers[0]?.id, 'pi:a2');
  });

  it('reconciles Pi live steer user echoes against persisted pi:<entryId> rows without duplicating steer or subsequent thinking turns', async () => {
    const { result } = await loadPiSessionStore();

    // Live turn 2 with a mid-turn Pi steer (UUID id + steerMessageId).
    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_user_turn2',
        role: 'user',
        content: 'Start the migration',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: '550e8400-e29b-41d4-a716-446655440000',
        steerMessageId: '550e8400-e29b-41d4-a716-446655440000',
        role: 'user',
        content: 'Keep backwards compatibility',
        timestamp: '2026-01-01T00:00:06.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-thinking-steer',
        kind: 'thinking',
        role: 'assistant',
        content: 'Checking compatibility constraints.',
        timestamp: '2026-01-01T00:00:06.100Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-text-steer',
        kind: 'text',
        role: 'assistant',
        content: 'Migrated with full backwards compatibility.',
        timestamp: '2026-01-01T00:00:06.200Z',
      }));
    });

    const afterSteerHistory = [
      ...BASE_HISTORY,
      createRow({
        id: 'pi:u2',
        role: 'user',
        content: 'Start the migration',
        timestamp: '2026-01-01T00:00:05.000Z',
      }),
      createRow({
        id: 'pi:u3',
        role: 'user',
        content: 'Keep backwards compatibility',
        timestamp: '2026-01-01T00:00:06.050Z',
      }),
      createRow({
        id: 'pi:a3:thinking:0',
        kind: 'thinking',
        role: 'assistant',
        content: 'Checking compatibility constraints.',
        timestamp: '2026-01-01T00:00:07.000Z',
      }),
      createRow({
        id: 'pi:a3:text:1',
        kind: 'text',
        role: 'assistant',
        content: 'Migrated with full backwards compatibility.',
        timestamp: '2026-01-01T00:00:07.000Z',
      }),
    ];
    mockServerHistory(afterSteerHistory);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi:u2', 'pi:u3', 'pi:a3:thinking:0', 'pi:a3:text:1'],
    );

    // Subsequent reasoning turn after steer also reconciles with zero duplicates.
    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_user_turn4',
        role: 'user',
        content: 'Run verification',
        timestamp: '2026-01-01T00:00:10.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-thinking-turn4',
        kind: 'thinking',
        role: 'assistant',
        content: 'Verifying test output.',
        timestamp: '2026-01-01T00:00:10.100Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-text-turn4',
        kind: 'text',
        role: 'assistant',
        content: 'All checks passed.',
        timestamp: '2026-01-01T00:00:10.200Z',
      }));
    });

    mockServerHistory([
      ...afterSteerHistory,
      createRow({
        id: 'pi:u4',
        role: 'user',
        content: 'Run verification',
        timestamp: '2026-01-01T00:00:10.000Z',
      }),
      createRow({
        id: 'pi:a4:thinking:0',
        kind: 'thinking',
        role: 'assistant',
        content: 'Verifying test output.',
        timestamp: '2026-01-01T00:00:11.000Z',
      }),
      createRow({
        id: 'pi:a4:text:1',
        kind: 'text',
        role: 'assistant',
        content: 'All checks passed.',
        timestamp: '2026-01-01T00:00:11.000Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi:u2', 'pi:u3', 'pi:a3:thinking:0', 'pi:a3:text:1', 'pi:u4', 'pi:a4:thinking:0', 'pi:a4:text:1'],
    );
  });

  it('drops replayed Pi steer echoes on mid-run reload when serverMessages already has the persisted steer row', async () => {
    const historyAlreadyContainingSteer = [
      ...BASE_HISTORY,
      createRow({
        id: 'pi:u2',
        role: 'user',
        content: 'Start migration',
        timestamp: '2026-01-01T00:00:05.000Z',
      }),
      createRow({
        id: 'pi:u3',
        role: 'user',
        content: 'Keep compat',
        timestamp: '2026-01-01T00:00:06.050Z',
      }),
    ];
    const { result } = await loadPiSessionStore(historyAlreadyContainingSteer);

    // Subscribe replays buffered steer event + live thinking/text for the in-flight run.
    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'steer-replay-uuid-1',
        steerMessageId: 'steer-replay-uuid-1',
        role: 'user',
        content: 'Keep compat',
        timestamp: '2026-01-01T00:00:06.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-thinking-replay',
        kind: 'thinking',
        role: 'assistant',
        content: 'Analyzing compat.',
        timestamp: '2026-01-01T00:00:06.200Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-text-replay',
        kind: 'text',
        role: 'assistant',
        content: 'Compat verified.',
        timestamp: '2026-01-01T00:00:06.300Z',
      }));
    });

    // No duplicate steer bubble even while turn is still running.
    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi:u2', 'pi:u3', 'live-thinking-replay', 'live-text-replay'],
    );

    mockServerHistory([
      ...historyAlreadyContainingSteer,
      createRow({
        id: 'pi:a3:thinking:0',
        kind: 'thinking',
        role: 'assistant',
        content: 'Analyzing compat.',
        timestamp: '2026-01-01T00:00:07.000Z',
      }),
      createRow({
        id: 'pi:a3:text:1',
        kind: 'text',
        role: 'assistant',
        content: 'Compat verified.',
        timestamp: '2026-01-01T00:00:07.000Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    assert.deepEqual(
      result.current.getMessages('pi-session-1').map((message) => message.id),
      ['u1', 'a1', 'pi:u2', 'pi:u3', 'pi:a3:thinking:0', 'pi:a3:text:1'],
    );
  });

  it('does not let unpersisted handled slash steers or handled prompts shift turn ordinals for thinking/text pruning', async () => {
    const { result } = await loadPiSessionStore();

    act(() => {
      // Turn 2 starts and receives a `handled` slash steer that never writes a `role: 'user'` row to JSONL.
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_turn2_prompt',
        role: 'user',
        content: 'Check deployment',
        timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'steer-handled-uuid',
        steerMessageId: 'steer-handled-uuid',
        role: 'user',
        content: '/custom-ext-cmd',
        timestamp: '2026-01-01T00:00:05.100Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-thinking-turn2',
        kind: 'thinking',
        role: 'assistant',
        content: 'Inspecting deployment logs.',
        timestamp: '2026-01-01T00:00:05.200Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-text-turn2',
        kind: 'text',
        role: 'assistant',
        content: 'Deployment is healthy.',
        timestamp: '2026-01-01T00:00:05.300Z',
      }));
    });

    mockServerHistory([
      ...BASE_HISTORY,
      createRow({
        id: 'pi:u2',
        role: 'user',
        content: 'Check deployment',
        timestamp: '2026-01-01T00:00:05.000Z',
      }),
      createRow({
        id: 'pi:a2:thinking:0',
        kind: 'thinking',
        role: 'assistant',
        content: 'Inspecting deployment logs.',
        timestamp: '2026-01-01T00:00:06.000Z',
      }),
      createRow({
        id: 'pi:a2:text:1',
        kind: 'text',
        role: 'assistant',
        content: 'Deployment is healthy.',
        timestamp: '2026-01-01T00:00:06.000Z',
      }),
    ]);

    await act(async () => {
      await result.current.refreshLatestFromServer('pi-session-1');
    });

    const merged = result.current.getMessages('pi-session-1');
    assert.equal(merged.filter((m) => m.kind === 'thinking').length, 1);
    assert.equal(merged.filter((m) => m.content === 'Deployment is healthy.').length, 1);
  });

  it('does not drop a brand-new live Pi steer matching an earlier completed turn prompt within the 10s skew window', async () => {
    const priorCompletedTurn = [
      createRow({
        id: 'pi:u1',
        role: 'user',
        content: 'continue',
        timestamp: '2026-01-01T00:00:00.100Z',
      }),
      createRow({
        id: 'pi:a1',
        role: 'assistant',
        content: 'Step 1 done.',
        timestamp: '2026-01-01T00:00:03.000Z',
      }),
    ];
    const { result } = await loadPiSessionStore(priorCompletedTurn);

    // 4 seconds later, user starts Turn 2 and sends a mid-turn steer with the same text "continue" (within 10s of pi:u1).
    act(() => {
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'local_turn2',
        role: 'user',
        content: 'Start step 2',
        timestamp: '2026-01-01T00:00:04.000Z',
      }));
      result.current.appendRealtime('pi-session-1', createRow({
        id: 'live-steer-continue-uuid',
        steerMessageId: 'live-steer-continue-uuid',
        role: 'user',
        content: 'continue',
        timestamp: '2026-01-01T00:00:08.000Z',
      }));
    });

    const ids = result.current.getMessages('pi-session-1').map((message) => message.id);
    assert.deepEqual(ids, ['pi:u1', 'pi:a1', 'local_turn2', 'live-steer-continue-uuid']);
  });
});
