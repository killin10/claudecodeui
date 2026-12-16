import { useCallback, useRef, useState } from 'react';
import type { PointerEvent } from 'react';

import { useSidebarPointerGuard } from '@/modules/sidebar/hooks/useSidebarPointerGuard';
import type { RecentConversationListItem } from '@/shared/types';

/** Keep pointerdown and pointerup on the same link while live activity changes its rank. */
export function useRecentConversationOrder(rows: RecentConversationListItem[]) {
  // Keep only the order: every rendered row must come from the latest live snapshot.
  const [order, setOrder] = useState<string[] | null>(null);
  const hovering = useRef(false);
  const release = useCallback((cancelled: boolean) => {
    if (cancelled) hovering.current = false;
    if (!hovering.current) setOrder(null);
  }, []);
  const { pressed, onPointerDown } = useSidebarPointerGuard(release);

  const freeze = () => setOrder(previous => previous ?? rows.map(row => row.sessionId));
  const handlers = {
    onPointerEnter(event: PointerEvent) {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      hovering.current = true;
      freeze();
    },
    onPointerLeave(event: PointerEvent) {
      if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
      hovering.current = false;
      if (!pressed.current.size) setOrder(null);
    },
    onPointerDownCapture(event: PointerEvent) {
      onPointerDown(event);
      freeze();
    },
  };

  if (!order) return { rows, handlers };

  // Drop missing IDs immediately. Append new rows (including older pages) without
  // inserting above existing targets, and hold their positions on subsequent deltas.
  const remaining = new Map(rows.map(row => [row.sessionId, row]));
  const ordered: RecentConversationListItem[] = [];
  for (const id of order) {
    const row = remaining.get(id);
    if (row) {
      ordered.push(row);
      remaining.delete(id);
    }
  }
  if (ordered.length !== order.length || remaining.size) {
    ordered.push(...remaining.values());
    setOrder(ordered.length ? ordered.map(row => row.sessionId) : null);
  }
  return { rows: ordered, handlers };
}
