import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import type { RozTaskScope, RozThreadSource } from '@shared/roz';
import type { SubscriptionUsageProvider } from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    // A response that raced cancellation no longer owns the session.
    if (options.signal?.aborted) return response;
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  let data: Record<string, unknown> | null = null;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    if (!response.ok) {
      const statusLabel = response.statusText
        ? `HTTP ${response.status} ${response.statusText}`
        : `HTTP ${response.status}`;
      throw new ApiRequestError(statusLabel, {
        status: response.status,
      });
    }
    throw new ApiRequestError('Invalid JSON response', { status: response.status });
  }
  if (!response.ok || (data && typeof data === 'object' && !Array.isArray(data) && data.success === false)) {
    const raw = data?.error ?? data?.details;
    const payload = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const message =
      (typeof raw === 'string' ? raw : typeof payload.message === 'string' ? payload.message : undefined) ||
      (typeof data?.message === 'string' ? data.message : undefined) ||
      (typeof data?.details === 'string' ? data.details : undefined) ||
      response.statusText ||
      `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: typeof payload.code === 'string' ? payload.code : undefined,
      details: payload.details ?? data?.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope,
 * and by the chat drafts store to say why the server refused a queued message.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

const fileContentPath = (projectId: string, filePath: string) =>
  `/api/file-tree/projects/${projectId}/files/content${query({ path: filePath })}`;

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: (signal?: AbortSignal) => fetch('/api/auth/status', { cache: 'no-store', signal }),
    login: (username: string, password: string) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username: string, password: string) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    changePassword: (currentPassword: string, newPassword: string) =>
      post('/api/auth/password', { currentPassword, newPassword }),
    refresh: () => post('/api/auth/refresh'),
    user: (signal?: AbortSignal) => get('/api/auth/user', { signal }),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: () => get('/api/projects'),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }) => post('/api/projects/clone', cloneRequest),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId }: { cloneId: string }) =>
    `/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  runningSessions: () => get('/api/providers/sessions/running'),
  pinnedSessions: (options: ApiRequestOptions = {}) => get('/api/providers/sessions/pinned', options),
  setSessionPinned: (sessionId: string, isPinned: boolean, options: ApiRequestOptions = {}) =>
    put(`/api/providers/sessions/${encodeURIComponent(sessionId)}/pin`, { isPinned }, options),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  // Starts the session's next message on a fresh context. Its history stays
  // visible; `cleared` is false when there was no context to clear.
  clearSessionContext: (sessionId: string) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/clear-context`),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Composer scheduled messages retain their existing one-time dispatch behavior.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  getFiles: (projectId: string, options: ApiRequestOptions = {}) =>
    get(`/api/file-tree/projects/${projectId}/files${query({ respectGitignore: true })}`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,
  // Per-file size cap (server-configurable) and per-request file count the upload endpoint enforces.
  fileUploadLimits: () => get('/api/file-tree/upload-limits'),

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`),

  createFolder: (folderPath: string) => post('/api/file-tree/create-folder', { path: folderPath }),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string) =>
      post('/api/git/checkout', { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string, sessionId?: string, model?: string | null) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider, sessionId, model, stagedOnly: true }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    opencodeSessionAgent: (sessionId: string) => get(`/api/providers/opencode/sessions/${encodeURIComponent(sessionId)}/agent`),
    capabilities: () => get('/api/providers/capabilities'),
    authStatus: (provider: string, workspacePath?: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status${workspacePath === undefined ? '' : `?workspacePath=${encodeURIComponent(workspacePath)}`}`),
    cliStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/cli`),
    updateCli: (provider: string) =>
      post(`/api/providers/${encodeURIComponent(provider)}/cli/update`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),
    piSettingsPermissions: () => get('/api/providers/pi/settings-permissions'),
    addPiSettingsPermission: (rule: string) => post('/api/providers/pi/settings-permissions', { rule }),
    removePiSettingsPermission: (rule: string) => del(`/api/providers/pi/settings-permissions${query({ rule })}`),
    opencodeSettingsPermissions: (workspacePath?: string) => get(`/api/providers/opencode/settings-permissions${query({ workspacePath })}`),
    saveOpenCodeSettingsPermissions: (input: unknown) => put('/api/providers/opencode/settings-permissions', input),
    changeOpenCodeSavedPermission: (input: unknown) => put('/api/providers/opencode/settings-permissions/saved', input),

    models: (provider: string, workspacePath?: string) => get(`/api/providers/${provider}/models${query({ workspacePath })}`),
    createModel: (provider: string, input: unknown, workspacePath?: string) =>
      post(`/api/providers/${provider}/models${query({ workspacePath })}`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown, workspacePath?: string) =>
      patch(`/api/providers/${provider}/models/${recordId}${query({ workspacePath })}`, input),
    deleteModel: (provider: string, recordId: string | number, workspacePath?: string) =>
      del(`/api/providers/${provider}/models/${recordId}${query({ workspacePath })}`),
    setVisibleBuiltinModels: (provider: string, modelIds: string[], workspacePath?: string) =>
      put(`/api/providers/${provider}/models/visible-builtins${query({ workspacePath })}`, { modelIds }),
    setCustomModelsOnly: (provider: string, enabled: boolean, workspacePath?: string) =>
      put(`/api/providers/${provider}/models/custom-only${query({ workspacePath })}`, { enabled }),
    refreshModels: (provider: string, workspacePath?: string) =>
      post(`/api/providers/${provider}/models/refresh${query({ workspacePath })}`),
    dismissSideQuestion: (sessionId: string, sideQuestionId: string) =>
      del(
        `/api/providers/sessions/${encodeURIComponent(sessionId)}/side-questions/${encodeURIComponent(sideQuestionId)}`,
      ),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
      // The composer's selection, from the same untyped options a send carries.
      model?: unknown;
      effort?: unknown;
      permissionMode?: unknown;
    }) => post('/api/providers/sessions', payload),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    // Antigravity / Codex / Z.ai plan quotas. The server caches for a minute; `refresh` bypasses it.
    subscriptionUsage: (provider: SubscriptionUsageProvider, refresh = false) =>
      get(`/api/providers/subscription-usage${query({ provider, refresh: refresh && 1 })}`),
    sessionActiveModel: (provider: string, sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, options),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),
    setSessionActivePermissionMode: (provider: string, sessionId: string, permissionMode: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-permission-mode`, {
        permissionMode,
      }),
    projectSelection: (provider: string, workspacePath: string) =>
      get(`/api/providers/${provider}/project-selection${query({ workspacePath })}`),

    // One provider's own MCP config; the settings page uses these to toggle a single provider's copy.
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${encodeURIComponent(provider)}/mcp/servers`, payload),
    setMcpServerEnabled: (
      provider: string,
      serverName: string,
      payload: { scope: string; workspacePath?: string; enabled: boolean },
    ) => patch(`/api/providers/${encodeURIComponent(provider)}/mcp/servers/${encodeURIComponent(serverName)}`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${encodeURIComponent(provider)}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    // Cross-provider MCP view: one row per server name; project/local rows need a workspacePath.
    aggregatedMcpServers: ({ workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/mcp/servers${query({ workspacePath })}`),
    saveMcpServerToProviders: (serverName: string, payload: unknown) =>
      put(`/api/providers/mcp/servers/${encodeURIComponent(serverName)}`, payload),
    deleteMcpServerFromAllProviders: (
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(`/api/providers/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`),

    skills: (provider: string, options: { workspacePath?: string; skipInvocations?: boolean } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query(options)}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
    removeSkill: (provider: string, directoryName: string) =>
      del(`/api/providers/${encodeURIComponent(provider)}/skills/${encodeURIComponent(directoryName)}`),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.cloudcli/assets
  assets: {
    uploadFiles: (formData: FormData, requestId?: string) =>
      authenticatedFetch('/api/assets/files', {
        method: 'POST',
        headers: requestId ? { 'X-Upload-Request-ID': requestId } : {},
        body: formData,
      }),
    file: (storedName: string) => get(`/api/assets/files/${encodeURIComponent(storedName)}`),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    mcpStatus: () => get('/api/taskmaster/mcp-status'),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: (signal?: AbortSignal) => get('/api/user/onboarding-status', { signal }),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written. Uses POST rather than PATCH for mobile
    // browser/proxy compatibility (the server accepts both).
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      post('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    // Without `queuedMessage` only the text is written; the stored queued
    // message is left as it is.
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    // Appends to the scope's queued message on the server and returns the
    // message that is now queued.
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      post('/api/user/drafts/queued-message', { scope, queuedMessage }),
    clearQueuedMessage: (scope: string) => del('/api/user/drafts/queued-message', { scope }),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },

    // Outbound webhook for run lifecycle events. `createSecret` is the only
    // response that ever carries the signing secret.
    notificationWebhook: {
      get: () => get('/api/notifications/webhook'),
      save: (config: { url: string; allowHttp: boolean; enabled: boolean }) =>
        put('/api/notifications/webhook', config),
      remove: () => del('/api/notifications/webhook'),
      createSecret: () => post('/api/notifications/webhook/secret'),
      removeSecret: () => del('/api/notifications/webhook/secret'),
      sendTest: () => post('/api/notifications/webhook/test'),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    sendInput: (sessionId: string, input: unknown) => post(`/api/browser-use/sessions/${sessionId}/input`, input),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },

  system: {
    update: () => post('/api/system/update'),
    // Whether the computer running the server is kept awake while agents work.
    keepAwake: () => get('/api/system/keep-awake'),
    saveKeepAwake: (enabled: boolean) => put('/api/system/keep-awake', { enabled }),
  },

  // Roz workspace, settings, tasks, events, and embedded session binding.
  roz: {
    threads: (state: 'open' | 'archived', offset = 0, options: ApiRequestOptions = {}) =>
      get('/api/roz/threads' + query({ state, offset, limit: 100 }), options),
    thread: (id: string, options: ApiRequestOptions = {}) =>
      get('/api/roz/threads/' + encodeURIComponent(id), options),
    threadHistory: (id: string, before?: number, options: ApiRequestOptions = {}) =>
      get('/api/roz/threads/' + encodeURIComponent(id) + '/history' + query({ before }), options),
    createThread: (body: { clientToken: string; title?: string; source?: RozThreadSource; followupVersion?: number }, options: ApiRequestOptions = {}) =>
      post('/api/roz/threads', body, options),
    renameThread: (id: string, body: { clientToken: string; version: number; title: string }, options: ApiRequestOptions = {}) =>
      patch('/api/roz/threads/' + encodeURIComponent(id), body, options),
    archiveThread: (id: string, body: { clientToken: string; version: number; followupId: number | null; followupVersion: number | null }, options: ApiRequestOptions = {}) =>
      post('/api/roz/threads/' + encodeURIComponent(id) + '/archive', body, options),
    restoreThread: (id: string, body: { clientToken: string; version: number }, options: ApiRequestOptions = {}) =>
      post('/api/roz/threads/' + encodeURIComponent(id) + '/restore', body, options),
    eventLocation: (id: number, options: ApiRequestOptions = {}) =>
      get('/api/roz/events/' + id + '/location', options),
    followups: () => get('/api/roz/followups', {signal: AbortSignal.timeout(10000)}),
    resolveFollowup: (body: unknown, options: ApiRequestOptions = {}) => post('/api/roz/followups/resolve', body, options),
    followupSource: (id: number, signal?: AbortSignal) => get(`/api/roz/followups/${id}/source`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    }),
    createFollowup: (body: unknown) => post('/api/roz/followups',body,{signal: AbortSignal.timeout(10000)}),
    changeFollowup: (id: number,body: unknown) => patch(`/api/roz/followups/${id}`,body,{signal: AbortSignal.timeout(10000)}),
    models: (provider: string, options: ApiRequestOptions & { workspacePath?: string } = {}) => {
      const { workspacePath, ...requestOptions } = options;
      return get(`/api/roz/models${query({ provider, ...(workspacePath ? { workspacePath } : {}) })}`, requestOptions);
    },
    archive: (session: string, before?: number, options: ApiRequestOptions = {}) =>
      get(`/api/roz/sessions/${encodeURIComponent(session)}/archive${query({ before })}`, options),
    events: (after = 0, { threadId, through, ...options }: ApiRequestOptions & { threadId?: string; through?: number } = {}) =>
      get('/api/roz/events' + query({ after, threadId, through }), options),
    workspace: (options: ApiRequestOptions = {}) =>
      get('/api/roz/workspace', options),
    previewWorkspaceMove: (target: string, options: ApiRequestOptions = {}) =>
      post('/api/roz/workspace/preview', { target }, options),
    moveWorkspace: (
      payload: { source: string; target: string; renames: Record<string, string> },
      options: ApiRequestOptions = {},
    ) => post('/api/roz/workspace/move', payload, options),
    digestItems: (status: string) => get(`/api/roz/digests/items${query({status})}`),
    digestRerun: (id: string) => post(`/api/roz/digests/sessions/${encodeURIComponent(id)}/rerun`,{}),
    digestExclusion: (id: string) => get(`/api/roz/digests/sessions/${encodeURIComponent(id)}`),
    digestExclude: (id: string, excluded: boolean | null) => patch(`/api/roz/digests/sessions/${encodeURIComponent(id)}`,{excluded}),
    consolidationStatus: () => get('/api/roz/consolidation/status'),
    consolidate: () => post('/api/roz/consolidation/run', {}),
    undoConsolidation: () => post('/api/roz/consolidation/undo', {}),
    contextHistory: () => get('/api/roz/context/history'),
    contextHistoryDiff: (id: string) => get('/api/roz/context/history/' + encodeURIComponent(id) + '/diff'),
    restoreContext: (id: string) => post('/api/roz/context/history/' + encodeURIComponent(id) + '/restore', {}),
    digestStatus: (options: ApiRequestOptions = {}) => get('/api/roz/digests/status',options),
    digestBackfill: (retryFailed: boolean) => post('/api/roz/digests/backfill',{retryFailed}),
    settings: (options: ApiRequestOptions = {}) =>
      get('/api/roz/settings', options),
    saveSettings: (payload: Record<string, unknown>, options: ApiRequestOptions = {}) =>
      put('/api/roz/settings', payload, options),
    memoryTopic: (topic: string) => get('/api/roz/memory/' + encodeURIComponent(topic)),
    saveMemoryTopic: (topic: string, content: string, version: string | null) =>
      put('/api/roz/memory/' + encodeURIComponent(topic), { content, version }),
    deleteMemoryTopic: (topic: string, version: string) =>
      del('/api/roz/memory/' + encodeURIComponent(topic), { version }),
    presence: (options: ApiRequestOptions = {}) => get('/api/roz/presence', options),
    openSession: ({ threadId, ...options }: ApiRequestOptions & { threadId?: string } = {}) =>
      post('/api/roz/session', { threadId }, options),
    tasks: (options: ApiRequestOptions = {}, offset?: number) =>
      get('/api/roz/tasks' + query({ offset }), options),
    taskList: (params: { scope?: RozTaskScope; query?: string; offset?: number; limit?: number }, options: ApiRequestOptions = {}) =>
      get('/api/roz/task-list' + query(params), options),
    taskDetail: (taskId: string, options: ApiRequestOptions = {}, beforeRun?: string) =>
      get(`/api/roz/tasks/${encodeURIComponent(taskId)}` + query({ beforeRun }), options),
    taskDiff: (taskId: string, { scope, ...options }: ApiRequestOptions & { scope?: 'last_commit' } = {}) =>
      get(`/api/roz/tasks/${encodeURIComponent(taskId)}/diff${query({ scope })}`, { ...options, cache: 'no-store' }),
    taskDiffFile: (taskId: string, path: string, { scope, ...options }: ApiRequestOptions & { scope?: 'last_commit' } = {}) =>
      get(`/api/roz/tasks/${encodeURIComponent(taskId)}/diff/file${query({ path, scope })}`, { ...options, cache: 'no-store' }),
    previewWorktreeCleanup: (taskId: string) =>
      get(`/api/roz/tasks/${encodeURIComponent(taskId)}/worktree/cleanup`, { cache: 'no-store' }),
    taskSession: (sessionId: string, options: ApiRequestOptions = {}) =>
      get(`/api/roz/sessions/${encodeURIComponent(sessionId)}/task?optional=1`, options),
    taskCommand: (taskId: string, payload: Record<string, unknown>, options: ApiRequestOptions = {}) =>
      post(`/api/roz/tasks/${encodeURIComponent(taskId)}/commands`, payload, options),
  },
};

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the CloudCLI voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
