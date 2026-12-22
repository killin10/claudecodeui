import assert from 'node:assert/strict';

import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import SubscriptionUsagePanel from '@/modules/chat/modals/SubscriptionUsagePanel';
import { setActiveAuthUserKey } from '@/shared/authToken';
import { SUBSCRIPTION_PROVIDERS } from '@/shared/constants';
import type { SubscriptionUsage } from '@/shared/types';

const subscriptionUsage = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', () => ({
  api: { providers: { subscriptionUsage: subscriptionUsage } },
  readApiJson: async (response: Response) => response.json(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}${JSON.stringify(options)}` : key,
  }),
}));

const NOW = Date.parse('2026-11-09T16:00:00Z');

const subscriptions: SubscriptionUsage[] = [
  {
    provider: 'antigravity',
    status: 'ok',
    plan: 'Google AI Pro',
    observedAt: '2026-11-09T15:59:00Z',
    windows: [
      { key: 'five_hour', period: 'five_hour', scope: null, usedPercent: 92, resetsAt: '2026-11-09T18:30:00Z' },
      { key: 'seven_day', period: 'weekly', scope: 'Gemini Models', usedPercent: 40, resetsAt: '2026-11-12T16:00:00Z' },
    ],
  },
  {
    provider: 'codex',
    status: 'ok',
    plan: 'pro',
    observedAt: '2026-11-08T10:00:00Z',
    // Logged before its reset: the panel must not present 75% as current.
    windows: [{ key: 'primary', period: 'five_hour', scope: null, usedPercent: 75, resetsAt: '2026-11-08T12:00:00Z' }],
  },
  {
    provider: 'zai',
    status: 'unavailable',
    plan: null,
    observedAt: null,
    windows: [],
    message: 'GLM Coding Plan is not connected in OpenCode.',
  },
];

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('SubscriptionUsagePanel', () => {
  let nextUserId = 1;
  let currentUserKey = '';

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    currentUserKey = String(nextUserId++);
    setActiveAuthUserKey(currentUserKey);
    subscriptionUsage.mockReset();
    subscriptionUsage.mockImplementation(async provider => jsonResponse({ success: true, data: subscriptions.find(entry => entry.provider === provider) }));
  });

  afterEach(() => {
    setActiveAuthUserKey(null);
    vi.restoreAllMocks();
  });

  it('shows each window with its percentage and time to reset, and stale or missing data plainly', async () => {
    const { container, getByText, getAllByRole } = render(<SubscriptionUsagePanel />);
    await waitFor(() => getByText('Google AI Pro'));

    assert.equal(subscriptionUsage.mock.calls[0][1], false);
    const bars = getAllByRole('progressbar');
    assert.deepEqual(bars.map((bar) => bar.getAttribute('aria-valuenow')), ['92', '40', '75']);
    assert.ok(container.textContent?.includes('chat:subscriptionUsage.period.weekly · Gemini Models'));
    // 2h30m until the 5-hour reset (the duration is nested inside resetsIn, hence the escaped quotes).
    assert.ok(container.textContent?.includes('durationHours{\\"hours\\":2,\\"minutes\\":30}'));
    // 92% is in the danger band; the window that has reset since Codex logged it is greyed out, not amber.
    assert.ok(bars[0].firstElementChild?.className.includes('bg-red-500'));
    assert.ok(!bars[2].firstElementChild?.className.includes('bg-amber-500'));
    getByText('Google AI Pro');
    getByText('chat:subscriptionUsage.resetPassed');
    getByText('GLM Coding Plan is not connected in OpenCode.');
  });

  it.each([
    [null, '—', null],
    [Number.NaN, '—', null],
    [-1, '0%', 0],
    [0, '0%', 0],
    [Number.EPSILON, '<1%', Number.EPSILON],
    [0.12, '<1%', 0.12],
    [0.125, '<1%', 0.125],
    [0.4997, '<1%', 0.4997],
    [0.99, '<1%', 0.99],
    [0.999, '<1%', 0.999],
    [1, '1%', 1],
    [12.5, '13%', 12.5],
    [100, '100%', 100],
    [101, '100%', 100],
  ] as const)('shows %s as %s without rounding the progress value for any provider', async (usedPercent, label, value) => {
    // Return parsed data directly so JSON serialization cannot turn NaN into null before rendering.
    subscriptionUsage.mockImplementation(async (provider: SubscriptionUsage['provider']) => ({
      json: async () => ({
        data: {
          provider, status: 'ok', plan: null, observedAt: null,
          windows: [{
            key: 'primary', period: 'five_hour', scope: provider, usedPercent,
            resetsAt: provider === 'codex' ? '2026-11-08T12:00:00Z' : null,
          }],
        } satisfies SubscriptionUsage,
      }),
    }));
    const { findByRole } = render(<SubscriptionUsagePanel />);
    for (const provider of SUBSCRIPTION_PROVIDERS) {
      const bar = await findByRole('progressbar', { name: `chat:subscriptionUsage.period.five_hour · ${provider}` });
      const fill = bar.firstElementChild as HTMLElement;
      const text = within(bar.parentElement!).getByText(label);
      assert.equal(bar.getAttribute('aria-valuenow'), value === null ? null : String(value));
      assert.equal(fill.style.width, `${value ?? 0}%`);
      assert.equal(fill.style.minWidth, value !== null && value > 0 ? '2px' : '');
      assert.equal(text.classList.contains('line-through'), provider === 'codex');
      assert.equal(fill.classList.contains('bg-muted-foreground/30'), provider === 'codex');
    }
  });

  it('refresh asks the server to bypass its cache', async () => {
    const { getByText, getByRole } = render(<SubscriptionUsagePanel />);
    await waitFor(() => getByText('Google AI Pro'));
    fireEvent.click(getByRole('button', { name: /chat:subscriptionUsage.refresh/ }));
    await waitFor(() => assert.equal(subscriptionUsage.mock.calls.length, 6));
    assert.equal(subscriptionUsage.mock.calls[3][1], true);
  });

  it('renders quotas independently, isolates per-provider errors, and restores the last snapshot on reopen across user object re-creation', async () => {
    const slowQuota = deferredResponse();
    const agy = subscriptions[0];
    subscriptionUsage.mockImplementation(async (provider) => {
      if (provider === 'codex') return slowQuota.promise;
      return jsonResponse({ data: provider === 'antigravity' ? agy : subscriptions[2] });
    });
    const first = render(<SubscriptionUsagePanel />);
    await first.findByText('92%');
    await first.findByText('Google AI Pro');
    slowQuota.reject(new Error('offline'));
    await first.findByText('chat:subscriptionUsage.loadFailed');
    assert.equal((first.getByRole('button') as HTMLButtonElement).disabled, false);
    first.unmount();
    // Re-publishing the same account key (as when AuthContext refreshes user state) keeps the cached snapshot.
    setActiveAuthUserKey(currentUserKey);
    subscriptionUsage.mockImplementation(() => new Promise(() => {}));
    const reopened = render(<SubscriptionUsagePanel />);
    reopened.getByText('Google AI Pro');
    reopened.getByText('92%');
    reopened.unmount();

    // Switching to another account invalidates the previous user's cached snapshot.
    setActiveAuthUserKey(String(nextUserId++));
    const otherUser = render(<SubscriptionUsagePanel />);
    assert.equal(otherUser.queryByText('Google AI Pro'), null);
  });

  it('reports a failed request instead of loading forever', async () => {
    subscriptionUsage.mockImplementation(async () => {
      throw new Error('offline');
    });
    const { getAllByText } = render(<SubscriptionUsagePanel />);
    await waitFor(() => assert.equal(getAllByText('chat:subscriptionUsage.loadFailed').length, 3));
  });
});
