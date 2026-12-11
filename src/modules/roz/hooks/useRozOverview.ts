import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useMainPresence } from '@/modules/roz/context/RozPresenceContext';
import { api, readApiJson } from '@/shared/api';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { RozOverview, RozVisualState, ServerEvent } from '@/shared/types';
import { taskDisplayStatus } from '@shared/roz';
import type { RozSettings, RozTask } from '@shared/roz';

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
  stripTasks: [],
  sessionTasks: [],
  latestAttentionTitle: '',
  nextTrigger: null,
};

function isAttentionTask(task: RozTask): boolean {
  const status = taskDisplayStatus(task);
  return status === 'waiting' || status === 'failed' || status === 'interrupted';
}

function isActiveTask(task: RozTask): boolean {
  const status = taskDisplayStatus(task);
  return status === 'running' || status === 'stopping';
}

function isScheduledTask(task: RozTask, now: number): boolean {
  if (!task.nextCheck || task.nextCheck <= now) return false;
  return task.status !== 'stopped' && task.status !== 'completed' && task.status !== 'paused';
}

function withPresence(overview: RozOverview, presence: Pick<RozOverview, 'mainSessionRunning' | 'unread'>): RozOverview {
  let visualState: RozVisualState = 'idle';
  if (overview.paused) visualState = 'paused';
  else if (overview.attentionCount) visualState = 'attention';
  else if (presence.mainSessionRunning) visualState = 'replying';
  else if (presence.unread) visualState = 'unread';
  else if (overview.activeCount) visualState = 'active';
  else if (overview.scheduledCount) visualState = 'scheduled';
  return { ...overview, ...presence, visualState };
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
  const scheduled = tasks
    .filter((task) => isScheduledTask(task, now))
    .sort((a, b) => (a.nextCheck ?? Number.MAX_SAFE_INTEGER) - (b.nextCheck ?? Number.MAX_SAFE_INTEGER));

  const nextTask = scheduled[0];
  const nextTrigger = nextTask?.nextCheck ? { at: nextTask.nextCheck, title: nextTask.title } : null;

  return withPresence({
    ...EMPTY_OVERVIEW,
    name: settings?.name?.trim() || '',
    groups: { active, attention, scheduled },
    attentionCount: attention.length,
    activeCount: active.length,
    scheduledCount: scheduled.length,
    paused,
    sessionTasks: tasks.filter(task => !task.deletion && task.latestSessionId).sort((a, b) => b.updated - a.updated),
    stripTasks: tasks.filter(task => !task.deletion && (isAttentionTask(task) || isActiveTask(task) || taskDisplayStatus(task) === 'queued')),
    latestAttentionTitle: attention[0]?.title ?? '',
    nextTrigger,
  }, presence);
}

type OverviewListener = (next: RozOverview) => void;

let cachedOverview: RozOverview = EMPTY_OVERVIEW;
const listeners = new Set<OverviewListener>();
let inFlightRefresh: Promise<void> | null = null;
let refreshQueued = false;
let generation = 0;

function publishOverview(next: RozOverview): void {
  cachedOverview = next;
  for (const listener of listeners) {
    listener(next);
  }
}

let nameRevision = 0;

/** Called by RozSettings on a successful write even if the socket is temporarily disconnected. */
export function applySavedRozName(name: string) {
  if (!listeners.size) return;
  nameRevision++;
  publishOverview({ ...cachedOverview, name });
}

async function fetchRozOverview(options: { queueIfInFlight?: boolean } = {}): Promise<void> {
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
  let request: Promise<void> | null = null;
  request = (async () => {
    try {
      const [tasksRes, settingsRes] = await Promise.all([
        Promise.resolve(tasksApi()),
        typeof settingsApi === 'function' ? Promise.resolve(settingsApi()).catch(() => null) : Promise.resolve(null),
      ]);
      if (!tasksRes || currentGeneration !== generation) return;
      const tasks = await readApiJson<RozTask[]>(tasksRes);
      const settings = settingsRes ? await readApiJson<RozSettings>(settingsRes).catch(() => null) : null;
      if (listeners.size > 0 && currentGeneration === generation) {
        const next = deriveRozOverview(Array.isArray(tasks) ? tasks : [], settings);
        // A stale GET or transient settings failure must not undo a confirmed rename.
        if (!settings || requestNameRevision !== nameRevision) next.name = cachedOverview.name;
        publishOverview(next);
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
  return useMemo(() => ({ ...withPresence(overview, presence), displayName }), [overview, presence, displayName]);
}
