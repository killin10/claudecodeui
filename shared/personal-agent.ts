/** Executors with native support for assistant sessions and scoped task tools. */
export const assistantProviders = { opencode: 'OpenCode', codex: 'Codex', antigravity: 'Antigravity', pi: 'Pi' } as const;
export type AgentExecution = { provider: keyof typeof assistantProviders; model: string; effort: string; permissionMode: string };

export type AgentTriggerKind = 'cron' | 'once' | 'deadline' | 'file_watch' | 'heartbeat';

export type AgentTriggerSummary = {
  id: string;
  kind: AgentTriggerKind;
  cron: string | null;
  timezone: string;
  enabled: boolean;
  nextFireAt: number;
  lastFiredAt: number | null;
  lastSucceededAt: number | null;
  lastError: string | null;
};

/** Per-owner opt-in configuration for background, tool-free session summaries. */
export type AgentDigestSettings = Pick<AgentExecution, 'provider'|'model'|'effort'> & {
  enabled: boolean; idleMinutes: number; backfillDays: number; maxPerHour: number; includeTaskSessions: boolean;
};
export const DEFAULT_AGENT_DIGEST: AgentDigestSettings = {
  enabled: false, provider: 'pi', model: '', effort: 'low', idleMinutes: 30, backfillDays: 7,
  maxPerHour: 20, includeTaskSessions: true,
};
/** Only Pi currently guarantees no native session, no MCP and no tools on its draft path. */
export const DIGEST_PROVIDERS: readonly AgentExecution['provider'][] = ['pi'];

/** Maximum number of Unicode code points in a trimmed assistant name. */
export const ASSISTANT_NAME_LIMIT = 40;

/** Local assistant state returned to the authenticated workspace. */
export type AgentSettings = AgentExecution & {
  /** Empty or absent uses the localized assistant title. */
  name?: string;
  digest?: AgentDigestSettings;
  /** Optional dedicated execution defaults for newly created tasks. `null` inherits the main conversation executor. */
  taskExecution?: AgentExecution | null;
  instructions: string;
  profile: string;
  memory: string;
  paused?: boolean;
  dailyRunLimit?: number;
  /** Owner's optional simultaneous background task limit. Zero disables it; omitted on write preserves the setting. */
  maxConcurrentRuns?: number;
};
export type AgentStatus =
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
export type AgentTaskDisplayStatus = AgentStatus | 'scheduled' | 'awaitingResult';
export type AgentTask = AgentExecution & {
  displayStatus?: AgentTaskDisplayStatus;
  trackingCron?: string;
  trackingZone?: string;
  nextCheck?: number;
  deadline?: number;
  questionEvent?: number | null;
  latestSessionId?: string | null;
  latestSessionRunState?: AgentRunState | null;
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
  status: AgentStatus;
  summary: string;
  question: string;
  questionId: string;
  updated: number;
};
/** List, detail and overview share one label; older servers only return lifecycle status. */
export function taskDisplayStatus(task: AgentTask): AgentTaskDisplayStatus {
  if (task.displayStatus) return task.displayStatus;
  return task.question && (task.status === 'queued' || task.status === 'running') ? 'waiting' : task.status;
}

export type AgentTaskEventKind = 'progress' | 'question' | 'delivery' | 'issue';
export type AgentMessageRole = 'user' | 'assistant' | 'system' | 'error' | AgentTaskEventKind;
export type AgentRunState = 'queued' | 'active' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export type AgentMessage = { id: number; role: AgentMessageRole; body: string; task: string; card: string };
export type AgentArtifact = { path?: string; id: string; version: number; title: string; body: string };
export type AgentRun = AgentExecution & {
  scheduledFor?: string | null;
  id: string;
  owner: number;
  task: string;
  revision: number;
  state: AgentRunState;
  input: string;
  agentSessionId: string;
  session: string;
  submission: string;
  error: string;
};
export type AgentOutputFile = { path: string; change: 'created' | 'modified' };
export type AgentDetail = {
  files?: AgentOutputFile[];
  triggers?: AgentTriggerSummary[];
  conversationEvent?: number;
  questions?: AgentMessage[];
  task: AgentTask;
  messages: AgentMessage[];
  artifacts: AgentArtifact[];
  runs: (Pick<
    AgentRun,
    'id' | 'state' | 'model' | 'provider' | 'effort' | 'permissionMode' | 'revision' | 'session' | 'submission' | 'error' | 'scheduledFor'
  > & {
    createdAt?: string;
    endRequested?: boolean;
  })[];
};

/** Owner-scoped navigation and controls for the latest task run in one native session. */
export type AgentTaskSessionContext = {
  taskId: string; taskTitle: string; status: AgentStatus; displayStatus: AgentTaskDisplayStatus;
  revision: number; runId: string; runState: AgentRunState; runNumber: number;
  cwd: string; provider: AgentExecution['provider']; model: string;
  conversationEvent: number | null; questionEvent: number | null;
};

/** Read-only main-conversation text from an earlier executor generation, never native transcript input. */
export type ArchivedMainTurn = {
  id: number; role: 'user' | 'assistant'; body: string; time: number;
};

/** Ascending turns; before is the exclusive cursor for the next older page, or null at the beginning. */
export type ArchivedMainPage = { turns: ArchivedMainTurn[]; before: number | null };

/** Durable messages from background work shown in the assistant conversation. */
export type AgentTaskEvent = {
  id: number; task: string; title: string; run: string; kind: AgentTaskEventKind; body: string; time: number;
  provider?: AgentExecution['provider'] | null; model?: string | null;
  sessionId?: string | null;
  deleted?: number;
  filesReported?: number;
  files?: AgentOutputFile[];
  artifacts: { id: string; title: string; path?: string }[];
};
