import type { TranscriptReadingPosition } from '@/shared/types';
import { createSessionLru } from '@/shared/utils';

/** Private to the chat transcript; never persist message bodies or DOM references. */
export const transcriptReadingCache = createSessionLru<TranscriptReadingPosition>('chat:reading-positions:v1', value => {
  if (value && typeof value.anchor === 'string' && typeof value.timestamp === 'string'
    && Number.isFinite(value.anchorOffset) && Number.isFinite(value.scrollTop) && value.scrollTop >= 0
    && Number.isSafeInteger(value.visibleMessageCount) && value.visibleMessageCount > 0) return value;
  return undefined;
});
