/** Executors with native support for assistant sessions and scoped task tools. */
export const assistantProviders = { opencode: 'OpenCode', codex: 'Codex' } as const;
export type AgentExecution = { provider: keyof typeof assistantProviders; model: string; effort: string; permissionMode: string };

/** Local assistant state returned to the authenticated workspace. */
export type AgentSettings = AgentExecution & { instructions: string; profile: string; memory: string };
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
export type AgentTask = AgentExecution & {
  trackingCron?: string;
  trackingZone?: string;
  nextCheck?: number;
  questionEvent?: number | null;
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
export type AgentMessage = { id: number; role: string; body: string; task: string; card: string };
export type AgentArtifact = { path?: string; id: string; version: number; title: string; body: string };
export type AgentRun = AgentExecution & {
  scheduledFor?: string | null;
  id: string;
  owner: number;
  task: string;
  revision: number;
  state: string;
  input: string;
  binding: string;
  session: string;
  submission: string;
  error: string;
};
export type AgentOutputFile = { path: string; change: 'created' | 'modified' };
export type AgentDetail = {
  files?: AgentOutputFile[];
  conversationEvent?: number;
  questions?: AgentMessage[];
  task: AgentTask;
  messages: AgentMessage[];
  artifacts: AgentArtifact[];
  runs: Pick<
    AgentRun,
    'id' | 'state' | 'model' | 'provider' | 'effort' | 'permissionMode' | 'revision' | 'session' | 'submission' | 'error' | 'scheduledFor'
  >[];
};

/** Durable messages from background work shown in the assistant conversation. */
export type AgentTaskEvent = {
  id: number; task: string; title: string; run: string; kind: string; body: string; time: number;
  provider?: AgentExecution['provider'] | null; model?: string | null;
  deleted?: number;
  filesReported?: number;
  files?: AgentOutputFile[];
  artifacts: { id: string; title: string; path?: string }[];
};
