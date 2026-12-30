const ROZ_ROUTE = '/roz';
const ROZ_TASKS_ROUTE = '/roz/tasks';
const ROZ_EVENT_PREFIX = 'roz-event-';
const ROZ_REPLY_PREFIX = 'roz-reply-';
const ROZ_ARTIFACT_PREFIX = 'artifact-';
const ROZ_REPLY_HASH_PATTERN = /^#(?:roz|assistant)-reply-(\d+)$/;

type RozOutputLocationState = {
  rozOutputPath: string;
  rozOutputLine?: number;
};

/** Route path for the Roz conversation view. */
export const ROZ_CONVERSATION_PATH = ROZ_ROUTE;

/** A Follow-up link identifies a saved item, not a native message or timeline id. */
export function followupSourceId(search: string): number | null {
  const raw = new URLSearchParams(search).get('followupSource');
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

/** A random history-state token addresses one draft, never the latest draft in another tab. */
export function reviewHandoffKey(owner: string, threadId: string | null | undefined, token: unknown) {
  return owner && typeof token === 'string' && /^[a-f0-9]{32}$/.test(token)
    ? `roz:feedback:${owner}:${threadId ?? 'main'}:${token}` : '';
}

/** Builds the DOM anchor id for one Roz task event card. */
export function rozEventAnchorId(id: number | string): string {
  return `${ROZ_EVENT_PREFIX}${id}`;
}

/** Builds the URL hash fragment (`#roz-event-<id>`) for scrolling to a Roz event. */
export function rozEventHash(id: number | string): string {
  return `#${rozEventAnchorId(id)}`;
}

/** Resolve pre-rename event anchors without rewriting the user's URL. */
export function normalizeRozEventHash(hash: string): string {
  return hash.replace(/^#assistant-event-/, '#roz-event-');
}

/** Builds the route URL linking directly to a Roz event in the conversation timeline. */
export function rozEventLink(id: number | string, origin = ROZ_ROUTE): string {
  return `${origin}${rozEventHash(id)}`;
}

/** Builds the route URL that opens the conversation and pre-fills a reply to a task event. */
export function rozReplyLink(id: number | string, origin = ROZ_ROUTE): string {
  return `${origin}#${ROZ_REPLY_PREFIX}${id}`;
}

/** Parses `#roz-reply-<id>` from a location hash, returning the numeric event id or null. */
export function parseRozReplyEventId(hash: string): number | null {
  const match = ROZ_REPLY_HASH_PATTERN.exec(hash);
  return match ? Number(match[1]) : null;
}

/** Builds the DOM anchor id for one task artifact details block. */
export function rozArtifactAnchorId(artifactId: string): string {
  return `${ROZ_ARTIFACT_PREFIX}${artifactId}`;
}

/** Builds the URL hash fragment (`#artifact-<id>`) for opening a task artifact. */
export function rozArtifactHash(artifactId: string): string {
  return `#${rozArtifactAnchorId(artifactId)}`;
}

/** Used by all task surfaces for one-click navigation to the native execution transcript. */
export function rozSessionLink(sessionId: string): string {
  return '/session/' + encodeURIComponent(sessionId);
}

/** Builds the route URL to a task detail view, optionally anchored to a specific artifact. */
export function rozTaskLink(taskId: string, artifactId?: string | null): string {
  const base = `${ROZ_TASKS_ROUTE}/${taskId}`;
  return artifactId ? `${base}${rozArtifactHash(artifactId)}` : base;
}

/** Builds typed router location state requesting the Roz conversation view to open a file in the editor. */
export function createRozOutputLocationState(filePath: string, line?: number | null): RozOutputLocationState {
  return line ? { rozOutputPath: filePath, rozOutputLine: line } : { rozOutputPath: filePath };
}

/** Extracts a valid output file path from untyped React Router location state. */
export function readRozOutputPath(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const candidate = (state as { rozOutputPath?: unknown }).rozOutputPath;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}
