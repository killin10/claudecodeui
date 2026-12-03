/** Local assistant state returned to the authenticated workspace. */
export type AgentSettings = { model: string; instructions: string; profile: string; memory: string };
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
export type AgentTask = {
  id: string;
  title: string;
  requirement: string;
  criteria: string;
  approval: number;
  model: string;
  revision: number;
  status: AgentStatus;
  summary: string;
  question: string;
};
export type AgentMessage = { id: number; role: string; body: string; task: string; card: string };
export type AgentArtifact = { id: string; version: number; title: string; body: string };
export type AgentRun = {
  id: string;
  owner: number;
  task: string;
  revision: number;
  model: string;
  state: string;
  input: string;
  binding: string;
  session: string;
  submission: string;
  error: string;
};
export type AgentDetail = {
  task: AgentTask;
  messages: AgentMessage[];
  artifacts: AgentArtifact[];
  runs: Pick<AgentRun, 'id' | 'state' | 'model' | 'revision' | 'session' | 'submission' | 'error'>[];
};
