import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, test, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';

function CurrentPath() {
  const location = useLocation();
  if (location.pathname === '/roz') expect(location.state).toEqual({ rozChat: true });
  return <output>{location.pathname}</output>;
}

function verifyRozNavigation() {
  const rozLinks = screen.getAllByRole('link').filter(link => link.getAttribute('href')?.startsWith('/'));
  expect(rozLinks.length).toBeGreaterThan(0);
  for (const link of rozLinks) expect(link.getAttribute('href')).toBe('/roz');
  expect(screen.getByRole('status').textContent).toBe('/');
  expect(fireEvent.click(rozLinks[0])).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/roz');
  expect(fireEvent.click(rozLinks[0])).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('/roz');
}

const t = ((key: string) => key) as TFunction;
test('expanded sidebar elevates assistant to header, footer retains settings, and collapsed sidebar keeps top assistant icon', () => {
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
  verifyRozNavigation();
  expect(document.querySelector('a button')).toBeNull();
  expect(document.querySelector('a + button[aria-haspopup="dialog"]')).toBeTruthy();
  cleanup();

  // Footer alone should no longer render the Roz link.
  render(
    <MemoryRouter>
      <SidebarFooter {...actions} currentVersion="1.37.7" releaseInfo={null} latestVersion={null} />
    </MemoryRouter>,
  );
  expect(screen.queryAllByRole('link').filter((link) => link.getAttribute('href') === '/roz')).toHaveLength(0);
  cleanup();

  render(<MemoryRouter><CurrentPath /><SidebarCollapsed {...actions} onExpand={vi.fn()} /></MemoryRouter>);
  verifyRozNavigation();
  expect(screen.queryByRole('link', { name: 'actions.reportIssue' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'actions.joinCommunity' })).toBeNull();
  expect(screen.getByRole('button', { name: 'actions.settings' })).toBeTruthy();
});
