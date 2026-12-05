import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import SubscriptionUsagePanel from '@/modules/chat/modals/SubscriptionUsagePanel';
import type { SubscriptionUsageReport } from '@/shared/types';

const subscriptionUsage = vi.hoisted(() => vi.fn());

const auth = vi.hoisted(() => ({ user: {} }));
vi.mock('@/modules/auth', () => ({ useAuth: () => auth }));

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

const report: SubscriptionUsageReport = {
  subscriptions: [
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
  ],
};

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('SubscriptionUsagePanel', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    auth.user = {};
    subscriptionUsage.mockReset();
    subscriptionUsage.mockImplementation(async provider => jsonResponse({ success: true, data: report.subscriptions.find(entry => entry.provider === provider) }));
  });

  afterEach(() => {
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

  it('refresh asks the server to bypass its cache', async () => {
    const { getByText, getByRole } = render(<SubscriptionUsagePanel />);
    await waitFor(() => getByText('Google AI Pro'));
    fireEvent.click(getByRole('button', { name: /chat:subscriptionUsage.refresh/ }));
    await waitFor(() => assert.equal(subscriptionUsage.mock.calls.length, 6));
    assert.equal(subscriptionUsage.mock.calls[3][1], true);
  });

  it('renders quotas independently, releases refresh before the tier arrives and restores the last snapshot on reopen', async () => {
    const slowQuota = deferredResponse();
    const slowTier = deferredResponse();
    const agy = report.subscriptions[0];
    subscriptionUsage.mockImplementation(async (provider, _refresh, tier) => {
      if (provider === 'codex') return slowQuota.promise;
      if (provider === 'antigravity' && tier) return slowTier.promise;
      return jsonResponse({ data: provider === 'antigravity' ? { ...agy, plan: null } : report.subscriptions[2] });
    });
    const first = render(<SubscriptionUsagePanel />);
    await first.findByText('92%');
    assert.equal(first.queryByText('Google AI Pro'), null);
    slowQuota.reject(new Error('offline'));
    await first.findByText('chat:subscriptionUsage.loadFailed');
    assert.equal((first.getByRole('button') as HTMLButtonElement).disabled, false);
    slowTier.resolve(jsonResponse({ data: agy }));
    await first.findByText('Google AI Pro');
    first.unmount();
    subscriptionUsage.mockImplementation(() => new Promise(() => {}));
    const reopened = render(<SubscriptionUsagePanel />);
    reopened.getByText('Google AI Pro');
    reopened.getByText('92%');
  });

  it('reports a failed request instead of loading forever', async () => {
    subscriptionUsage.mockImplementation(async () => {
      throw new Error('offline');
    });
    const { getAllByText } = render(<SubscriptionUsagePanel />);
    await waitFor(() => assert.equal(getAllByText('chat:subscriptionUsage.loadFailed').length, 3));
  });
});
