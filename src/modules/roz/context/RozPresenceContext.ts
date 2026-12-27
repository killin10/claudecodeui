import { createContext, useContext } from 'react';

import type { RozPresence } from '@shared/roz';
import type { useRozUnread } from '@/modules/roz/hooks/useRozUnread';

/** Read-only view for Roz entries. Only the visible transcript gets to acknowledge a snapshot. */
export const RozPresenceContext = createContext<{
  owner: string;
  mainSessionRunning: boolean;
  unread: boolean;
  threads?: RozPresence['threads'];
  refreshPresence?: () => void;
} & Partial<Pick<ReturnType<typeof useRozUnread>, 'unreadIds' | 'cursors' | 'acknowledge'>>>({
  owner: '', mainSessionRunning: false, unread: false,
});

export const useMainPresence = () => useContext(RozPresenceContext);

/** Missing from an authoritative active set means archived. Fail closed while the first snapshot loads. */
export function useThreadReadOnly(id?: string | null) {
  const { threads } = useMainPresence();
  return Boolean(id && !threads?.some(row => row.threadId === id));
}
