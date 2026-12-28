import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { EditorLeaveContext } from '@/modules/project-workspace/context/EditorLeaveContext';
import { PROJECT_DRAFT_PATH } from '@/shared/constants';
import { api } from '@/shared/api';
import { fetchSessionListPrefix, getSessionOwnName, parseSessionActivity } from '@/shared/utils';
import { setProjectsForSpokenNames } from '@/shared/spokenSessionNames';
import type { RozWorkspaceSelection, ServerEvent,
  AppTab,
  LLMProvider,
  LoadingProgress,
  Project,
  ProjectSession,IsSessionProcessing } from '@/shared/types';
import { mergeProjectSelectionMetadata } from '@/modules/project-workspace/utils/projectSelectionMetadata';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { writeUserPreference } from '@/shared/userSettings';

type UseProjectsStateArgs = {
  autoSelectSingleProject?: boolean;
  sessionId?: string;
  rozSelection?: RozWorkspaceSelection;
  /** Keep the selection while global pages are open, but do not treat it as being read. */
  isSessionViewVisible?: boolean;
  navigate: NavigateFunction;
  /** Subscription to the unified websocket event stream. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  isMobile: boolean;
  isSessionProcessing: IsSessionProcessing;
};

/**
 * Shape of the per-session sidebar delta (`kind: session_upserted`). It carries
 * everything needed to upsert one session row in place — no full project-list
 * snapshot is ever pushed.
 *
 * Produced on the wire by exactly one builder,
 * `server/modules/websocket/services/session-upsert-broadcast.service.ts`,
 * which both the on-disk sessions watcher and the chat run registry go through.
 */
type SessionUpsertedEvent = ServerEvent & {
  sessionId: string;
  providerSessionId?: string | null;
  metadataOnly?: boolean;
  projectTotal?: number;
  provider: LLMProvider;
  session: ProjectSession;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
  } | null;
};

type FetchProjectsOptions = {
  showLoadingState?: boolean;
};

type RegisterOptimisticSessionArgs = {
  sessionId: string;
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

/**
 * Shape of `GET /api/providers/sessions/:sessionId` — the authoritative
 * session → owning-project resolution used when a `/session/<id>` URL points
 * at a session that is not present in the paginated project payloads.
 */
type SessionDetailsApiPayload = {
  data?: {
    sessionId?: string;
    provider?: string;
    summary?: string;
    createdAt?: string | null;
    lastActivity?: string | null;
    project?: {
      projectId?: string;
      path?: string;
      fullPath?: string;
      displayName?: string;
      isStarred?: boolean;
    } | null;
  };
};

type ProjectSessionPage = Pick<Project, 'sessions' | 'sessionMeta'>;

const DEFAULT_PROVIDER: LLMProvider = 'claude';

const serialize = (value: unknown) => JSON.stringify(value ?? null);

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : DEFAULT_PROVIDER;
};

// Partial rows (including optimistic registrations) must not erase a known title.
function keepSessionTitle(next: ProjectSession, previous: ProjectSession): ProjectSession {
  if (!next.summary?.trim() && previous.summary?.trim()) return { ...next, summary: previous.summary };
  if (!getSessionOwnName(next) && previous.name?.trim()) return { ...next, name: previous.name };
  return next;
}

// Chat consumes a search jump on each new selection identity, not on metadata updates.
function mergeSessionMetadata(previous: ProjectSession, incoming: ProjectSession): ProjectSession {
  const { __searchTargetSnippet: _snippet, __searchTargetTimestamp: _timestamp, ...session } = previous;
  return keepSessionTitle({ ...session, ...incoming }, previous);
}

// A snapshot can bring an off-page selection back into the sidebar before
// the indexer supplies its title. Keep the same fallback on both copies.
function keepPageTitles(project: Project, previous: Project | undefined, selected: ProjectSession | null): Project {
  if (!project.sessions?.some(row => !getSessionOwnName(row))) return project;
  const known = new Map(previous?.sessions?.map(row => [row.id, row]));
  if (selected && getSessionOwnName(selected)) known.set(selected.id, selected);
  const sessions = project.sessions.map(row => {
    const prior = known.get(row.id);
    return prior ? keepSessionTitle(row, prior) : row;
  });
  return { ...project, sessions };
}

const projectsHaveChanges = (
  prevProjects: Project[],
  nextProjects: Project[],
): boolean => {
  if (prevProjects.length !== nextProjects.length) {
    return true;
  }

  return nextProjects.some((nextProject, index) => {
    const prevProject = prevProjects[index];
    if (!prevProject) {
      return true;
    }

    return (
      nextProject.projectId !== prevProject.projectId ||
      nextProject.displayName !== prevProject.displayName ||
      nextProject.fullPath !== prevProject.fullPath ||
      Boolean(nextProject.isStarred) !== Boolean(prevProject.isStarred) ||
      serialize(nextProject.sessionMeta) !== serialize(prevProject.sessionMeta) ||
      serialize(nextProject.sessions) !== serialize(prevProject.sessions) ||
      serialize(nextProject.taskmaster) !== serialize(prevProject.taskmaster)
    );
  });
};

const mergeTaskMasterCache = (nextProjects: Project[], previousProjects: Project[]): Project[] => {
  if (previousProjects.length === 0) {
    return nextProjects;
  }

  // Keyed by `projectId` (the DB primary key) so caches stay correct across
  // renames and other mutations that might have changed the display name.
  const previousTaskMasterByProject = new Map(
    previousProjects
      .filter((project) => Boolean(project.taskmaster))
      .map((project) => [project.projectId, project.taskmaster]),
  );

  return nextProjects.map((project) => {
    const cachedTaskMasterInfo = previousTaskMasterByProject.get(project.projectId);
    if (!cachedTaskMasterInfo) {
      return project;
    }

    return {
      ...project,
      taskmaster: cachedTaskMasterInfo,
    };
  });
};

const getProjectSessions = (project: Project): ProjectSession[] => {
  return project.sessions ?? [];
};

const countLoadedProjectSessions = (project: Project): number => getProjectSessions(project).length;

async function readProjectPrefix(projectId: string, count: number, revision?: () => number): Promise<ProjectSessionPage> {
  const page = await fetchSessionListPrefix(count, async (limit, offset) => {
    const response = await api.projectSessions(projectId, { limit, offset });
    if (!response.ok) throw new Error(`Cannot load project sessions: ${response.status}`);
    const payload = await response.json() as ProjectSessionPage;
    if (!Array.isArray(payload.sessions) || typeof payload.sessionMeta?.total !== 'number') {
      throw new Error('Invalid project session page');
    }
    return { items: payload.sessions, total: payload.sessionMeta.total };
  }, revision);
  return { sessions: page.items, sessionMeta: { total: page.total, hasMore: page.items.length < page.total } };
}

const getSessionAliasIds = (event: SessionUpsertedEvent): Set<string> => {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') {
      return;
    }

    const trimmed = value.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  };

  add(event.sessionId);
  add(event.providerSessionId);
  add(event.session?.id);

  return ids;
};

/**
 * Upserts one session into a project's normalized session list.
 *
 * Existing rows are updated in place (summary/lastActivity changes from the
 * watcher); new rows are prepended since the watcher only fires for sessions
 * with fresh activity. Counts come from the server, never from local membership.
 */
const upsertSessionIntoProject = (project: Project, event: SessionUpsertedEvent): Project => {
  const sessions = project.sessions ?? [];
  const aliasIds = getSessionAliasIds(event);
  const normalizedSession: ProjectSession = {
    ...event.session,
    id: event.sessionId,
    __provider: event.provider,
  };
  const existingIndex = sessions.findIndex((session) => aliasIds.has(String(session.id)));

  let nextSessions: ProjectSession[];
  let inserted = false;
  if (existingIndex >= 0) {
    let changed = false;
    nextSessions = [];

    for (const [index, session] of sessions.entries()) {
      if (index === existingIndex) {
        const updated = keepSessionTitle({ ...session, ...normalizedSession }, session);
        if (serialize(session) !== serialize(updated)) {
          changed = true;
        }
        nextSessions.push(updated);
        continue;
      }

      if (aliasIds.has(String(session.id))) {
        changed = true;
        continue;
      }

      nextSessions.push(session);
    }

    if (!changed && (event.projectTotal === undefined || event.projectTotal === project.sessionMeta?.total)) {
      return project;
    }
  } else {
    nextSessions = [normalizedSession, ...sessions];
    inserted = true;
  }

  // Keep the loaded window bounded when activity brings later-page rows forward.
  nextSessions.sort((a, b) => parseSessionActivity(b.lastActivity) - parseSessionActivity(a.lastActivity)
    || (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0));
  nextSessions = nextSessions.slice(0, Math.max(20, sessions.length));
  const next: Project = { ...project, sessions: nextSessions };
  if (inserted || event.projectTotal !== undefined) {
    const total = event.projectTotal ?? Math.max(Number(project.sessionMeta?.total ?? 0), nextSessions.length);
    next.sessionMeta = {
      ...project.sessionMeta,
      total,
      hasMore: countLoadedProjectSessions(next) < total,
    };
  }

  return next;
};

function isProjectDelta(event: ServerEvent, projectId: string): boolean {
  if (event.kind === 'session_removed') {
    return !event.projectId || event.projectId === projectId;
  }
  const upsert = event as SessionUpsertedEvent;
  return upsert.project?.projectId === projectId;
}

function applySidebarDelta(projects: Project[], event: ServerEvent): Project[] {
  if (event.kind === 'local_rename' && event.sessionId && typeof event.summary === 'string') {
    const { sessionId, summary } = event;
    return projects.map(project => renameSessionInProject(project, sessionId, summary));
  }
  if (event.kind === 'session_removed') {
    return projects.map(project => {
      const sessions = (project.sessions ?? []).filter(session => session.id !== event.sessionId);
      const total = event.projectId === project.projectId && typeof event.projectTotal === 'number'
        ? event.projectTotal : project.sessionMeta?.total ?? sessions.length;
      return sessions.length === project.sessions?.length && total === project.sessionMeta?.total
        ? project : { ...project, sessions, sessionMeta: { total, hasMore: sessions.length < total } };
    });
  }
  const upsert = event as SessionUpsertedEvent;
  if (!upsert.session || !upsert.project) return projects;
  const existing = projects.some(project => project.projectId === upsert.project!.projectId);
  const next = existing ? projects : [...projects, { ...upsert.project, sessions: [] } as Project];
  return next.map(project => project.projectId === upsert.project!.projectId
    ? upsertSessionIntoProject(project, upsert) : project);
}

const projectFromRegistration = (project: Project): Project => ({
  projectId: project.projectId,
  path: project.path || project.fullPath,
  fullPath: project.fullPath || project.path || '',
  displayName: project.displayName,
  isStarred: project.isStarred,
  sessions: project.sessions ?? [],
  sessionMeta: project.sessionMeta ?? { hasMore: false, total: countLoadedProjectSessions(project) },
  taskmaster: project.taskmaster,
});

const removeSessionFromProject = (project: Project, sessionIdToDelete: string): Project => {
  const sessions = project.sessions ?? [];
  let changed = false;
  const nextSessions = sessions.filter((session) => {
    if (session.id !== sessionIdToDelete) return true;
    changed = true;
    return false;
  }).map((session) => {
    const ancestors = session.forkAncestors;
    if (!ancestors?.some((ancestor) => ancestor.id === sessionIdToDelete)) return session;
    changed = true;
    return { ...session, forkAncestors: ancestors.filter((ancestor) => ancestor.id !== sessionIdToDelete) };
  });
  if (!changed) return project;

  const updatedProject: Project = {
    ...project,
    sessions: nextSessions,
  };

  const totalSessions = Math.max(0, Number(project.sessionMeta?.total ?? 0) - 1);
  updatedProject.sessionMeta = {
    ...project.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(updatedProject) < totalSessions,
  };

  return updatedProject;
};

// Writes a confirmed rename onto the matching sidebar row. Returns the same
// project when it holds no such row, or the row already carries that title, so
// the sidebar list does not re-render for projects the rename did not touch.
const renameSessionInProject = (project: Project, sessionIdToRename: string, summary: string): Project => {
  const sessions = project.sessions ?? [];
  let changed = false;
  const nextSessions = sessions.map((session) => {
    let next = session;
    if (session.id === sessionIdToRename && session.summary !== summary) {
      next = { ...next, summary };
    }
    if (session.forkAncestors?.some((ancestor) => ancestor.id === sessionIdToRename && ancestor.summary !== summary)) {
      next = { ...next, forkAncestors: session.forkAncestors.map((ancestor) => (
        ancestor.id === sessionIdToRename ? { ...ancestor, summary } : ancestor
      )) };
    }
    if (next !== session) changed = true;
    return next;
  });
  return changed ? { ...project, sessions: nextSessions } : project;
};

const VALID_TABS: Set<string> = new Set(['chat', 'files', 'shell', 'git', 'tasks', 'browser']);

const isValidTab = (tab: string): tab is AppTab => {
  return VALID_TABS.has(tab) || tab.startsWith('plugin:');
};

const readPersistedTab = (): AppTab => {
  try {
    const stored = localStorage.getItem('activeTab');
    if (stored && isValidTab(stored)) {
      return stored as AppTab;
    }
  } catch {
    // localStorage unavailable
  }
  return 'chat';
};

export function useProjectsState({
  autoSelectSingleProject = true,
  sessionId,
  rozSelection,
  isSessionViewVisible = true,
  navigate,
  subscribe,
  isMobile,
  isSessionProcessing,
}: UseProjectsStateArgs) {
  const editorGuard = useContext(EditorLeaveContext);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedSession, setSelectedSession] = useState<ProjectSession | null>(null);
  const [attentionSessionIds, setAttentionSessionIds] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<AppTab>(readPersistedTab);

  useEffect(() => {
    try {
      localStorage.setItem('activeTab', activeTab);
    } catch {
      // Silently ignore storage errors
    }
  }, [activeTab]);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isLoadingProjects, setIsLoadingProjects] = useState(true);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgress | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState('agents');
  const [externalMessageUpdate, setExternalMessageUpdate] = useState(0);
  /**
   * `newSessionTrigger` is an explicit, monotonic intent signal for user-driven
   * New Session actions.
   *
   * It exists because `handleNewSession` can be invoked while the app is already in
   * the same visible state (`selectedSession === null`, `activeTab === 'chat'`,
   * route already `/`). In that case, React/router updates are idempotent and no
   * downstream reset logic runs.
   *
   * Usage across the codebase:
   * 1) Produced here in `handleNewSession` via increment (always changes).
   * 2) Returned from this hook and threaded through:
   *    useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface.
   * 3) Consumed in `useChatSessionState` as an effect dependency to forcibly clear
   *    chat-local state (`currentSessionId`, pending draft message, streaming flags,
   *    pending session storage keys, pagination/scroll artifacts).
   *
   * Keeping this signal dedicated avoids coupling resets to unrelated counters/events
   * (for example websocket/project refresh updates) that could cause accidental resets.
   */
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);

  const loadingProgressTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Guards the one-time mount fetch below. `fetchProjects` is stable, so the
   * effect only ever re-runs because StrictMode remounts the tree in
   * development — and each extra run costs a full `/api/projects`, which
   * re-scans every provider transcript on the server and re-broadcasts the
   * sidebar's loading progress. Two overlapping scans finish far enough apart
   * that the progress bar replayed from zero, showing the loading screen twice
   * on every refresh.
   */
  const mountFetchStartedRef = useRef(false);
  /**
   * Ref mirrors for state the websocket subscription handler needs.
   *
   * The subscription is registered once (per `subscribe` identity) and events
   * are dispatched synchronously outside React's render cycle, so the handler
   * must read the latest values through refs instead of stale closures —
   * re-subscribing on every state change would risk missing events.
   */
  // Holds a local rename for the private Roz session until `rozSelection` catches up,
  // avoiding any mutation of the user's regular project/session selection state.
  const [rozTitleOverride, setRozTitleOverride] = useState<{
    sessionId: string;
    baseSummary?: string;
    summary: string;
  } | null>(null);
  const isRozSelectionActive = Boolean(
    rozSelection && rozSelection.session.id === sessionId,
  );
  const effectiveSelectedProject = isRozSelectionActive
    ? rozSelection!.project
    : selectedProject;
  const effectiveSelectedSession = useMemo(() => {
    if (!isRozSelectionActive || !rozSelection) {
      return selectedSession;
    }
    const { session } = rozSelection;
    if (
      rozTitleOverride
      && rozTitleOverride.sessionId === session.id
      && rozTitleOverride.baseSummary === session.summary
      && rozTitleOverride.summary !== session.summary
    ) {
      return { ...session, summary: rozTitleOverride.summary };
    }
    return session;
  }, [rozSelection, rozTitleOverride, isRozSelectionActive, selectedSession]);
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  const effectiveSelectedSessionRef = useRef(effectiveSelectedSession);
  effectiveSelectedSessionRef.current = effectiveSelectedSession;
  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const rozSelectionRef = useRef(rozSelection);
  rozSelectionRef.current = rozSelection;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Chat holds only the viewed session, so the spoken session names read this
  // list to name the run end of any loaded session. Withdrawn on unmount, so a
  // later user never hears an earlier user's session names.
  useEffect(() => {
    setProjectsForSpokenNames(projects);
    return () => setProjectsForSpokenNames([]);
  }, [projects]);

  // One attempt per URL visit. Identity distinguishes the first A from the second in A → B → A.
  const sessionLookupRef = useRef<{ sessionId: string } | null>(null);
  /**
   * Generation of the newest `/api/projects` request. Several independent
   * triggers call refreshProjectsSilently (a rename, a service-worker
   * notification, the worktrees view), and the server re-synchronizes sessions
   * before responding, so an older response can land last. Applying it would
   * revert the project list and — since the selected copy is derived from the
   * same payload — the workspace header and document title.
   */
  const projectsRequestIdRef = useRef(0);
  // Replay deltas received during a snapshot so HTTP cannot overwrite live state.
  const sidebarSnapshotsRef = useRef(new Set<ServerEvent[]>());
  const projectPageRequestsRef = useRef(new Map<string, number>());

  const markSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    const viewedSessionId = isSessionViewVisible
      ? effectiveSelectedSessionRef.current?.id ?? sessionId ?? null
      : null;
    if (targetSessionId === viewedSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.add(targetSessionId);
      return next;
    });
  }, [isSessionViewVisible, sessionId]);

  const clearSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (!previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.delete(targetSessionId);
      return next;
    });
  }, []);

  const fetchProjects = useCallback(async ({ showLoadingState = true }: FetchProjectsOptions = {}) => {
    // Claimed before the request starts and read again in `finally`, so the
    // loading flag is only ever cleared by the response that actually wrote
    // `projects`.
    const requestId = (projectsRequestIdRef.current += 1);
    // Snapshot each project's pagination counter before the request starts so a
    // concurrent `loadMoreProjectSessions` cannot be collapsed by this snapshot.
    const pageRequestsBeforeFetch = new Map(projectPageRequestsRef.current);
    const deltas: ServerEvent[] = [];
    sidebarSnapshotsRef.current.add(deltas);

    try {
      if (showLoadingState) {
        setIsLoadingProjects(true);
      }
      const response = await api.projects();
      if (!response.ok) throw new Error(`Cannot load projects: ${response.status}`);
      const projectData = (await response.json()) as Project[];
      const expandedResults = await Promise.allSettled(projectData.map(async project => {
        const loaded = projectsRef.current.find(row => row.projectId === project.projectId)?.sessions?.length ?? 0;
        return loaded > (project.sessions?.length ?? 0)
          ? {
            ...project,
            ...await readProjectPrefix(
              project.projectId,
              loaded,
              () => deltas.filter((event) => isProjectDelta(event, project.projectId)).length,
            ),
          }
          : project;
      }));
      const expandedData = expandedResults.map((result, index) =>
        result.status === 'fulfilled' ? result.value : projectData[index],
      );

      if (projectsRequestIdRef.current !== requestId) {
        return;
      }

      const freshProjects = deltas.reduce(applySidebarDelta, expandedData);
      const selected = selectedSessionRef.current;
      setProjects((prevProjects) => {
        const previousById = new Map(prevProjects.map(project => [project.projectId, project]));
        const mergedProjects = mergeTaskMasterCache(freshProjects, prevProjects).map((project) => {
          const currentPageRequest = projectPageRequestsRef.current.get(project.projectId) ?? 0;
          const snapshotPageRequest = pageRequestsBeforeFetch.get(project.projectId) ?? 0;
          const prevProject = previousById.get(project.projectId);
          if (currentPageRequest === snapshotPageRequest || !prevProject) {
            return keepPageTitles(project, prevProject, selected);
          }
          return {
            ...project,
            sessions: prevProject.sessions,
            sessionMeta: prevProject.sessionMeta,
          };
        });

        if (prevProjects.length === 0) {
          return mergedProjects;
        }

        return projectsHaveChanges(prevProjects, mergedProjects)
          ? mergedProjects
          : prevProjects;
      });

      // `selectedProject` is a denormalized copy of one row of `projects`, so a
      // refresh that only writes `projects` leaves the workspace header and the
      // document title showing stale metadata — visible after a project rename,
      // which reaches this path via paletteOps.refreshProjects. Re-merging here
      // keeps the copy in step; mergeProjectSelectionMetadata returns the same
      // object when nothing workspace-visible changed, so the main region does
      // not re-render on unrelated refreshes.
      setSelectedProject((previousProject) => {
        if (!previousProject) {
          return previousProject;
        }

        const refreshedProject = freshProjects.find(
          (project) => project.projectId === previousProject.projectId,
        );
        return refreshedProject
          ? mergeProjectSelectionMetadata(previousProject, refreshedProject)
          : previousProject;
      });
      // Preserve manual refresh's selected-session metadata update, using the
      // same replayed snapshot as the list instead of an older HTTP response.
      setSelectedSession(previous => {
        if (!previous) return previous;
        const refreshed = freshProjects.flatMap(project => project.sessions ?? [])
          .find(session => session.id === previous.id);
        if (!refreshed) return previous;
        const next = mergeSessionMetadata(previous, {
          ...refreshed, __provider: refreshed.__provider ?? previous.__provider,
        });
        return serialize(next) === serialize(previous) ? previous : next;
      });
    } catch (error) {
      console.error('Error fetching projects:', error);
    } finally {
      sidebarSnapshotsRef.current.delete(deltas);
      // Only the newest request clears the flag, and it clears it whether or not
      // it asked for the spinner, because by now it has written the list.
      //
      // A superseded response must leave the spinner up: it returned above
      // without touching `projects`, so clearing here would render the sidebar's
      // "No projects found" empty state over the still-empty initial list until
      // the newest response lands. Anything that refreshes during the first load
      // — the websocket's reconnect re-sync, a command-palette refresh, React's
      // StrictMode double-mount — supersedes the initial fetch and used to
      // trigger exactly that flash.
      if (projectsRequestIdRef.current === requestId) {
        setIsLoadingProjects(false);
      }
    }
  }, []);

  const refreshProjectsSilently = useCallback(async () => {
    // Keep chat view stable while still syncing sidebar/session metadata in background.
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  const registerOptimisticSession = useCallback(({
    sessionId: newSessionId,
    provider,
    project,
    summary,
  }: RegisterOptimisticSessionArgs) => {
    if (!newSessionId || !project?.projectId) {
      return;
    }

    const now = new Date().toISOString();
    const optimisticSession: ProjectSession = {
      id: newSessionId,
      summary: summary ?? '',
      messageCount: 0,
      createdAt: now,
      created_at: now,
      updated_at: now,
      lastActivity: now,
      __provider: provider,
      __projectId: project.projectId,
    };
    // A purely local record that reuses the wire shape to feed
    // `upsertSessionIntoProject`; it is never dispatched onto the socket. It
    // deliberately carries no `providerSessionId` — the row was created moments
    // ago by `POST /api/providers/sessions` and the provider has not reported
    // an id yet, so there is nothing truthful to put there.
    const upsert: SessionUpsertedEvent = {
      kind: 'session_upserted',
      sessionId: newSessionId,
      provider,
      session: optimisticSession,
      project: {
        projectId: project.projectId,
        path: project.path || project.fullPath,
        fullPath: project.fullPath || project.path || '',
        displayName: project.displayName,
        isStarred: Boolean(project.isStarred),
      },
      timestamp: now,
    };

    setProjects((previousProjects) => {
      const existingProject = previousProjects.find((candidate) => candidate.projectId === project.projectId);
      if (!existingProject) {
        return [upsertSessionIntoProject(projectFromRegistration(project), upsert), ...previousProjects];
      }

      const updatedProject = upsertSessionIntoProject(existingProject, upsert);
      if (updatedProject === existingProject) {
        return previousProjects;
      }

      return previousProjects.map((candidate) =>
        candidate.projectId === existingProject.projectId ? updatedProject : candidate,
      );
    });

    setSelectedSession((previousSession) => (
      previousSession?.id === newSessionId
        ? mergeSessionMetadata(previousSession, optimisticSession)
        : optimisticSession
    ));
  }, []);

  // Hydrates TaskMaster details for the given `projectId`. The project
  // identifier comes directly from the DB-driven /api/projects response.
  const hydrateProjectTaskMaster = useCallback(async (projectId: string) => {
    if (!projectId) {
      return;
    }

    try {
      const response = await api.projectTaskmaster(projectId);
      if (!response.ok) {
        return;
      }

      const data = (await response.json()) as { taskmaster?: Project['taskmaster'] };
      const taskMasterInfo = data.taskmaster;
      if (!taskMasterInfo) {
        return;
      }

      setProjects((previousProjects) =>
        previousProjects.map((project) =>
          project.projectId === projectId
            ? { ...project, taskmaster: taskMasterInfo }
            : project,
        ),
      );

      setSelectedProject((previousProject) => {
        if (!previousProject || previousProject.projectId !== projectId) {
          return previousProject;
        }

        return {
          ...previousProject,
          taskmaster: taskMasterInfo,
        };
      });
    } catch (error) {
      console.error(`Error fetching TaskMaster info for project ${projectId}:`, error);
    }
  }, []);

  const openSettings = useCallback((tab = 'tools') => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (mountFetchStartedRef.current) {
      return;
    }

    mountFetchStartedRef.current = true;
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    if (!selectedProject?.projectId) {
      return;
    }

    void hydrateProjectTaskMaster(selectedProject.projectId);
  }, [hydrateProjectTaskMaster, selectedProject?.projectId]);

  // Only the ordinary draft route should acquire a project while no session is selected.
  useEffect(() => {
    if (autoSelectSingleProject && !isLoadingProjects && projects.length === 1 && !selectedProject && !sessionId) {
      setSelectedProject(projects[0]);
    }
  }, [autoSelectSingleProject, isLoadingProjects, projects, selectedProject, sessionId]);

  // Realtime sidebar updates. The backend pushes per-session deltas
  // (`session_upserted`) instead of full project snapshots, so each event is
  // a keyed upsert that can never clobber unrelated client state — no
  // "suppress updates while a run is active" protection is needed anymore.
  useEffect(() => {
    const handleEvent = (event: ServerEvent) => {
      // The project list is maintained purely by incremental `session_upserted`
      // deltas, so anything that happened while the socket was down is missing
      // from it until something else forces a refresh. Chat re-syncs itself on
      // this event; the sidebar has to as well.
      if (event.kind === 'websocket_reconnected' || event.kind === 'sidebar_invalidated') {
        void refreshProjectsSilently();
        return;
      }

      if (event.kind === 'loading_progress') {
        if (loadingProgressTimeoutRef.current) {
          clearTimeout(loadingProgressTimeoutRef.current);
          loadingProgressTimeoutRef.current = null;
        }

        setLoadingProgress(event as unknown as LoadingProgress);

        if (event.phase === 'complete') {
          loadingProgressTimeoutRef.current = setTimeout(() => {
            setLoadingProgress(null);
            loadingProgressTimeoutRef.current = null;
          }, 500);
        }

        return;
      }

      if (event.kind === 'session_upserted' || event.kind === 'session_removed') {
        for (const deltas of sidebarSnapshotsRef.current) deltas.push(event);
      }
      if (event.kind === 'session_removed') {
        setProjects(previous => applySidebarDelta(previous, event));
        return;
      }

      const eventSessionId = typeof event.sessionId === 'string' && event.sessionId
        ? event.sessionId
        : null;
      const viewedSessionId = isSessionViewVisible
        ? effectiveSelectedSessionRef.current?.id ?? sessionId ?? null
        : null;

      if (
        eventSessionId
        && eventSessionId !== viewedSessionId
        && event.kind !== 'chat_subscribed'
        && event.kind !== 'loading_progress'
        && event.kind !== 'session_upserted'
        // A change to the session's scheduled messages is not new activity in it.
        && event.kind !== 'scheduled_messages_changed'
        && event.kind !== 'status'
        && event.kind !== 'stream_end'
        && event.kind !== 'permission_resolved'
        && event.kind !== 'permission_cancelled'
        && event.kind !== 'websocket_reconnected'
      ) {
        markSessionAttention(eventSessionId);
      }

      if (event.kind !== 'session_upserted') {
        return;
      }

      const upsert = event as SessionUpsertedEvent;
      if (!upsert.sessionId || !upsert.session) {
        return;
      }

      // The transcript of the currently viewed session changed on disk while
      // no run is active here (e.g. edited from another client or the CLI):
      // signal the chat view to reload its messages.
      const currentSelectedSession = effectiveSelectedSessionRef.current;
      if (!upsert.metadataOnly && (
        isSessionViewVisible
        && currentSelectedSession
        && upsert.sessionId === currentSelectedSession.id
        && !isSessionProcessing(upsert.sessionId)
      )) {
        setExternalMessageUpdate((prev) => prev + 1);
      } else if (!upsert.metadataOnly) {
        markSessionAttention(upsert.sessionId);
      }

      setProjects((previousProjects) => {
        const targetProjectId = upsert.project?.projectId;
        const existingProject = previousProjects.find((project) =>
          targetProjectId ? project.projectId === targetProjectId : getProjectSessions(project).some((session) => session.id === upsert.sessionId),
        );

        if (!existingProject) {
          // First session of a project this client has never seen: create the
          // project entry from the event payload.
          if (!upsert.project) {
            return previousProjects;
          }

          const newProject: Project = {
            projectId: upsert.project.projectId,
            path: upsert.project.path,
            fullPath: upsert.project.fullPath,
            displayName: upsert.project.displayName,
            isStarred: upsert.project.isStarred,
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          } as Project;

          return [...previousProjects, upsertSessionIntoProject(newProject, upsert)];
        }

        const updatedProject = upsertSessionIntoProject(existingProject, upsert);
        if (updatedProject === existingProject) {
          return previousProjects;
        }

        return previousProjects.map((project) =>
          project.projectId === existingProject.projectId ? updatedProject : project,
        );
      });

      // Session-list changes belong to the sidebar's `projects` collection.
      // Only propagate workspace metadata changes to the selected project so
      // a background session upsert does not wake the main content tree.
      setSelectedProject((previousProject) => {
        if (!previousProject || !upsert.project) {
          return previousProject;
        }
        if (previousProject.projectId !== upsert.project.projectId) {
          return previousProject;
        }
        return mergeProjectSelectionMetadata(previousProject, upsert.project);
      });

      // A rename from another client may never enter this project's loaded page.
      const renamedTitle = upsert.metadataOnly && upsert.session.summary?.trim();
      if (renamedTitle && currentSelectedSession?.id === upsert.sessionId) {
        setSelectedSession(previous => previous?.id === upsert.sessionId && previous.summary !== renamedTitle
          ? mergeSessionMetadata(previous, { id: upsert.sessionId, summary: renamedTitle })
          : previous);
      }

      const aliasedSelectedSessionId =
        typeof upsert.providerSessionId === 'string' && upsert.providerSessionId !== upsert.sessionId
          ? upsert.providerSessionId
          : null;
      if (!aliasedSelectedSessionId) {
        return;
      }

      const normalizedSelectedSession: ProjectSession = {
        ...upsert.session,
        id: upsert.sessionId,
        __provider: upsert.provider,
        __projectId: upsert.project?.projectId ?? currentSelectedSession?.__projectId,
      };

      setSelectedSession((previousSession) => {
        if (previousSession?.id !== aliasedSelectedSessionId) {
          return previousSession;
        }

        return mergeSessionMetadata(previousSession, normalizedSelectedSession);
      });

      if (sessionId === aliasedSelectedSessionId) {
        navigate(`/session/${upsert.sessionId}`);
      }
    };

    return subscribe(handleEvent);
  }, [isSessionProcessing, isSessionViewVisible, markSessionAttention, navigate, refreshProjectsSilently, sessionId, subscribe]);

  useEffect(() => {
    return () => {
      if (loadingProgressTimeoutRef.current) {
        clearTimeout(loadingProgressTimeoutRef.current);
        loadingProgressTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (isSessionViewVisible) clearSessionAttention(effectiveSelectedSession?.id ?? sessionId ?? null);
  }, [clearSessionAttention, effectiveSelectedSession?.id, isSessionViewVisible, sessionId]);

  useEffect(() => {
    if (sessionLookupRef.current?.sessionId !== sessionId || isRozSelectionActive) {
      sessionLookupRef.current = null;
    }
    // Roz owns a private session derived above without touching project selection state.
    if (!sessionId || isRozSelectionActive) {
      return;
    }

    const current = selectedSession?.id === sessionId ? selectedSession : null;
    const hasTitle = Boolean(current && getSessionOwnName(current));
    let hasOwner = Boolean(selectedProject && selectedProject.projectId === current?.__projectId);
    for (const project of projects) {
      const match = project.sessions?.find((session) => session.id === sessionId);
      if (!match) continue;
      hasOwner = true;
      if (selectedProject?.projectId !== project.projectId) setSelectedProject(project);
      const row = { ...match, __provider: getSessionProvider(match), __projectId: project.projectId };
      const rowTitle = getSessionOwnName(row);
      if (!current) {
        setSelectedSession(row);
      } else if (current.__provider !== row.__provider || (!hasTitle && rowTitle)) {
        setSelectedSession(mergeSessionMetadata(current, row));
      }
      if (rowTitle) return;
      break;
    }

    // A page hit or a sidebar pick can still be just a placeholder. Conversely
    // a titled off-page pick with a known owner needs no extra request.
    if ((hasTitle && hasOwner) || sessionLookupRef.current) return;
    const lookup = { sessionId };
    sessionLookupRef.current = lookup;

    void (async () => {
      let details: SessionDetailsApiPayload['data'] | null = null;
      try {
        const response = await api.sessionDetails(sessionId);
        if (response.ok) {
          const payload = (await response.json()) as SessionDetailsApiPayload;
          details = payload.data ?? null;
        }
      } catch (error) {
        console.error(`Error resolving session ${sessionId}:`, error);
      }

      // The user navigated elsewhere while the lookup was in flight.
      if (sessionIdRef.current !== sessionId || sessionLookupRef.current !== lookup) {
        return;
      }

      if (!details) {
        // Unknown session id (or lookup failed). Fall back to the legacy
        // behavior: host a placeholder under the currently selected project so
        // chat state stays alive (without a `selectedSession`, chat clears
        // `currentSessionId` and stops reading the session store).
        const fallbackProject = selectedProjectRef.current;
        if (!fallbackProject || selectedSessionRef.current?.id === sessionId) {
          return;
        }

        setSelectedSession({
          id: sessionId,
          __provider: readSelectedProvider(),
          __projectId: fallbackProject.projectId,
          summary: '',
        });
        return;
      }

      // The URL carried a provider-native alias id: swap it for the canonical
      // app-facing id and let this effect re-run against the new URL.
      if (typeof details.sessionId === 'string' && details.sessionId && details.sessionId !== sessionId) {
        navigate(`/session/${details.sessionId}`, { replace: true });
        return;
      }

      const resolvedProjectId = details.project?.projectId;
      if (resolvedProjectId) {
        setSelectedProject((previousProject) => {
          if (previousProject?.projectId === resolvedProjectId) {
            return previousProject;
          }

          const loadedProject = projectsRef.current.find(
            (candidate) => candidate.projectId === resolvedProjectId,
          );
          if (loadedProject) {
            return loadedProject;
          }

          // Owning project is not in the active project list (e.g. archived):
          // synthesize a minimal entry so the chat view still gets its paths.
          return {
            projectId: resolvedProjectId,
            path: details.project?.path ?? details.project?.fullPath ?? '',
            fullPath: details.project?.fullPath ?? details.project?.path ?? '',
            displayName: details.project?.displayName ?? '',
            isStarred: Boolean(details.project?.isStarred),
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          };
        });
      }

      setSelectedSession((previous) => {
        const same = previous?.id === sessionId ? previous : null;
        // A rename or a newer list response may have supplied a name during the request.
        const resolved: ProjectSession = {
          id: sessionId,
          summary: details.summary?.trim() ?? '',
          createdAt: details.createdAt ?? same?.createdAt,
          lastActivity: same?.lastActivity ?? details.lastActivity ?? undefined,
          __provider: (details.provider?.trim() as LLMProvider) || same?.__provider || readSelectedProvider(),
          __projectId: resolvedProjectId ?? same?.__projectId,
        };
        if (!same) return resolved;
        if (getSessionOwnName(same)) resolved.summary = same.summary;
        return mergeSessionMetadata(same, resolved);
      });
    })();
  }, [isRozSelectionActive, navigate, sessionId, projects, selectedProject, selectedSession]);

  // Sidebar picks mutate selection before navigation, including draft → draft
  // where the URL doesn't change. Ask before scheduling either state update.
  const canSelectDraft = useCallback((project: Project) =>
    (!sessionIdRef.current && !selectedSessionRef.current && selectedProjectRef.current?.projectId === project.projectId)
      || editorGuard?.confirm() !== false, [editorGuard]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      if (!canSelectDraft(project)) return;
      setSelectedProject(project);
      setSelectedSession(null);
      navigate(PROJECT_DRAFT_PATH);

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [canSelectDraft, isMobile, navigate],
  );

  const handleSessionSelect = useCallback(
    (session: ProjectSession, project?: Project) => {
      if (sessionIdRef.current !== session.id && editorGuard?.confirm() === false) return;
      clearSessionAttention(session.id);
      // Project-tree picks supply only __projectId. Select the loaded owner
      // even when the picked session is outside its first page.
      const owner = project ?? projectsRef.current.find(item => item.projectId === session.__projectId);
      if (owner) setSelectedProject(owner);
      setSelectedSession(previous => previous?.id === session.id ? keepSessionTitle(session, previous) : session);

      if (activeTab === 'tasks' || activeTab === 'browser') {
        setActiveTab('chat');
      }

      // Direct conversation picks also close the drawer for same-project hits.
      if (isMobile && (project || session.__projectId !== effectiveSelectedProject?.projectId)) {
        setSidebarOpen(false);
      }

      navigate(`/session/${session.id}`);
    },
    [activeTab, clearSessionAttention, editorGuard, effectiveSelectedProject?.projectId, isMobile, navigate],
  );

  const handleNewSession = useCallback(
    (project: Project) => {
      if (!canSelectDraft(project)) return;
      // Only explicit New Session actions reach here, not selection or background session updates.
      writeUserPreference('lastNewSessionProjectId', project.projectId);
      setSelectedProject(project);
      setSelectedSession(null);
      setActiveTab('chat');
      setNewSessionTrigger((previous) => previous + 1);
      navigate(PROJECT_DRAFT_PATH);

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [canSelectDraft, isMobile, navigate],
  );

  const handleSessionDelete = useCallback(
    (sessionIdToDelete: string) => {
      clearSessionAttention(sessionIdToDelete);

      if (selectedSessionRef.current?.id === sessionIdToDelete
        && (!isSessionViewVisible || editorGuard?.confirm() !== false)) {
        setSelectedSession(null);
        if (isSessionViewVisible) navigate(PROJECT_DRAFT_PATH);
      }

      setProjects((prevProjects) =>
        prevProjects.map((project) => removeSessionFromProject(project, sessionIdToDelete)),
      );
    },
    [clearSessionAttention, editorGuard, isSessionViewVisible, navigate],
  );

  const handleSidebarRefresh = useCallback(async () => {
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  /**
   * Persists a new title for one session and writes it onto both local copies
   * — the sidebar row in `projects` and the workspace header's `selectedSession`
   * — the moment the backend confirms, without waiting for its websocket event.
   * Patching in place rather than refetching also keeps every session
   * page the sidebar has loaded past the first. The sidebar's Conversations
   * list folds the new title in from `projects` itself.
   *
   * Resolves `false` when the backend refused the rename; transport errors
   * propagate so the caller can tell the two apart, as the sidebar does.
   */
  const renameSession = useCallback(async (sessionIdToRename: string, summary: string): Promise<boolean> => {
    const trimmed = summary.trim();
    if (!trimmed) {
      return false;
    }

    const response = await api.renameSession(sessionIdToRename, trimmed);
    if (!response.ok) {
      console.error('[Workspace] Failed to rename session:', response.status);
      return false;
    }

    // Replay the confirmation even if the socket is offline and the in-flight
    // snapshot contains the pre-rename title (possibly outside the current page).
    for (const deltas of sidebarSnapshotsRef.current) {
      deltas.push({ kind: 'local_rename', sessionId: sessionIdToRename, summary: trimmed });
    }
    setProjects((previousProjects) => {
      let changed = false;
      const nextProjects = previousProjects.map((project) => {
        const renamedProject = renameSessionInProject(project, sessionIdToRename, trimmed);
        if (renamedProject !== project) {
          changed = true;
        }
        return renamedProject;
      });
      return changed ? nextProjects : previousProjects;
    });

    const currentRozSession = rozSelectionRef.current?.session;
    if (currentRozSession?.id === sessionIdToRename) {
      setRozTitleOverride(
        currentRozSession.summary === trimmed
          ? null
          : {
            sessionId: sessionIdToRename,
            baseSummary: currentRozSession.summary,
            summary: trimmed,
          },
      );
    }

    setSelectedSession((previousSession) => {
      if (previousSession?.id !== sessionIdToRename || previousSession.summary === trimmed) {
        return previousSession;
      }
      return mergeSessionMetadata(previousSession, { id: sessionIdToRename, summary: trimmed });
    });

    return true;
  }, []);

  const loadMoreProjectSessions = useCallback(async (projectId: string) => {
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) {
      return;
    }

    const request = (projectPageRequestsRef.current.get(projectId) ?? 0) + 1;
    projectPageRequestsRef.current.set(projectId, request);
    const deltas: ServerEvent[] = [];
    sidebarSnapshotsRef.current.add(deltas);
    try {
      const page = await readProjectPrefix(
        projectId,
        countLoadedProjectSessions(project) + 20,
        () => deltas.filter((event) => isProjectDelta(event, projectId)).length,
      );
      if (projectPageRequestsRef.current.get(projectId) !== request) return;
      const selected = selectedSessionRef.current;
      const projectDeltas = deltas.filter(event => event.kind === 'local_rename' || isProjectDelta(event, projectId));
      setProjects((previous) =>
        previous.map((candidate) => {
          if (candidate.projectId !== projectId) return candidate;
          const nextRow = keepPageTitles({ ...candidate, ...page }, candidate, selected);
          return projectDeltas.reduce(applySidebarDelta, [nextRow])[0] ?? nextRow;
        }),
      );
    } finally {
      sidebarSnapshotsRef.current.delete(deltas);
    }

  }, [projects]);

  // `projectId` is the DB identifier passed from the sidebar's delete flow
  // after the migration away from folder-derived project names.
  // Both delete handlers compare against the selection *now* (refs), not the one they were created with: callers such
  // as plugin UIs may hold a callback across an await and even outlive their own mount.
  const handleProjectDelete = useCallback(
    (projectId: string) => {
      // The sidebar row is already gone. On cancellation leave the editor
      // mounted so its draft is still available to copy or save.
      if (selectedProjectRef.current?.projectId === projectId
        && (!isSessionViewVisible || rozSelectionRef.current || editorGuard?.confirm() !== false)) {
        setSelectedProject(null);
        setSelectedSession(null);
        if (isSessionViewVisible) navigate('/roz');
      }

      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [editorGuard, isSessionViewVisible, navigate],
  );

  const sidebarSharedProps = useMemo(
    () => ({
      projects,
      selectedProject: effectiveSelectedProject,
      selectedSession: isSessionViewVisible ? effectiveSelectedSession : null,
      attentionSessionIds,
      onProjectSelect: handleProjectSelect,
      onSessionSelect: handleSessionSelect,
      onRenameSession: renameSession,
      onNewSession: handleNewSession,
      onSessionDelete: handleSessionDelete,
      onLoadMoreSessions: loadMoreProjectSessions,
      onProjectDelete: handleProjectDelete,
      isLoading: isLoadingProjects,
      loadingProgress,
      onRefresh: handleSidebarRefresh,
      onShowSettings: () => setShowSettings(true),
      showSettings,
      settingsInitialTab,
      onCloseSettings: () => setShowSettings(false),
      isMobile,
    }),
    [
      attentionSessionIds,
      effectiveSelectedProject,
      effectiveSelectedSession,
      handleNewSession,
      handleProjectDelete,
      handleProjectSelect,
      handleSessionDelete,
      loadMoreProjectSessions,
      handleSessionSelect,
      renameSession,
      handleSidebarRefresh,
      isLoadingProjects,
      isMobile,
      isSessionViewVisible,
      loadingProgress,
      projects,
      settingsInitialTab,
      showSettings,
    ],
  );

  return {
    projects,
    selectedProject: effectiveSelectedProject,
    selectedSession: effectiveSelectedSession,
    activeTab,
    sidebarOpen,
    isLoadingProjects,
    loadingProgress,
    showSettings,
    settingsInitialTab,
    externalMessageUpdate,
    newSessionTrigger,
    setActiveTab,
    setSidebarOpen,
    setShowSettings,
    openSettings,
    fetchProjects,
    refreshProjectsSilently,
    registerOptimisticSession,
    sidebarSharedProps,
    handleProjectSelect,
    handleSessionSelect,
    handleNewSession,
    handleSessionDelete,
    loadMoreProjectSessions,
    handleProjectDelete,
    handleSidebarRefresh,
    renameSession,
  };
}
