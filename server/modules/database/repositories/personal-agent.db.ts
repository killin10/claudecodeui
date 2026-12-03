/** Initialized additively on both fresh installs and upgrades. Binding paths are stable across restarts. */
export const PERSONAL_AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_settings (
 owner INTEGER PRIMARY KEY REFERENCES users(id), settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_tasks (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 requirement TEXT NOT NULL, criteria TEXT NOT NULL, approval INTEGER NOT NULL,
 model TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued',
 summary TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_task_list ON agent_tasks(owner,updated DESC);
CREATE TABLE IF NOT EXISTS agent_resources (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_task_resources (
 task TEXT NOT NULL REFERENCES agent_tasks(id), resource TEXT NOT NULL REFERENCES agent_resources(id),
 PRIMARY KEY(task,resource)
);
CREATE TABLE IF NOT EXISTS agent_messages (
 id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), task TEXT NOT NULL,
 role TEXT NOT NULL, body TEXT NOT NULL, card TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_conversation ON agent_messages(owner,task,id);
CREATE TABLE IF NOT EXISTS agent_bindings (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, model TEXT NOT NULL,
 directory TEXT NOT NULL UNIQUE, session TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS agent_runs (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
 model TEXT NOT NULL, input TEXT NOT NULL, binding TEXT NOT NULL REFERENCES agent_bindings(id),
 state TEXT NOT NULL DEFAULT 'queued', session TEXT NOT NULL DEFAULT '', submission TEXT NOT NULL DEFAULT '',
 error TEXT NOT NULL DEFAULT '', capability TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_work ON agent_runs(state);
CREATE TABLE IF NOT EXISTS agent_artifacts (
 id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL,
 version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(task,version)
);
CREATE TABLE IF NOT EXISTS agent_commands (
 owner INTEGER NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL,
 PRIMARY KEY(owner,id)
);
`;
