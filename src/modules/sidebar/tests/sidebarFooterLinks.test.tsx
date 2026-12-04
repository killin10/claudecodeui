import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';

function CurrentPath() {
  return <output>{useLocation().pathname}</output>;
}

function verifyAssistantNavigation() {
  const link = screen.getByRole('link', { name: 'assistant:title' });
  expect(screen.getByRole('status').textContent).toBe('/');
  expect(fireEvent.click(link)).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/assistant');
  expect(fireEvent.click(link)).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/assistant');
}

const t = ((key: string) => key) as TFunction;
test('expanded and collapsed sidebar omit issue/community links while retaining settings and schedules', () => {
  const actions = {
    onShowSettings: vi.fn(),
    onShowVersionModal: vi.fn(),
    updateAvailable: false,
    restartRequired: false,
    t,
  };
  render(
    <MemoryRouter><CurrentPath /><SidebarFooter {...actions} currentVersion="1.37.7" releaseInfo={null} latestVersion={null} /></MemoryRouter>,
  );
  expect(screen.queryByText('actions.reportIssue')).toBeNull();
  expect(screen.queryByText('actions.joinCommunity')).toBeNull();
  expect(screen.getAllByText('actions.settings')).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'common:schedules.title' })).toBeTruthy();
  verifyAssistantNavigation();
  cleanup();
  render(<MemoryRouter><CurrentPath /><SidebarCollapsed {...actions} onExpand={vi.fn()} /></MemoryRouter>);
  verifyAssistantNavigation();
  expect(screen.queryByRole('link', { name: 'actions.reportIssue' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'actions.joinCommunity' })).toBeNull();
  expect(screen.getByRole('button', { name: 'actions.settings' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'common:schedules.title' })).toBeTruthy();
});
