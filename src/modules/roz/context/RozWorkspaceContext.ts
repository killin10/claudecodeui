import { createContext, useContext } from 'react';

import { rozSessionLink } from '@/modules/roz/utils/rozNavigation';
import type { RozTask } from '@shared/roz';

/** Follow the executor until an active review actually has a native session. */
export function activeRozSessionId(task: RozTask) {
  return task.activeSessionRole === 'reviewer' && task.latestReviewSessionId
    ? task.latestReviewSessionId : task.latestSessionId;
}

export function createTaskObservation(
  tasks: ReadonlyMap<string, RozTask>,
  selected: string | null,
  observe?: (sessionId: string, task?: RozTask) => void,
) {
  return {
    enabled: Boolean(observe),
    target(taskId: string, fallbackSessionId?: string | null) {
      const task = tasks.get(taskId);
      const live = task && activeRozSessionId(task);
      const id = live || fallbackSessionId;
      if (!id) return null;
      return {
        selected: id === selected,
        href: rozSessionLink(id),
        // Historical sessions need their own role binding, not today's task metadata.
        open: observe && (() => observe(id, live ? task : undefined)),
      };
    },
  };
}

/** Binds embedded workspace controls to the Roz header and coordinates the two side panels. */
export const RozWorkspaceContext = createContext<{
  toolbar: HTMLElement | null;
  fillReview?: (id: string, title: string, feedback: string) => void;
  review?: { slot: HTMLElement | null; id?: string; select: (id?: string) => void };
  unread: boolean;
  /** The editor yields to this session, or to the task itself while it has no session. */
  selected: string | null;
  observation?: ReturnType<typeof createTaskObservation>;
  panelKey: string;
  explicitOpen: boolean;
  close: () => void;
} | null>(null);

export const useRozWorkspace = () => useContext(RozWorkspaceContext);
