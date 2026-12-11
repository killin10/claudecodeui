import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';
import { taskDisplayStatus } from '@shared/personal-agent';
import type { AgentSettings, AgentTask } from '@shared/personal-agent';

export type AssistantVisualState = 'attention' | 'active' | 'paused' | 'idle';

export type AssistantOverview = {
  groups: Record<'active' | 'attention' | 'scheduled', AgentTask[]>;
  visualState: AssistantVisualState;
  attentionCount: number;
  activeCount: number;
  scheduledCount: number;
  paused: boolean;
  stripTasks: AgentTask[];
  sessionTasks: AgentTask[];
  latestAttentionTitle: string;
  nextTrigger: { at: number; title: string } | null;
};

const EMPTY_OVERVIEW: AssistantOverview = {
  groups: { active: [], attention: [], scheduled: [] },
  visualState: 'idle',
  attentionCount: 0,
  activeCount: 0,
  scheduledCount: 0,
  paused: false,
  stripTasks: [],
  sessionTasks: [],
  latestAttentionTitle: '',
  nextTrigger: null,
};

function isAttentionTask(task: AgentTask): boolean {
  const status = taskDisplayStatus(task);
  return status === 'waiting' || status === 'failed' || status === 'interrupted';
}

function isActiveTask(task: AgentTask): boolean {
  const status = taskDisplayStatus(task);
  return status === 'running' || status === 'stopping';
}

function isScheduledTask(task: AgentTask, now: number): boolean {
  if (!task.nextCheck || task.nextCheck <= now) return false;
  return task.status !== 'stopped' && task.status !== 'completed' && task.status !== 'paused';
}

/** Derives sidebar and header presence indicators from personal-agent tasks and settings. Used by `useAssistantOverview` and tests. */
export function deriveAssistantOverview(
  tasks: AgentTask[],
  settings?: Pick<AgentSettings, 'paused'> | null,
  now = Date.now(),
): AssistantOverview {
  const paused = Boolean(settings?.paused);
  const attention = tasks.filter(isAttentionTask).sort((a, b) => b.updated - a.updated);
  const active = tasks.filter(isActiveTask);
  const scheduled = tasks
    .filter((task) => isScheduledTask(task, now))
    .sort((a, b) => (a.nextCheck ?? Number.MAX_SAFE_INTEGER) - (b.nextCheck ?? Number.MAX_SAFE_INTEGER));

  const nextTask = scheduled[0];
  const nextTrigger = nextTask?.nextCheck ? { at: nextTask.nextCheck, title: nextTask.title } : null;

  let visualState: AssistantVisualState = 'idle';
  if (paused) {
    visualState = 'paused';
  } else if (attention.length > 0) {
    visualState = 'attention';
  } else if (active.length > 0) {
    visualState = 'active';
  }

  return {
    groups: { active, attention, scheduled },
    visualState,
    attentionCount: attention.length,
    activeCount: active.length,
    scheduledCount: scheduled.length,
    paused,
    sessionTasks: tasks.filter(task => !task.deletion && task.latestSessionId).sort((a, b) => b.updated - a.updated),
    stripTasks: tasks.filter(task => !task.deletion && (isAttentionTask(task) || isActiveTask(task) || taskDisplayStatus(task) === 'queued')),
    latestAttentionTitle: attention[0]?.title ?? '',
    nextTrigger,
  };
}

type OverviewListener = (next: AssistantOverview) => void;

let cachedOverview: AssistantOverview = EMPTY_OVERVIEW;
const listeners = new Set<OverviewListener>();
let inFlightRefresh: Promise<void> | null = null;
let refreshQueued = false;
let generation = 0;

function publishOverview(next: AssistantOverview): void {
  cachedOverview = next;
  for (const listener of listeners) {
    listener(next);
  }
}

async function fetchAssistantOverview(options: { queueIfInFlight?: boolean } = {}): Promise<void> {
  const tasksApi = api.personalAgent?.tasks;
  const settingsApi = api.personalAgent?.settings;
  if (typeof tasksApi !== 'function') return;

  if (inFlightRefresh) {
    if (options.queueIfInFlight) {
      refreshQueued = true;
    }
    return inFlightRefresh;
  }

  const currentGeneration = generation;
  let request: Promise<void> | null = null;
  request = (async () => {
    try {
      const [tasksRes, settingsRes] = await Promise.all([
        Promise.resolve(tasksApi()),
        typeof settingsApi === 'function' ? Promise.resolve(settingsApi()).catch(() => null) : Promise.resolve(null),
      ]);
      if (!tasksRes || currentGeneration !== generation) return;
      const tasks = await readApiJson<AgentTask[]>(tasksRes);
      const settings = settingsRes ? await readApiJson<AgentSettings>(settingsRes).catch(() => null) : null;
      if (listeners.size > 0 && currentGeneration === generation) {
        publishOverview(deriveAssistantOverview(Array.isArray(tasks) ? tasks : [], settings));
      }
    } catch {
      // Keep the last known snapshot when unauthenticated, offline, or in isolated unit tests.
    } finally {
      if (inFlightRefresh === request) {
        inFlightRefresh = null;
        const shouldRefetch = refreshQueued && listeners.size > 0 && currentGeneration === generation;
        refreshQueued = false;
        if (shouldRefetch) {
          void fetchAssistantOverview();
        }
      }
    }
  })();
  inFlightRefresh = request;

  return request;
}

/**
 * Provides a shared live presence snapshot (running/waiting/scheduled task counts and pause state)
 * for personal-agent sidebar cards and page headers without duplicating polling requests.
 */
export function useAssistantOverview(): AssistantOverview {
  // Mirrors the shared live presence snapshot so sidebar and header stay synchronized.
  const [overview, setOverview] = useState<AssistantOverview>(cachedOverview);
  const ws = useOptionalWebSocket();

  const triggerRefresh = useCallback(() => {
    void fetchAssistantOverview({ queueIfInFlight: true });
  }, []);

  useEffect(() => {
    listeners.add(setOverview);
    void fetchAssistantOverview();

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
        event.kind === 'assistant_task_event'
        || event.kind === 'assistant_task_deleted'
        || event.kind === 'assistant_settings_changed'
        || event.kind === 'websocket_reconnected'
      ) {
        triggerRefresh();
      }
    });
  }, [triggerRefresh, ws]);

  return overview;
}
