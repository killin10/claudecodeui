import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AssistantPage } from '@/modules/personal-agent/AssistantPage';
import { AssistantHeaderChip, AssistantSidebarCard } from '@/modules/personal-agent/AssistantSidebarCard';
import { AssistantPresenceProvider } from '@/modules/personal-agent/context/AssistantPresenceProvider';
import type { ServerEvent } from '@/shared/types';

const fixture = vi.hoisted(() => ({
  latestId: 10, sessionId: 'main', busy: new Set<string>(), background: new Set<string>(),
  listeners: new Set<(event: ServerEvent) => void>(), presence: vi.fn(),
}));
const subscribe = (listener: (event: ServerEvent) => void) => {
  fixture.listeners.add(listener);
  return () => fixture.listeners.delete(listener);
};
vi.mock('@/shared/context/WebSocketContext', () => ({
  useOptionalWebSocket: () => ({ subscribe, isConnected: true }),
}));
vi.mock('@/modules/auth', () => ({ useAuth: () => ({ user: { id: 7 } }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => fixture.busy,
  useBackgroundSessionIdSet: () => fixture.background,
}));
vi.mock('@/shared/api', async (original) => ({
  ...await original<Record<string, unknown>>(),
  api: { personalAgent: {
    presence: fixture.presence,
    tasks: async () => Response.json([]),
    settings: async () => Response.json({ paused: false, name: '小维' }),
  } },
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({}) }));
vi.mock('@/modules/personal-agent/AssistantTasksView', () => ({ AssistantTasksView: () => null }));
vi.mock('@/modules/personal-agent/AssistantSettings', () => ({ AssistantSettings: () => null }));
vi.mock('react-i18next', async (original) => ({
  ...await original<Record<string, unknown>>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

function Workspace() {
  const { pathname } = useLocation();
  const [tab, setTab] = useState('chat');
  return <AssistantPresenceProvider chatOpen={pathname === '/assistant' && tab === 'chat'}>
    <AssistantSidebarCard /><AssistantSidebarCard variant="collapsed" /><AssistantHeaderChip />
    <AssistantPage activeTab={tab} onSelectChat={() => setTab('chat')}>
      <button onClick={() => setTab('files')}>Files</button>
    </AssistantPage>
  </AssistantPresenceProvider>;
}
const mount = (path = '/assistant') => render(<MemoryRouter initialEntries={[path]}><Workspace /></MemoryRouter>);
const conversation = () => within(screen.getByRole('navigation')).getByRole('link', { name: /conversation/ });
const dot = () => within(conversation()).queryByRole('img', { name: 'unread' });
function emit(kind: string, eventId?: number) {
  if (eventId !== undefined) fixture.latestId = Math.max(fixture.latestId, eventId);
  act(() => fixture.listeners.forEach(listener => listener({ kind, eventId })));
}
beforeEach(() => {
  localStorage.clear();
  fixture.busy.clear();
  fixture.background.clear();
  fixture.sessionId = 'main';
  fixture.latestId = 10;
  fixture.presence.mockReset().mockImplementation(async () =>
    Response.json({ sessionId: fixture.sessionId, latestId: fixture.latestId }));
});
afterEach(() => vi.restoreAllMocks());

it('shares one binding, pulses all entries and rebinds when another executor creates a generation', async () => {
  fixture.busy.add('main');
  mount('/assistant/tasks');
  await screen.findByRole('status', { name: '' });
  await waitFor(() => expect(conversation().querySelector('[aria-label="replying"]')).toBeTruthy());
  expect(screen.getByRole('heading', { name: '小维' }).title).toBe('小维');
  const entries = screen.getAllByRole('link', { name: '小维', description: '小维 · replying' });
  expect(entries).toHaveLength(3);
  for (const entry of entries) {
    expect(entry.title).toContain('replying');
    expect(entry.querySelector('[class*="animate-pulse"]')).toBeTruthy();
  }
  expect(screen.queryByText('ready')).toBeNull();
  expect(fixture.presence).toHaveBeenCalledTimes(1);
  fixture.sessionId = 'next-generation';
  emit('assistant_session_bound');
  await screen.findByText('ready');
  expect(screen.queryAllByRole('link', { name: '小维', description: /replying/ })).toHaveLength(0);
});

it('only new incoming IDs light all entries when chat is not being viewed; opening chat acknowledges them', async () => {
  mount();
  await waitFor(() => expect(localStorage.getItem('assistant.lastRead:7')).toBe('10'));
  emit('assistant_main_turn_settled', 11);
  emit('assistant_task_event', 12);
  expect(dot()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Files' }));
  emit('assistant_task_event', 12);
  emit('assistant_task_event');
  await waitFor(() => expect(fixture.presence).toHaveBeenCalledTimes(2));
  expect(dot()).toBeNull();
  emit('assistant_task_event', 13);
  expect(dot()).toBeTruthy();
  const unreadEntries = screen.getAllByRole('link', { name: '小维', description: '小维 · unread' });
  for (const entry of unreadEntries) {
    expect(within(entry).getByRole('img', { name: 'unread' })).toBeTruthy();
  }
  expect(unreadEntries).toHaveLength(3);
  fireEvent.click(conversation());
  expect(dot()).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'common:tabs.tasks' }));
  emit('assistant_main_turn_settled', 14);
  expect(dot()).toBeTruthy();
  fireEvent.click(conversation());
  expect(dot()).toBeNull();
  expect(localStorage.getItem('assistant.lastRead:7')).toBe('14');
});

it('restores unread across reload, treats hidden chat as away, and clears on visibility/focus', async () => {
  let visibility: DocumentVisibilityState = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  const view = mount();
  await waitFor(() => expect(localStorage.getItem('assistant.lastRead:7')).toBe('10'));
  visibility = 'hidden';
  fireEvent(document, new Event('visibilitychange'));
  emit('assistant_task_event', 11);
  expect(dot()).toBeTruthy();
  fireEvent.focus(window);
  expect(dot()).toBeTruthy();
  view.unmount();
  mount();
  await waitFor(() => expect(dot()).toBeTruthy());
  visibility = 'visible';
  fireEvent(document, new Event('visibilitychange'));
  expect(dot()).toBeNull();
  expect(localStorage.getItem('assistant.lastRead:7')).toBe('11');
  visibility = 'hidden';
  emit('assistant_main_turn_settled', 12);
  visibility = 'visible';
  fireEvent.focus(window);
  expect(dot()).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'common:navigation.settings' }));
  emit('assistant_main_turn_settled', 12);
  expect(dot()).toBeNull();
});
