import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';

function CurrentPath() {
  return <output>{useLocation().pathname}</output>;
}

function verifyAssistantNavigation() {
  const assistantLinks = screen
    .getAllByRole('link')
    .filter((link) => link.getAttribute('href') === '/assistant');
  expect(assistantLinks.length).toBeGreaterThan(0);
  expect(screen.getByRole('status').textContent).toBe('/');
  expect(fireEvent.click(assistantLinks[0])).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/assistant');
  expect(fireEvent.click(assistantLinks[0])).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/assistant');
}

const t = ((key: string) => key) as TFunction;
test('expanded sidebar elevates assistant to header, footer retains settings and schedules, and collapsed sidebar keeps top assistant icon', () => {
  const actions = {
    onShowSettings: vi.fn(),
    onShowVersionModal: vi.fn(),
    updateAvailable: false,
    restartRequired: false,
    t,
  };
  render(
    <MemoryRouter>
      <CurrentPath />
      <SidebarHeader
        isPWA={false}
        isMobile={false}
        isLoading={false}
        projectsCount={1}
        runningSessionsCount={0}
        archivedSessionsCount={0}
        isArchivedSessionsLoading={false}
        searchFilter=""
        onSearchFilterChange={vi.fn()}
        onClearSearchFilter={vi.fn()}
        searchMode="projects"
        onSearchModeChange={vi.fn()}
        onRefresh={vi.fn()}
        isRefreshing={false}
        onCreateProject={vi.fn()}
        onCollapseSidebar={vi.fn()}
        t={t}
      />
      <SidebarFooter {...actions} currentVersion="1.37.7" releaseInfo={null} latestVersion={null} />
    </MemoryRouter>,
  );
  expect(screen.queryByText('actions.reportIssue')).toBeNull();
  expect(screen.queryByText('actions.joinCommunity')).toBeNull();
  expect(screen.getAllByText('actions.settings')).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'schedules:title' })).toBeTruthy();
  verifyAssistantNavigation();
  cleanup();

  // Footer alone should no longer render the assistant link.
  render(
    <MemoryRouter>
      <SidebarFooter {...actions} currentVersion="1.37.7" releaseInfo={null} latestVersion={null} />
    </MemoryRouter>,
  );
  expect(screen.queryAllByRole('link').filter((link) => link.getAttribute('href') === '/assistant')).toHaveLength(0);
  cleanup();

  render(<MemoryRouter><CurrentPath /><SidebarCollapsed {...actions} onExpand={vi.fn()} /></MemoryRouter>);
  verifyAssistantNavigation();
  expect(screen.queryByRole('link', { name: 'actions.reportIssue' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'actions.joinCommunity' })).toBeNull();
  expect(screen.getByRole('button', { name: 'actions.settings' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'schedules:title' })).toBeTruthy();
});
