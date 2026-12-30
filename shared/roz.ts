import { fromMarkdown } from 'mdast-util-from-markdown';

import { redactCredentials } from './credentials.js';

//----------------- ROZ FOLLOW-UPS ------------
/** Local time thresholds, in milliseconds. Only the server chooses write timestamps. */
export const FOLLOWUP_DAY = 86_400_000;
/** Auto capture stops at seven; user-initiated additions have a separate hard limit. */
export const FOLLOWUP_LIMITS = { auto: 7, manual: 20, title: 48, point: 160, excerpt: 4096, stale: 14 * FOLLOWUP_DAY } as const;
/** The browser and server reject credential-bearing or already masked card text.
 * Source excerpts can still display the safe portions of such messages. */
export function unsafeFollowupText(value: string): boolean {
  return /\[REDACTED\]/i.test(value) || redactCredentials(value) !== value;
}

/** Owner-scoped timeline entry, task or app session. Manual refs are opaque server-generated IDs. */
export type FollowupAnchor = { kind: 'main_message' | 'task_delivery' | 'manual' | 'task' | 'session' | 'side_chat'; ref: string };
/** Live view; closed rows are retained briefly for undo, never returned by the list. */
export type Followup = {
  id: number; version: number; anchor: FollowupAnchor; title: string; point: string;
  state: 'open' | 'snoozed'; updatedAt: number; snoozedUntil: number | null;
  /** Transient, only while the original bookmark is awaiting a model response. */
  refining?: boolean;
  source: { available: boolean; href: string | null; excerpt?: string; threadId?: string };
};
/** On-demand, redacted source. Only a unique match within the mounted binding may locate a native turn. */
export type FollowupSource = {
  anchor: FollowupAnchor; href: string | null; excerpt: string;
  native?: { session: string; role: 'user' | 'assistant'; unique: boolean; truncated: boolean };
};
/** The complete bounded snapshot; use serverNow for time-based state changes. */
export type FollowupSnapshot = { mode: 'off' | 'manual' | 'auto'; serverNow: number; items: Followup[] };
/** An operation acknowledgement is not a fresh snapshot. */
export type FollowupReceipt = { id: number; version: number; effect: 'created' | 'existing' | 'changed' };
/** Available versioned mutations on a captured item. */
export type FollowupAction = 'snooze' | 'resume' | 'close' | 'reopen';
/** Only an exact, unique native match can be saved without selecting a source. */
export type FollowupResolution = {
  exact: boolean;
  candidates: { anchor: FollowupAnchor; at: number; excerpt: string }[];
  before: number | null;
};
// ---------------------------

/** Executors with native support for Roz sessions and scoped task tools. */
export const rozProviders = { opencode: 'OpenCode', codex: 'Codex', antigravity: 'Antigravity', pi: 'Pi' } as const;
export type RozExecution = { provider: keyof typeof rozProviders; model: string; effort: string; permissionMode: string };

/** Shared by Roz's execution picker and server parser; explicit overrides are validated separately. */
export function inheritedPermissionMode(previous: string, supported: readonly string[]): string {
  return supported.includes(previous) ? previous : 'default';
}

export type RozTriggerKind = 'cron' | 'once' | 'deadline' | 'file_watch' | 'heartbeat';

/** Web and Main MCP configuration stored under the cron trigger's spec.sensor. */
export type RozSensorConfig = { command: string[]; cwd?: string; timeoutSec?: number };

/** Immutable external event data carried by a single scheduled run. */
export type RozSensorBatch = {
  v: 1;
  events: Array<{ eventKey: string; entityKey?: string; type: string; data: Record<string, unknown> }>;
};

/** A committed check, not the outcome of the model that may consume it. */
export type RozSensorCheck = {
  at: string;
  durationMs: number;
  status: 'noop' | 'queued' | 'error';
  reason: string;
  newEvents: number;
  runId?: string;
};

/** Task detail deliberately omits cursor contents and lease credentials. */
export type RozSensorDetail = {
  config: RozSensorConfig;
  failures: number;
  alerted: boolean;
  probing: boolean;
  budgetBlocked: boolean;
  recent: RozSensorCheck[];
};

function validSensorString(arg: unknown): arg is string {
  return typeof arg === 'string' && !!arg.trim() && !/[\0\uD800-\uDFFF]/u.test(arg)
    && new TextEncoder().encode(arg).length <= 4096;
}

/** Validate the editor fields independently. The server also verifies the native directory. */
export const sensorFields = {
  command: (value: unknown) => Array.isArray(value) && value.length >= 1 && value.length <= 32 && value.every(validSensorString),
  cwd: (value: unknown) => validSensorString(value) && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value),
  timeoutSec: (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 300,
};

/** Shared by the Web editor and command handler. Reject unknown fields rather than silently dropping them. */
export function validSensorConfig(value: unknown): value is RozSensorConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['command', 'cwd', 'timeoutSec'].includes(key))) return false;
  const { command, cwd, timeoutSec } = value as RozSensorConfig;
  return sensorFields.command(command) && (cwd === undefined || sensorFields.cwd(cwd))
    && (timeoutSec === undefined || sensorFields.timeoutSec(timeoutSec));
}

/** Scheduling outcome, independent of the final executor's delivery status. */
export type RozWaitOutcome = 'matched' | 'timed_out' | 'cancelled';

export type RozTriggerSummary = {
  /** Retain the Wait-Once window even after both next-fire times have been cleared. */
  waitStartedAt?: number;
  waitDeadline?: number;
  waitResolvedAt?: number;
  waitProbes?: number;
  id: string;
  kind: RozTriggerKind;
  cron: string | null;
  timezone: string;
  enabled: boolean;
  nextFireAt: number;
  lastFiredAt: number | null;
  lastSucceededAt: number | null;
  lastError: string | null;
};

/** Stateless drafts never inherit permissions or a model from interactive execution. */
export type RozAuxiliary = Pick<RozExecution, 'provider' | 'model' | 'effort'>;
/** An empty model means no drafts, not the provider's default model. */
export const DEFAULT_ROZ_AUXILIARY: RozAuxiliary = { provider: 'pi', model: '', effort: 'low' };

/** Per-owner opt-in configuration for background, tool-free session summaries. */
export type RozDigestSettings = {
  excludedProjects: string[];
  enabled: boolean; idleMinutes: number; backfillDays: number; maxPerHour: number; includeTaskSessions: boolean;
};
/** Daily local server hour; opt-in is independent of manual runs. */
export type RozConsolidationSettings = { enabled: boolean; hour: number };
export const DEFAULT_ROZ_CONSOLIDATION: RozConsolidationSettings = { enabled: false, hour: 3 };

/** Owner-only status. Run times are epoch milliseconds; the cursor matches SQLite's UTC timestamp. */
export type RozConsolidationStatus = {
  running: boolean;
  lastRunAt: number | null;
  lastOutcome: 'updated' | 'unchanged' | 'skipped' | 'rejected' | 'conflict' | 'failed' | null;
  reason: 'no_new_digests' | null;
  /** Time of the reviewed write, retained across later runs which made no changes. */
  lastChangeAt?: number;
  lastSummary: string;
  lastDiff: string;
  lastError: string | null;
  lastDigestUpdatedAt: string | null;
  lastSnapshotIds: string[];
  canUndo: boolean;
  nextRunAt: number | null;
};

/** A pre-write snapshot compared to the next snapshot of that file or its current contents. */
export type RozSnapshotDiff = { target: 'next' | 'current' | null; diff: string };

/** Metadata only; snapshot contents stay on disk. */
export type RozContextSnapshot = { id: string; timestamp: number; file: string; summary: string };

/** Live owner-scoped progress shared by the digest worker, API and settings view. */
export type RozDigestJob = {sessionId:string;title:string;provider:string;cursor:number;total:number;slice:number;maxSlices:number;startedAt:string};
/** Bounded in-memory history; no transcript or prompt is included. */
export type RozDigestEvent = Pick<RozDigestJob,'sessionId'|'title'|'provider'|'cursor'|'total'> & {
  at:string; outcome:'ready'|'partial'|'skipped'|'failed'|'rate_limited'; mode:'model'|'rule'|null;
  model:string|null; durationMs:number; reason:string|null;
};
/** Effective per-session policy. Null override follows the owner’s rules. */
export type RozDigestExclusion = { excluded: boolean; override: boolean | null; reason: 'manual' | 'project' | null };
/** Settings detail for an ordinary session or a read-only Roz discussion day (link /roz). */
export type RozDigestItem = {sessionId:string;title:string;provider:string;projectPath:string|null;status:string;excluded:boolean;
  excludeReason: RozDigestExclusion['reason']; excludeOverride: boolean | null;
  summary:string;topics:string[];decisions:string[];artifacts:string[];openItems:string[];modelUsed:string|null;sourceMsgCount:number;
  retryCount:number;nextRetryAt:string|null;lastError:string|null;lastActivityAt:string;updatedAt:string|null;link:string};

export const DEFAULT_ROZ_DIGEST: RozDigestSettings = {
  enabled: false, idleMinutes: 30, backfillDays: 7,
  maxPerHour: 20, includeTaskSessions: true, excludedProjects: [],
};
/** Only Pi currently guarantees no native session, no MCP and no tools on its draft path. */
export const DIGEST_PROVIDERS: readonly RozExecution['provider'][] = ['pi'];

/** Settings controls can check the selection locally; the server also validates the adapter and catalog. */
export function hasAuxiliaryModel(value?: RozAuxiliary): value is RozAuxiliary {
  return !!value && DIGEST_PROVIDERS.includes(value.provider) && typeof value.model === 'string' && !!value.model.trim();
}

/** Maximum number of Unicode code points in a trimmed Roz name. */
export const ROZ_NAME_LIMIT = 40;

/** The settings list shows only policy, never the local directory values. */
export type MemoryPolicy = 'summary' | 'required' | 'off' | 'invalid';

type RuleKey = 'roz_path' | 'roz_mode';
type RuleLine = { index: number; prefix: string; value: string; suffix: string };

function headerEnd(lines: string[]) {
  return lines[0].trimEnd() === '---'
    ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---')
    : -1;
}

function validDirectory(value: string) {
  return (value.startsWith('/') || value.startsWith('~/')) && Array.from(value).length <= 512
    && !/[\x00-\x1f$*?[\]{}\\]/.test(value) && !value.split('/').includes('..')
    && !value.split('/').includes('.') && !/^\/+$/.test(value);
}

// Preserve the delimiters, quoting, inline comments and line endings of existing fields.
function ruleLine(line: string, index: number): RuleLine | undefined {
  const match = /^(roz_(?:mode|path)[ \t]*:[ \t]+)(.*)$/.exec(line);
  if (!match) return;
  const [, prefix, raw] = match;
  if (/^["']/.test(raw)) {
    const quoted = /^(["'])(.*?)\1([ \t]+#.*|[ \t]*)$/.exec(raw);
    if (!quoted || quoted[2].includes(quoted[1])) return;
    return { index, prefix: prefix + quoted[1], value: quoted[2], suffix: quoted[1] + quoted[3] };
  }
  if (/^[|>[\]{}!&*#]/.test(raw)) return;
  const comment = raw.search(/[ \t]+#/);
  return { index, prefix, value: comment < 0 ? raw : raw.slice(0, comment), suffix: comment < 0 ? '' : raw.slice(comment) };
}

function parseRuleHeader(lines: string[], end: number) {
  const fields: Partial<Record<RuleKey, RuleLine>> = {};
  const seen = new Set<string>();
  if (end < 0 && lines[0].trimEnd() === '---') return;
  for (let i = 1; i < end; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    // Never interpret a line inside an unfinished scalar or nested mapping as a rule.
    const pair = /^([^\s:#'"][^:]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!pair) return;
    const key = pair[1].trimEnd();
    if (seen.has(key)) return;
    seen.add(key);
    if (key !== 'roz_path' && key !== 'roz_mode') {
      const raw = pair[2] ?? '';
      if (/^["']/.test(raw) && !/^(["']).*\1(?:\s+#.*)?\s*$/.test(raw)) return;
      if (/^[{[]/.test(raw) && !/[\]}](?:\s+#.*)?\s*$/.test(raw)) return;
      continue;
    }
    const field = ruleLine(line, i);
    if (!field) return;
    fields[key] = field;
  }
  return fields;
}

/** Shared by the settings editor and the server. Only the server expands a leading ~/. */
export function memoryRule(content: string) {
  const lines = content.split('\n');
  const end = headerEnd(lines);
  const fields = parseRuleHeader(lines, end);
  // Legacy complex headers without rules remain manually editable and need no warning badge.
  const brokenRule = !fields && lines.slice(1, end < 0 ? undefined : end)
    .some(line => /^\s*["']?roz_(path|mode)\b/.test(line));
  const path = fields?.roz_path?.value ?? '';
  const paths = fields?.roz_path ? path.split(',').map(part => part.trim()) : [];
  const mode = fields?.roz_mode?.value.trim() ?? 'summary';
  let policy: MemoryPolicy | undefined;
  if (brokenRule || paths.length > 3 || !paths.every(validDirectory)
    || (mode !== 'summary' && mode !== 'required' && mode !== 'off')) policy = 'invalid';
  else if (paths.length) policy = mode;
  // Consolidation may edit title/description, but must preserve even explicit defaults,
  // unknown fields, quoting and inline comments that the normalized policy cannot represent.
  const protectedLines = end < 0 ? [] : lines.slice(1, end)
    .map(line => line.replace(/\r$/, ''))
    .filter(line => line.trim() && !/^(?:title|description)\s*:/.test(line));
  return { path, paths, mode, policy, editable: !!fields, protectedLines };
}

/** Patch one supported field in the same Markdown draft, without reformatting unrelated lines. */
export function editMemoryRule(content: string, key: RuleKey, value: string) {
  const lines = content.split('\n');
  const end = headerEnd(lines);
  const fields = parseRuleHeader(lines, end);
  if (!fields || /[\r\n]/.test(value)) return content;
  const field = fields[key];
  const cr = lines[0].endsWith('\r') ? '\r' : '';
  const next = key + ': ' + value;
  if (field) {
    const { index, prefix, suffix } = field;
    const ending = lines[index].endsWith('\r') ? '\r' : '';
    if (value) lines[index] = prefix + value + suffix + ending;
    else if (suffix.includes('#')) lines[index] = suffix.slice(suffix.indexOf('#')) + ending;
    else lines.splice(index, 1);
  } else if (value && end >= 0) lines.splice(end, 0, next + cr);
  else if (value) lines.unshift('---' + cr, next + cr, '---' + cr);
  return lines.join('\n');
}

/** Shared by Roz's file index and settings editor. Only top-level, single-line YAML values are indexed. */
export function summarizeMemoryTopic(content: string): string {
  const lines = content.split(/\r?\n/);
  const end = headerEnd(lines);
  let title = '';
  let description = '';
  for (let i = 1; i < end; i++) {
    const match = /^(title|description)\s*:\s+(.*)$/.exec(lines[i]);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(value);
      if (!quoted) continue;
      value = quoted[2].trim();
    } else {
      if (/^[#|>]/.test(value)) continue;
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (match[1] === 'title') title = value;
    else description = value;
  }
  const summary = [title, description].filter(Boolean).join(' · ')
    || lines.slice(end + 1).find(line => line.trim() && !/^\s*(?:#{1,6}\s+)?["']?roz_(path|mode)\b/.test(line))
      ?.trim().replace(/^#{1,6}\s+/, '')
    || '';
  return Array.from(summary).slice(0, 120).join('');
}

/** Local Roz state returned to the authenticated workspace. */
export type RozSettings = RozExecution & {
  /** Empty or absent uses the localized Roz title. */
  name?: string;
  auxiliary?: RozAuxiliary;
  digest?: RozDigestSettings;
  consolidation?: RozConsolidationSettings;
  /** Optional dedicated execution defaults for newly created tasks. `null` inherits the main conversation executor. */
  taskExecution?: RozExecution | null;
  /** Optional review defaults; inherits the main executor rather than task defaults. */
  reviewExecution?: RozExecution | null;
  /** Local Markdown source and optimistic concurrency token returned by the settings API. */
  workspacePath?: string;
  contextVersion?: string;
  memoryTopics?: { topic: string; filename: string; summary: string; policy?: MemoryPolicy }[];
  instructions: string;
  profile: string;
  memory: string;
  paused?: boolean;
  dailyRunLimit?: number;
  /** Owner's optional simultaneous background task limit. Zero disables it; omitted on write preserves the setting. */
  maxConcurrentRuns?: number;
};
export type RozStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'interrupted';
/** Labels returned by task list/detail reads; never used to control scheduling. */
export type RozTaskDisplayStatus = RozStatus | 'scheduled' | 'awaitingResult';
/** Per-task review budget; only the scheduler advances round. */
export type RozReviewPolicy = Partial<Omit<RozExecution, 'permissionMode'>> & {
  enabled: true; maxRounds: number; round: number; focus?: string;
};
/** Independent native session streams sharing a single task queue. */
export type RozSessionRole = 'executor' | 'reviewer';
/** Persisted by Database, shared by Roz execution and review. Ownership is granted only after checkout verification. */
export type RozWorktree = {
  repoRoot: string;
  commonDir: string;
  worktreePath: string;
  relativeDir: string;
  /** Computed for task detail and get_task; never used as a trusted path. */
  effectiveCwd?: string;
  branch: string;
  branchMode: 'auto' | 'existing' | 'create';
  branchOwned: boolean;
  generation: number;
  state: 'pending' | 'creating' | 'ready' | 'removing' | 'removed';
  baseSha?: string;
  baseline?: string;
  expectedSha?: string;
  operationId?: string;
  terminalAt?: number;
  needsAttention?: boolean;
  needsCheck?: boolean;
  mergedBaseSha?: string;
  mergeKind?: 'ancestor' | 'squash';
  branchDeleted?: boolean;
  /** Invalidates outstanding manual confirmations after an unsuccessful attempt. */
  lastCleanupAttempt?: string;
  /** Last output row in a retired checkout. The next generation uses the same absolute path. */
  removedThrough?: number;
  canRebuild?: boolean;
  /** Explicit replacement of a missing external branch, pinned before enqueue. */
  rebuildFrom?: string;
  tip?: string;
  blockedRunId?: string;
  reason?: string;
};
/** Read-only task comparison. A removed Worktree can use retained objects, never the source working tree. */
export type RozTaskDiff = {
  status: 'ok' | 'worktree_cleaned' | 'not_git_repo' | 'unavailable' | 'no_parent';
  /** Only workspace includes pending changes. All other modes pin both endpoints. */
  mode?: 'workspace' | 'task' | 'cleaned_worktree' | 'last_commit';
  head?: string;
  repo: string;
  worktree?: string;
  branch?: string;
  baseline?: string;
  base?: string;
  truncated?: boolean;
  files: Array<{
    path: string; added: number; removed: number; patch: string; binary?: boolean; truncated?: boolean;
    /** Total new-side lines for patches whose final three context lines may not reach EOF. */
    newLines?: number;
  }>;
};

/** Read-only contents for one changed path. A truncated prefix includes only complete lines.
 * Binary files have no lines. Deleted files use the old side of the comparison. */
export type RozTaskDiffFile = {
  lines: string[];
  truncated?: boolean;
  binary?: boolean;
};

//----------------- ROZ CONVERSATIONS ------------
/** Stable, owner-scoped reference. A delivery identifies one event, never the task's latest output. */
export type RozThreadSource = { kind: 'main_message' | 'task_delivery' | 'followup'; ref: string };
/** Frozen at archive. The high-water mark is a timeline id, not an unread or model cursor. */
export type RozThreadDigest = {
  version: number; archivedAt: number; through: number; status: 'basic' | 'skipped';
  title: string; summary: string; artifacts: Pick<RozArtifact, 'id' | 'title'>[];
  /** Older archives have only a summary. Discussion excerpts alone are not durable decisions. */
  conclusionLink?: string;
  decision?: string;
  deliveries?: Array<{ eventId: number; taskId: string; link: string; summary: string }>;
};
/** Side Chat metadata. Main has no row. Version is only for optimistic writes. */
export type RozThread = {
  id: string; title: string; autoTitle: boolean; version: number;
  source: RozThreadSource | null; followupId: number | null; followupVersion: number | null;
  createdAt: number; updatedAt: number; archivedAt: number | null;
};
/** Resolved on each read. Missing material means the reference is no longer accessible. */
export type RozThreadDetail = RozThread & {
  material: { title: string; excerpt: string; taskId?: string; href: string | null;
    artifacts: Pick<RozArtifact, 'id' | 'title' | 'version'>[] } | null;
  digest: RozThreadDigest | null;
};
/** Chronological page. Use before as the exclusive cursor to retrieve earlier entries. */
export type RozThreadHistory = { entries: (RozMessage | RozTaskEvent)[]; before: number | null };
/** Latest incoming item is a snapshot, not a read acknowledgement. */
export type RozPresence = {
  /** Pending decisions and current failures across writable conversations, independent of task pagination. */
  needsInput?: Array<{ taskId: string; threadId: string | null; eventId: number | null; kind: 'draft' | 'question' | 'issue' }>;
  sessionId: string | null; latestId: number;
  threads: Array<{ threadId: string; version: number; latestId: number; pending: number; running: number }>;
};
/** Authenticated navigation target for both legacy Main links and Side Chat events. */
export type RozEventLocation = { threadId: string | null; eventId: number; url: string };
/** Committed invalidations carry identifiers only. Old broadcasts without location invalidate global state. */
export type RozThreadNotification =
  | { kind: 'roz_thread_changed'; threadId: string; version: number; change: 'create' | 'rename' | 'archive' | 'restore' | 'followup' | 'digest' }
  | { kind: 'roz_followups_changed'; id?: number; version?: number }
  | { kind: 'roz_task_event' | 'roz_task_deleted'; threadId?: string | null; taskId?: string; eventId?: number }
  | { kind: 'roz_session_bound' | 'roz_main_turn_settled'; threadId: string | null; sessionId: string; eventId?: number };

// ---------------------------
export type RozTask = RozExecution & {
  /** Best-effort executor boundaries, absent on legacy tasks and outside Git. */
  gitBaseSha?: string | null;
  gitHeadSha?: string | null;
  originThreadId?: string | null;
  originUrl?: string;
  /** A damaged non-NULL record stays isolated, even when its paths are unreadable. */
  worktree?: RozWorktree | { state: 'invalid'; reason: string; blockedRunId?: string } | null;
  reviewPolicy?: RozReviewPolicy | null;
  latestReviewSessionId?: string | null;
  activeSessionRole?: RozSessionRole | null;
  /** Ordered prerequisite IDs; list/detail also include accessible labels outside the current page. */
  dependsOn?: string[];
  dependencies?: Array<{ id: string; title: string; status: RozStatus }>;
  displayStatus?: RozTaskDisplayStatus;
  waitOnce?: boolean;
  waitOutcome?: RozWaitOutcome | null;
  trackingCron?: string;
  sensorBound?: boolean;
  trackingZone?: string;
  nextCheck?: number;
  deadline?: number;
  questionEvent?: number | null;
  latestSessionId?: string | null;
  latestSessionRunState?: RozRunState | null;
  latestArtifact?: string | null;
  latestFile?: string | null;
  deletion?: number;
  cwd: string;
  id: string;
  title: string;
  requirement: string;
  criteria: string;
  approval: number;
  revision: number;
  status: RozStatus;
  summary: string;
  question: string;
  questionId: string;
  updated: number;
};
/** Rows for the task browser and its header never include the two long instruction fields. */
export type RozTaskListItem = Omit<RozTask, 'requirement' | 'criteria'> & {
  /** Live probe slot for disabling the quick action. Confirmation rechecks the durable lease. */
  sensorProbing?: boolean;
  /** An enabled Wait-Once probe failed and will retry at the next tick. */
  waitRetrying?: boolean;
};
/** Task browser filters, including the legacy paused deep link. */
export type RozTaskScope = 'all' | 'attention' | 'active' | 'scheduled' | 'closed' | 'paused';
/** Counts span the whole query, independent of the selected filter and loaded pages. */
export type RozTaskPage = {
  items: RozTaskListItem[];
  counts: Record<Exclude<RozTaskScope, 'paused'>, number>;
  closedCount: number;
  total: number;
  nextOffset: number | null;
  now: number;
};

/** Shared by the task browser and server so paged matches use the same section as live rows. */
export function taskListGroup(task: RozTaskListItem) {
  const status = taskDisplayStatus(task);
  if (status === 'completed' || status === 'stopped') return 'closed';
  if (status === 'failed' || status === 'interrupted' || status === 'waiting') return 'attention';
  if (task.trackingCron || status === 'scheduled' || (status === 'paused' && task.nextCheck)) return 'scheduled';
  return 'active';
}

/** Legacy scheduled links also show upcoming checks even while another turn is running. */
export function matchesTaskScope(task: RozTaskListItem, scope: RozTaskScope, now: number) {
  if (scope === 'all') return true;
  if (scope === 'paused') return taskDisplayStatus(task) === 'paused';
  return taskListGroup(task) === scope || (scope === 'scheduled' && hasUpcomingRozCheck(task, now));
}

/** Shared by the overview and scheduled filter; paused schedules have no upcoming work. */
export function hasUpcomingRozCheck(task: RozTaskListItem, now: number): boolean {
  return Boolean(task.nextCheck && task.nextCheck > now)
    && task.status !== 'stopped' && task.status !== 'completed' && task.status !== 'paused';
}

/** List, detail and overview share one label; older servers only return lifecycle status. */
export function taskDisplayStatus(task: RozTaskListItem): RozTaskDisplayStatus {
  if (task.displayStatus) return task.displayStatus;
  return task.question && (task.status === 'queued' || task.status === 'running') ? 'waiting' : task.status;
}

export type RozTaskEventKind = 'progress' | 'question' | 'delivery' | 'issue';
export type RozMessageRole = 'user' | 'assistant' | 'system' | 'error' | RozTaskEventKind;
export type RozRunState = 'queued' | 'active' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export type RozMessage = { id: number; role: RozMessageRole; body: string; task: string; card: string; reply?: RozMessageReply };
export type RozArtifact = { path?: string; id: string; version: number; title: string; body: string };
export type RozRun = RozExecution & {
  role?: RozSessionRole;
  scheduledFor?: string | null;
  id: string;
  owner: number;
  task: string;
  revision: number;
  state: RozRunState;
  input: string;
  rozSessionId: string;
  session: string;
  submission: string;
  error: string;
};
export type RozOutputFile = { path: string; change: 'created' | 'modified'; unavailable?: 'Worktree 已清理' };
/** Login-only run history. Coverage describes tools, independently of first output and review. */
export type RozRunStats = {
  v: 1;
  ttftMs?: number;
  reviewRound?: number;
} & (
  | { coverage: 'complete'; calls: number; failed: number; top: [string, number][] }
  | { coverage: 'partial'; calls?: number; failed?: never; top?: never }
);

export type RozDetail = {
  /** Same server clock as startedAt, sampled on the existing detail refresh. */
  serverNow?: number;
  /** The next history page starts strictly before this run id. Omitted on the last page. */
  beforeRun?: string;
  /** Includes runs outside the visible history page. */
  runCount?: number;
  hasOpenRun?: boolean;
  schedulingPaused?: boolean;
  /** A draft or review question must not be mistaken for an extension decision. */
  waitDecisionBlocked?: boolean;
  files?: RozOutputFile[];
  triggers?: RozTriggerSummary[];
  sensor?: RozSensorDetail;
  conversationEvent?: number;
  /** A combined timeline question replaces its paired summary only in the activity view. */
  questions?: (RozMessage & { summaryMessageId?: number | null })[];
  task: RozTask;
  messages: RozMessage[];
  artifacts: RozArtifact[];
  runs: (Pick<
    RozRun,
    'id' | 'role' | 'state' | 'model' | 'provider' | 'effort' | 'permissionMode' | 'revision' | 'session' | 'submission' | 'error' | 'scheduledFor'
  > & {
    createdAt?: string;
    startedAt?: string | null;
    finishedAt?: string | null;
    runStats?: RozRunStats;
    endRequested?: boolean;
  })[];
};

/** Owner-scoped navigation and controls for the latest task run in one native session. */
export type RozTaskSessionContext = {
  role?: RozSessionRole;
  otherSessionId?: string | null;
  taskId: string; taskTitle: string; status: RozStatus; displayStatus: RozTaskDisplayStatus;
  revision: number; runId: string; runState: RozRunState; runNumber: number;
  cwd: string; provider: RozExecution['provider']; model: string;
  conversationEvent: number | null; questionEvent: number | null;
};

/** A bounded snapshot of one assistant part. Only archive ids are durable across rotations. */
export type RozMessageReply = {
  session: string; body: string; entryId?: number; nativeId?: string; time?: number;
  /** Resolved by Roz, for when this native session is no longer mounted. */
  archiveId?: number;
};

/** Bound the wire snapshot and re-apply at the server trust boundary. Count Unicode code points. */
export function rozReplyBody(content: string) {
  // Strip only a rendered choice form, before truncation could split its fence.
  const body = parseChatChoices(content)?.body ?? content;
  if (body.length <= 1500) return body;
  const head = Array.from(body.slice(0, 3001));
  if (head.length <= 1500) return body;
  return head.slice(0, 300).join('') + '\n…\n' + Array.from(body.slice(-2400)).slice(-1200).join('');
}

/** Display-only hint for joining provider rows without returning a second copy of the transcript.
 * Never use for authorization or selecting a source to send to a model. */
export function rozTurnKey(body: string) {
  const text = body.replace(/\r/g, '').trim();
  let key = 2166136261;
  for (let i = 0; i < text.length; i++) key = Math.imul(key ^ text.charCodeAt(i), 16777619);
  return text.length + ':' + key;
}

/** Native metadata for the archive bridge. Repeated text needs time as a tie breaker. */
export type RozNativeTurn = {
  id: number; role: 'user' | 'assistant'; key: string; time: number; reply?: RozMessageReply;
};

/** Read-only main-conversation text from an earlier executor generation, never native transcript input. */
export type RozArchivedMainTurn = {
  id: number; role: 'user' | 'assistant'; body: string; time: number; reply?: RozMessageReply;
};

/** Ascending turns; before is the exclusive cursor for the next older page, or null at the beginning. */
export type RozArchivedMainPage = {
  turns: RozArchivedMainTurn[];
  before: number | null;
  native?: RozNativeTurn[];
  /** Latest accepted native turn. A missing suffix means there is no completed question to answer. */
  tail?: { id: number; suffix?: string };
};

/** Match the last part even when a provider rendered preceding prose as separate tool-delimited rows. */
export function rozChoiceSuffix(content: string) {
  const start = content.lastIndexOf('```roz-choices');
  return start < 0 ? undefined : rozTurnKey(content.slice(start));
}

/** Text only. Option IDs never name commands and descriptions are never sent as answers. */
export type RozChoices = {
  mode: 'single' | 'multiple';
  items: { id: string; label: string; description?: string; recommended?: boolean }[];
};

function line(v: unknown, max: number): v is string {
  return typeof v === 'string' && !!v.trim() && Array.from(v.trim()).length <= max &&
    !/[\p{Cc}\p{Cf}\u2028\u2029<>|]/u.test(v) && !/(?:https?:\/\/|javascript:|data:|\]\()/i.test(v);
}

/** Both the card and chat transaction use this exact Markdown anchor, never a model-provided link. */
export function rozDeliveryReplyPrefix(id: number, title: string) {
  const label = title.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/[\\[\]`*_<>~&]/g, '\\$&');
  return `[${label}](/roz#roz-event-${id}) `;
}

/** Delivery reports and timeline readers accept only complete, directly sendable phrases. */
export function parseRozNextSteps(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > 3) return;
  const items: string[] = [];
  for (const value of raw) {
    if (!line(value, 40) || Array.from(value).length > 40 ||
        /[\[\]`\p{Cs}]|:\/\/|www\.|(?:mailto|file|vbscript):/iu.test(value)) return;
    const item = value.trim();
    if (/^[/!$]/.test(item) || items.includes(item)) return;
    items.push(item);
  }
  if (new TextEncoder().encode(JSON.stringify(raw)).length <= 4096) return items;
}

/** Validate both untrusted report data and readable chat fences without silently dropping fields. */
export function parseRozChoices(raw: unknown): RozChoices | undefined {
  const record = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(key => keys.includes(key));

  if (!record(raw, ['mode', 'items']) || (raw.mode !== 'single' && raw.mode !== 'multiple') ||
      !Array.isArray(raw.items) || raw.items.length < 2 || raw.items.length > 6 ||
      new TextEncoder().encode(JSON.stringify(raw)).length > 4096) return;
  const items: RozChoices['items'] = [];
  for (const item of raw.items) {
    if (!record(item, ['id', 'label', 'description', 'recommended']) ||
        typeof item.id !== 'string' || !/^[\w-]{1,32}$/.test(item.id) || !line(item.label, 80) ||
        ('description' in item && !line(item.description, 160)) ||
        ('recommended' in item && typeof item.recommended !== 'boolean')) return;
    const label = item.label.trim();
    if (items.some(other => other.id === item.id || other.label === label || (item.recommended && other.recommended))) return;
    items.push({ id: item.id, label,
      ...(typeof item.description === 'string' && { description: item.description.trim() }),
      ...(typeof item.recommended === 'boolean' && { recommended: item.recommended }),
    });
  }
  return { mode: raw.mode, items };
}

/** Roz's message slot accepts one literal top-level terminal fence, never nested Markdown examples. */
export function parseChatChoices(content: string) {
  if (!content.includes('```roz-choices')) return;
  const raw = content.trimEnd().replace(/\r\n/g, '\n');
  const marker = '\n```roz-choices\n';
  const start = raw.indexOf(marker);
  if (start < 1 || raw.indexOf('```roz-choices') !== start + 1 || raw.lastIndexOf('```roz-choices') !== start + 1 ||
      !raw.endsWith('\n```') || new TextEncoder().encode(raw.slice(start)).length > 4096) return;
  const [version, ...lines] = raw.slice(start + marker.length, -4).split('\n');
  if (version !== 'v1 single' && version !== 'v1 multiple') return;
  // Skip only space separators. Keep controls and untrimmed fields for validation by parseRozChoices.
  const items = lines.filter(line => /[^\p{Zs}]/u.test(line)).map((line, i) => {
    const match = /^- (\[推荐\] )?([^|]+)(?:\|([^|]+))?$/.exec(line);
    if (!match || match[2].trim().startsWith('[')) return;
    return { id: String(i + 1), label: match[2], ...(match[1] && { recommended: true }), ...(match[3] && { description: match[3] }) };
  });
  const choices = parseRozChoices({ mode: version.slice(3), items });
  if (!choices) return;
  let nodes;
  try {
    nodes = fromMarkdown(raw).children;
  } catch {
    return;
  }
  const last = nodes.at(-1);
  if (last?.type !== 'code' || last.lang !== 'roz-choices' || last.position?.start.offset !== start + 1 ||
      last.position.end.offset !== raw.length) return;
  // A question can be a heading or a list, with other blocks between it and the fence.
  const hasPrompt = nodes.slice(0, -1).some(node => {
    if (node.type === 'paragraph' || node.type === 'heading') return node.children.length > 0;
    return node.type === 'list' && node.children.some(item => item.children.some(block =>
      (block.type === 'paragraph' || block.type === 'heading') && block.children.length > 0));
  });
  if (!hasPrompt) return;
  return { body: raw.slice(0, start).trimEnd(), choices };
}

/** Chat and task replies send only selected labels in display order, followed by free text once. */
export function rozChoiceAnswer(choices: RozChoices | undefined, selected: string[], text: string) {
  const labels = choices?.items.filter(item => selected.includes(item.id)).map(item => item.label);
  return [labels?.join('、'), text.trim()].filter(Boolean).join('\n');
}

/** Durable messages from background work shown in the Roz conversation. */
export type RozTaskEvent = {
  waitOutcome?: RozWaitOutcome;
  /** Direct task commands, only for the current pending timeout question. */
  waitTimeoutActions?: { revision: number; timezone: string };
  id: number; task: string; title: string; run: string; kind: RozTaskEventKind | 'system'; body: string; time: number;
  provider?: RozExecution['provider'] | null; model?: string | null;
  sessionId?: string | null;
  deleted?: number;
  /** Delivery diff hint: managed worktree, recorded commit changes, or files in this task's checkout. */
  diffCandidate?: number;
  /** Only present on a still actionable final delivery in a writable thread. */
  nextSteps?: string[];
  /** Original interaction prompt, distinct from the full question card with its draft. */
  question?: string | null;
  /** Only projected for the current, writable version of an executor question. */
  form?: { questionId: string; revision: number; purpose: 'clarify' | 'draft'; choices?: RozChoices };
  /** Original question state, independent of whether a clickable form is available. */
  interaction?: { status: 'pending' | 'answered' | 'approved' | 'rejected' | 'expired' | 'verified' | 'cancelled'; body?: string };
  /** Legacy flag for answers and approvals only. */
  answered?: boolean;
  filesReported?: number;
  files?: RozOutputFile[];
  artifacts: { id: string; title: string; version?: number; path?: string }[];
};
