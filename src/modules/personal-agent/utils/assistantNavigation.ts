const ASSISTANT_ROUTE = '/assistant';
const ASSISTANT_TASKS_ROUTE = '/assistant/tasks';
const ASSISTANT_EVENT_PREFIX = 'assistant-event-';
const ASSISTANT_REPLY_PREFIX = 'assistant-reply-';
const ASSISTANT_ARTIFACT_PREFIX = 'artifact-';
const ASSISTANT_REPLY_HASH_PATTERN = /^#assistant-reply-(\d+)$/;

type AssistantOutputLocationState = {
  assistantOutputPath: string;
};

/** Route path for the assistant conversation view. */
export const ASSISTANT_CONVERSATION_PATH = ASSISTANT_ROUTE;

/** Builds the DOM anchor id for one assistant task event card. */
export function assistantEventAnchorId(id: number | string): string {
  return `${ASSISTANT_EVENT_PREFIX}${id}`;
}

/** Builds the URL hash fragment (`#assistant-event-<id>`) for scrolling to an assistant event. */
export function assistantEventHash(id: number | string): string {
  return `#${assistantEventAnchorId(id)}`;
}

/** Builds the route URL linking directly to an assistant event in the conversation timeline. */
export function assistantEventLink(id: number | string): string {
  return `${ASSISTANT_ROUTE}${assistantEventHash(id)}`;
}

/** Builds the route URL that opens the conversation and pre-fills a reply to a task event. */
export function assistantReplyLink(id: number | string): string {
  return `${ASSISTANT_ROUTE}#${ASSISTANT_REPLY_PREFIX}${id}`;
}

/** Parses `#assistant-reply-<id>` from a location hash, returning the numeric event id or null. */
export function parseAssistantReplyEventId(hash: string): number | null {
  const match = ASSISTANT_REPLY_HASH_PATTERN.exec(hash);
  return match ? Number(match[1]) : null;
}

/** Builds the DOM anchor id for one task artifact details block. */
export function assistantArtifactAnchorId(artifactId: string): string {
  return `${ASSISTANT_ARTIFACT_PREFIX}${artifactId}`;
}

/** Builds the URL hash fragment (`#artifact-<id>`) for opening a task artifact. */
export function assistantArtifactHash(artifactId: string): string {
  return `#${assistantArtifactAnchorId(artifactId)}`;
}

/** Used by all task surfaces for one-click navigation to the native execution transcript. */
export function assistantSessionLink(sessionId: string): string {
  return '/session/' + encodeURIComponent(sessionId);
}

/** Builds the route URL to a task detail view, optionally anchored to a specific artifact. */
export function assistantTaskLink(taskId: string, artifactId?: string | null): string {
  const base = `${ASSISTANT_TASKS_ROUTE}/${taskId}`;
  return artifactId ? `${base}${assistantArtifactHash(artifactId)}` : base;
}

/** Builds typed router location state requesting the assistant conversation view to open a file in the editor. */
export function createAssistantOutputLocationState(filePath: string): AssistantOutputLocationState {
  return { assistantOutputPath: filePath };
}

/** Extracts a valid output file path from untyped React Router location state. */
export function readAssistantOutputPath(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const candidate = (state as { assistantOutputPath?: unknown }).assistantOutputPath;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}
