import { createContext } from 'react';

import type { useFollowups } from '@/modules/roz/hooks/useFollowups';

// Isolate the snapshot and draft inside the keyed owner/session subtree.
export const FollowupsContext = createContext<ReturnType<typeof useFollowups> | null>(null);
