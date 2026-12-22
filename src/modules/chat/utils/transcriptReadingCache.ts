import type { TranscriptReadingPosition } from '@/shared/types';

const STORAGE_KEY = 'chat:reading-positions:v1';
const MAX_POSITIONS = 50;

function valid(value: TranscriptReadingPosition) {
  return value && typeof value.anchor === 'string' && typeof value.timestamp === 'string'
    && Number.isFinite(value.anchorOffset) && Number.isFinite(value.scrollTop) && value.scrollTop >= 0
    && Number.isSafeInteger(value.visibleMessageCount) && value.visibleMessageCount > 0;
}

function hydrate() {
  const entries = new Map<string, TranscriptReadingPosition>();
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]');
    if (Array.isArray(stored)) {
      for (const pair of stored.slice(-MAX_POSITIONS)) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && valid(pair[1])) entries.set(pair[0], pair[1]);
      }
    }
  } catch {
    // Disabled storage and malformed JSON are both a cold start.
  }
  return entries;
}

// Keep one authoritative LRU across route unmounts, even in storage-restricted tabs.
const positions = hydrate();

function persist() {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...positions]));
  } catch {
    // Do not revive a stale anchor on reload after a failed update or delete.
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* memory only */ }
  }
}

/** Private to the chat transcript; never persist message bodies or DOM references. */
export const transcriptReadingCache = {
  get(key: string) {
    const position = positions.get(key);
    if (position) {
      positions.delete(key);
      positions.set(key, position);
      persist();
    }
    return position;
  },
  set(key: string, position: TranscriptReadingPosition) {
    if (!valid(position)) return;
    positions.delete(key);
    positions.set(key, position);
    if (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value!);
    persist();
  },
  delete(key: string) {
    if (positions.delete(key)) persist();
  },
};
