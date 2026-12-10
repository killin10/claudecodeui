import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';

const MODEL_OPTIONS = [
  { value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
  { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
];

describe('ComposerModelMenu', () => {
  it('renders a Manage models action that closes the menu and invokes onOpenModelLibrary', () => {
    const onOpenModelLibrary = vi.fn();
    render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="claude-sonnet-4-5"
        modelOptions={MODEL_OPTIONS}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        onOpenModelLibrary={onOpenModelLibrary}
      />,
    );

    const trigger = screen.getByRole('button', { name: /select model and reasoning effort/i });
    fireEvent.click(trigger);

    const manageItem = screen.getByRole('menuitem', { name: 'Manage models' });
    fireEvent.click(manageItem);

    expect(onOpenModelLibrary).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('omits the Manage models action when onOpenModelLibrary is not provided', () => {
    render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="claude-sonnet-4-5"
        modelOptions={MODEL_OPTIONS}
        onSelectModel={vi.fn()}
        modelsLoading={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /select model and reasoning effort/i }));
    expect(screen.queryByRole('menuitem', { name: 'Manage models' })).toBeNull();
  });

  it('shows friendly default labels instead of raw CLI sentinels while models are loading', () => {
    const { rerender } = render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="acp-default"
        modelOptions={[]}
        onSelectModel={vi.fn()}
        modelsLoading
      />,
    );

    const trigger = screen.getByRole('button', { name: /select model and reasoning effort/i });
    expect(trigger.textContent).toBe('Antigravity CLI default');
    expect(trigger.textContent).not.toContain('acp-default');

    rerender(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="pi-default"
        modelOptions={[]}
        onSelectModel={vi.fn()}
        modelsLoading
      />,
    );

    expect(trigger.textContent).toBe('Pi CLI default');
    expect(trigger.textContent).not.toContain('pi-default');
  });
});
