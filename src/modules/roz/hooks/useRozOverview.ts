import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { api, readApiJson } from '@/shared/api';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';
import { hasUpcomingRozCheck, taskDisplayStatus } from '@shared/roz';
import type { RozSettings, RozTask, RozTaskListItem } from '@shared/roz';

/** Highest-priority status to emphasize in Roz entry points. */
export type RozVisualState = 'paused' | 'attention' | 'replying' | 'unread' | 'active' | 'scheduled' | 'idle';

/** Task groups and independent main-session signals shared by the sidebar and workspace header. */
export type RozOverview = {
  name: string;
  groups: Record<'active' | 'attention' | 'scheduled', RozTask[]>;
  visualState: RozVisualState;
  mainSessionRunning: boolean;
  unread: boolean;
  attentionCount: number;
  activeCount: number;
  scheduledCount: number;
  paused: boolean;
  /** Also include tasks awaiting their first session so the inspector can follow startup. */
  inspectorTasks: RozTask[];
  latestAttentionTitle: string;
};

const EMPTY_OVERVIEW: RozOverview = {
  name: '',
  groups: { active: [], attention: [], scheduled: [] },
  visualState: 'idle',
  mainSessionRunning: false,
  unread: false,
  attentionCount: 0,
  activeCount: 0,
  scheduledCount: 0,
  paused: false,
  inspectorTasks: [],
  latestAttentionTitle: '',
};

function isAttentionTask(task: RozTask): boolean {
  return ROZ_TASK_STATES[taskDisplayStatus(task)].group === 'attention';
}

function isActiveTask(task: RozTask): boolean {
  return ROZ_TASK_STATES[taskDisplayStatus(task)].group === 'active';
}

function withPresence(overview: RozOverview, presence: Pick<RozOverview, 'mainSessionRunning' | 'unread'>): RozOverview {
  let visualState: RozVisualState = 'idle';
  if (overview.paused) visualState = 'paused';
  else if (overview.attentionCount) visualState = 'attention';
  else if (presence.mainSessionRunning) visualState = 'replying';
  else if (presence.unread) visualState = 'unread';
  else if (overview.activeCount) visualState = 'active';
  else if (overview.scheduledCount) visualState = 'scheduled';
  return { ...overview, unread: presence.unread, mainSessionRunning: presence.mainSessionRunning, visualState };
}

/** Derives sidebar and header presence indicators from roz tasks and settings. Used by `useRozOverview` and tests. */
export function deriveRozOverview(
  tasks: RozTask[],
  settings?: Pick<RozSettings, 'paused' | 'name'> | null,
  now = Date.now(),
  presence = { mainSessionRunning: false, unread: false },
): RozOverview {
  const paused = Boolean(settings?.paused);
  const attention = tasks.filter(isAttentionTask).sort((a, b) => b.updated - a.updated);
  const active = tasks.filter(isActiveTask);
  const scheduled = tasks.filter(task => hasUpcomingRozCheck(task, now));

  return withPresence({
    ...EMPTY_OVERVIEW,
    name: settings?.name?.trim() || '',
    groups: { active, attention, scheduled },
    attentionCount: attention.length,
    activeCount: active.length,
    scheduledCount: scheduled.length,
    paused,
    inspectorTasks: tasks.filter(task => !task.deletion).sort((a, b) => b.updated - a.updated),
    latestAttentionTitle: attention[0]?.title ?? '',
  }, presence);
}

type OverviewListener = (next: RozOverview) => void;

let cachedOverview: RozOverview = EMPTY_OVERVIEW;
const listeners = new Set<OverviewListener>();
let inFlightRefresh: Promise<RozTask[] | undefined> | null = null;
let refreshQueued = false;
let generation = 0;

function publishOverview(next: RozOverview): void {
  cachedOverview = next;
  for (const listener of listeners) {
    listener(next);
  }
}

// The list owns live polling while mounted. Register before sidebar/header effects can
// request the legacy history page; the conversation still needs it for its inspector.
let listSnapshot: RozTask[] | undefined;

/** Lets useRozTasks feed the unfiltered live rows to all overview subscribers. */
export function useTaskListOverview(items: RozTaskListItem[] | undefined, enabled: boolean) {
  useLayoutEffect(() => {
    if (!enabled) return;
    listSnapshot = [];
    return () => {
      listSnapshot = undefined;
      queueMicrotask(() => {
        if (!listSnapshot && listeners.size) void fetchRozOverview({ queueIfInFlight: true });
      });
    };
  }, [enabled]);

  useLayoutEffect(() => {
    if (!enabled || !items) return;
    // The legacy overview contract uses full tasks, but never displays instruction text.
    listSnapshot = items.map(item => ({ ...item, requirement: '', criteria: '' }));
    if (listeners.size) publishOverview(deriveRozOverview(listSnapshot, cachedOverview));
  }, [enabled, items]);
}

let nameRevision = 0;

/** Called by RozSettings on a successful write even if the socket is temporarily disconnected. */
export function applySavedRozName(name: string) {
  if (!listeners.size) return;
  nameRevision++;
  publishOverview({ ...cachedOverview, name });
}

async function fetchRozOverview(options: { queueIfInFlight?: boolean } = {}): Promise<RozTask[] | undefined> {
  const tasksApi = api.roz?.tasks;
  const settingsApi = api.roz?.settings;
  if (typeof tasksApi !== 'function') return;

  if (inFlightRefresh) {
    if (options.queueIfInFlight) {
      refreshQueued = true;
    }
    return inFlightRefresh;
  }

  const currentGeneration = generation;
  const requestNameRevision = nameRevision;
  let request: Promise<RozTask[] | undefined> | null = null;
  request = (async () => {
    try {
      const [tasksRes, settingsRes] = await Promise.all([
        listSnapshot ? null : Promise.resolve(tasksApi()),
        typeof settingsApi === 'function' ? Promise.resolve(settingsApi()).catch(() => null) : Promise.resolve(null),
      ]);
      if (currentGeneration !== generation) return;
      const legacy = tasksRes ? await readApiJson<RozTask[]>(tasksRes) : undefined;
      const settings = settingsRes ? await readApiJson<RozSettings>(settingsRes).catch(() => null) : null;
      const tasks = listSnapshot ?? legacy;
      if (!tasks) return;
      if (listeners.size > 0 && currentGeneration === generation) {
        const next = deriveRozOverview(Array.isArray(tasks) ? tasks : [], settings);
        // A stale GET or transient settings failure must not undo a confirmed rename.
        if (!settings || requestNameRevision !== nameRevision) next.name = cachedOverview.name;
        publishOverview(next);
        return tasks;
      }
    } catch {
      // Keep the last known snapshot when unauthenticated, offline, or in isolated unit tests.
    } finally {
      if (inFlightRefresh === request) {
        inFlightRefresh = null;
        const shouldRefetch = refreshQueued && listeners.size > 0 && currentGeneration === generation;
        refreshQueued = false;
        if (shouldRefetch) {
          void fetchRozOverview();
        }
      }
    }
  })();
  inFlightRefresh = request;

  return request;
}

// Share the in-flight overview on route entry, but don't trust an old sidebar
// snapshot or interpret the first page's boundary as a deleted task.
async function findInspectorTask(taskId: string, signal: AbortSignal) {
  const pageSize = 200;
  let tasks = await fetchRozOverview();
  let offset = 0;
  while (!signal.aborted && Array.isArray(tasks)) {
    const match = tasks.find(task => task.id === taskId);
    if (match) return match.deletion ? null : match;
    if (tasks.length < pageSize) return null;
    offset += tasks.length;
    tasks = await readApiJson<RozTask[]>(await api.roz.tasks({ signal }, offset));
  }
  return undefined;
}

/**
 * Provides a shared live presence snapshot (running/waiting/scheduled task counts and pause state)
 * for roz sidebar cards and page headers without duplicating polling requests.
 */
export function useRozOverview() {
  const { t } = useTranslation('roz');
  // Mirrors the shared live presence snapshot so sidebar and header stay synchronized.
  const [overview, setOverview] = useState<RozOverview>(cachedOverview);
  const ws = useOptionalWebSocket();

  const triggerRefresh = useCallback(() => {
    void fetchRozOverview({ queueIfInFlight: true });
  }, []);

  useEffect(() => {
    listeners.add(setOverview);
    void fetchRozOverview();

    return () => {
      listeners.delete(setOverview);
      if (listeners.size === 0) {
        generation += 1;
        inFlightRefresh = null;
        refreshQueued = false;
        cachedOverview = EMPTY_OVERVIEW;
      }
    };
  }, []);

  useEffect(() => {
    if (!ws) return;
    return ws.subscribe((event: ServerEvent) => {
      if (
        event.kind === 'roz_task_event'
        || event.kind === 'roz_task_deleted'
        || event.kind === 'roz_settings_changed'
        || event.kind === 'websocket_reconnected'
      ) {
        triggerRefresh();
      }
    });
  }, [triggerRefresh, ws]);

  const presence = useMainPresence();
  const displayName = overview.name || t('roz:title');
  return useMemo(() => {
    // The overview can be paginated. Side Chat totals come from the complete
    // presence snapshot; don't count a task twice if it is also on this page.
    const mainPending = overview.groups.attention.filter(task => !task.originThreadId && taskDisplayStatus(task) === 'waiting').length;
    const mainRunning = overview.groups.active.filter(task => !task.originThreadId).length;
    const pendingCount = presence.threads
      ? mainPending + presence.threads.reduce((count, row) => count + row.pending, 0)
      : overview.groups.attention.filter(task => taskDisplayStatus(task) === 'waiting').length;
    const runningCount = presence.threads
      ? mainRunning + presence.threads.reduce((count, row) => count + row.running, 0)
      : overview.activeCount;
    return {
      ...withPresence(overview, presence), displayName, findInspectorTask, refresh: triggerRefresh,
      pendingCount, runningCount, mainPending, mainRunning,
    };
  }, [overview, presence, displayName, triggerRefresh]);
}
