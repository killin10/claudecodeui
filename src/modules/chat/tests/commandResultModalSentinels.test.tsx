import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import type { CommandModalPayload, ProviderModelActions } from '@/shared/types';

vi.mock('@/modules/chat/modals/SubscriptionUsagePanel', () => ({
  default: () => null,
}));

const noopActions: ProviderModelActions = {
  create: async () => {},
  update: async () => {},
  remove: async () => {},
  setCustomModelsOnly: async () => {},
};

const renderModal = (payload: CommandModalPayload, activeProvider: 'antigravity' | 'pi', activeProviderModel: string) =>
  render(
    <CommandResultModal
      payload={payload}
      onClose={vi.fn()}
      providerModelCatalog={{
        antigravity: {
          DEFAULT: 'acp-default',
          OPTIONS: [{ value: 'acp-default', label: 'Antigravity CLI default' }],
        },
        pi: {
          DEFAULT: 'pi-default',
          OPTIONS: [{ value: 'pi-default', label: 'Pi CLI default' }],
        },
      }}
      providerModelActions={noopActions}
      activeProvider={activeProvider}
      activeProviderModel={activeProviderModel}
      savesPickOnSession={() => true}
      onSelectProviderModel={async (_provider, model) => ({ scope: 'session', model })}
    />,
  );

describe('CommandResultModal CLI-default sentinel handling', () => {
  it('renders friendly default labels instead of raw sentinels in CostContent', () => {
    const view = renderModal(
      {
        kind: 'cost',
        data: {
          provider: 'antigravity',
          model: 'acp-default',
          tokenUsage: { used: 1200, total: 100000 },
        },
      },
      'antigravity',
      'acp-default',
    );

    expect(screen.getByText('Antigravity CLI default')).toBeTruthy();
    expect(screen.queryByText('acp-default')).toBeNull();
    view.unmount();

    renderModal(
      {
        kind: 'cost',
        data: {
          provider: 'pi',
          model: 'pi-default',
          tokenUsage: { used: 500, total: 100000 },
        },
      },
      'pi',
      'pi-default',
    );

    expect(screen.getByText('Pi CLI default')).toBeTruthy();
    expect(screen.queryByText('pi-default')).toBeNull();
  });

  it('renders friendly default labels instead of raw sentinels in StatusContent and ModelsContent', () => {
    const statusView = renderModal(
      {
        kind: 'status',
        data: {
          provider: 'pi',
          model: 'pi-default',
          version: '1.0.0',
        },
      },
      'pi',
      'pi-default',
    );
    expect(screen.getByText('Pi CLI default')).toBeTruthy();
    expect(screen.queryByText('pi-default')).toBeNull();
    statusView.unmount();

    renderModal(
      {
        kind: 'models',
        data: {
          current: { provider: 'antigravity', model: 'acp-default' },
          availableOptions: [{ value: 'acp-default', label: 'Antigravity CLI default' }],
        },
      },
      'antigravity',
      'acp-default',
    );
    expect(screen.getAllByText('Antigravity CLI default').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('acp-default')).toBeNull();
    const modelButton = screen.getByRole('button', { name: 'Select model Antigravity CLI default' });
    expect(modelButton.getAttribute('aria-label')).not.toContain('acp-default');
  });
});
