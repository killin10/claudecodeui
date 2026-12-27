import { createContext, useContext } from 'react';

import type { RozThreadDetail, RozThreadSource } from '@shared/roz';

/** Roz's four entry points share one in-flight command and one destination. */
export const ThreadContext = createContext<{
  thread?: RozThreadDetail;
  threadId?: string;
  busy: boolean;
  obscured: boolean;
  select: (id?: string) => void;
  open: (source?: RozThreadSource, followupVersion?: number, title?: string) => void;
  manage: (action: 'rename' | 'archive' | 'restore', title?: string) => void;
  create: () => void;
  missing: () => void;
} | null>(null);

export const useThreads = () => useContext(ThreadContext);
