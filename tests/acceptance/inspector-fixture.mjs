import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const { HOME, DATABASE_PATH } = process.env;
// Never initialize the database or auth module against a normal user profile.
assert.ok(
  process.send &&
    HOME === os.tmpdir() &&
    path.basename(HOME).startsWith('cloudcli-inspector-') &&
    DATABASE_PATH === path.join(HOME, 'db.sqlite'),
);
const base = pathToFileURL(path.resolve('dist-server/server')).href + '/';
const {
  initializeDatabase,
  getConnection,
  personalAgentDb,
  sessionControlDb,
  sessionsDb,
  userPreferencesDb,
} = await import(base + 'modules/database/index.js');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, DATABASE_PATH);
const user = { id: 1, username: 'inspector-fixture' };
db.prepare("INSERT INTO users(username,password_hash,has_completed_onboarding) VALUES (?,'unused',1)").run(
  user.username,
);
userPreferencesDb.savePreferences(1, { userLanguage: 'zh-CN' });
const { generateToken } = await import(base + 'modules/auth/auth.middleware.js');
const { providerRuntimeService, providerModelsService, sessionsService } = await import(
  base + 'modules/providers/index.js'
);
// Use real worker, dispatcher, run ownership, cancellation, history and socket transport.
// Only the external model process is synthetic; never inspect user-owned CLI processes.
const running = new Map();
providerModelsService.getProviderModels = async () => ({
  DEFAULT: 'fixture/dev',
  OPTIONS: [{ value: 'fixture/dev', label: 'fixture/dev' }],
});
sessionsService.listRunningSessions = async () => Array.from(running.keys(), (sessionId) => ({ sessionId }));
providerRuntimeService.run = async (_provider, _content, { sessionId }, writer) =>
  new Promise((resolve) => {
    running.set(sessionId, { writer, resolve });
  });
providerRuntimeService.abort = async (_provider, sessionId) => {
  const job = running.get(sessionId);
  if (!job) return Object.values(meta).some((entry) => entry.sid === sessionId);
  running.delete(sessionId);
  job.resolve();
  return true;
};
const { agentService } = await import(base + 'modules/personal-agent/agent.service.js');
const { chatRunRegistry } = await import(base + 'modules/websocket/index.js');
const { getPiNativeSessionDir } = await import(base + 'modules/providers/list/pi/pi-environment.js');
const execution = { provider: 'pi', model: 'fixture/dev', effort: '', permissionMode: 'default' };
agentService.saveSettings(1, execution, execution);
const cwd = HOME + '/sandbox';
await mkdir(cwd, { recursive: true });
await writeFile(cwd + '/sample.ts', 'export const version = 2;\n');
const meta = {};
const titles = { main: '我的助理', alpha: '重构调度队列', beta: '核对发布清单', ordinary: '普通项目对话' };
for (const name of Object.keys(titles)) {
  const sid = randomUUID(),
    native = randomUUID(),
    title = titles[name],
    time = Date.now() - 180000;
  let task, binding;
  if (name === 'main') binding = agentService.ensureAgentSession(1, '', execution);
  else if (name !== 'ordinary') {
    task = agentService.create(1, execution, {
      title,
      cwd,
      requirement: '检查任务进度',
      criteria: '输出报告',
      requiresApproval: false,
    });
    binding = personalAgentDb.findLatestAgentSession(1, task.id).id;
  }
  const project = binding ? personalAgentDb.getAgentSessionForEnsure(1, binding).directory : cwd;
  await mkdir(project, { recursive: true });
  await writeFile(project + '/sample.ts', 'export const version = 2;\n');
  const dir = getPiNativeSessionDir(project);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, time + '_' + native + '.jsonl');
  const blocks = [
    { type: 'session', version: 3, id: native, timestamp: new Date(time).toISOString(), cwd: project },
    {
      type: 'message',
      id: 'aaa111',
      parentId: null,
      timestamp: new Date(time + 100).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: '历史输入 ' + name }], timestamp: time + 100 },
    },
    {
      type: 'message',
      id: 'aaa222',
      parentId: 'aaa111',
      timestamp: new Date(time + 200).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '历史输出 ' + name }],
        model: 'fixture/dev',
        provider: 'fixture',
        timestamp: time + 200,
      },
    },
  ];
  if (name === 'alpha') {
    // Keep the recognizable latest turn at the tail, with several real Pi history pages before it.
    const tail = blocks.pop();
    for (let i = 0; i < 62; i++) {
      const timestamp = time + 101 + i;
      const content = i >= 59
        ? [{ type: 'toolCall', id: 'read-' + i, name: 'read', arguments: { path: 'sample.ts' } }]
        : [{ type: 'text', text: '历史记录 ' + i + '\n\n' + (i === 58 ? '[sample.ts](sample.ts)' : '核对合成任务的分页位置。') }];
      blocks.push({
        type: 'message', id: 'history-' + i, parentId: blocks.at(-1).id,
        timestamp: new Date(timestamp).toISOString(),
        message: { role: 'assistant', content, model: 'fixture/dev', timestamp },
      });
    }
    tail.parentId = blocks.at(-1).id;
    blocks.push(tail);
  }
  await writeFile(file, blocks.map((x) => JSON.stringify(x)).join('\n') + '\n');
  sessionsDb.createAppSession(sid, 'pi', project, title);
  db.prepare(
    'UPDATE sessions SET user_id=1,provider_session_id=?,jsonl_path=?,model=? WHERE session_id=?',
  ).run(native, file, execution.model, sid);
  if (binding) personalAgentDb.attachRuntimeSession(binding, sid);
  if (name === 'main') sessionControlDb.saveReceipt(1, 'create', 'assistant.' + binding, 'fixture', { sessionId: sid, title }, sid);
  if (task) {
    const run = agentService.detail(1, task.id).runs[0];
    personalAgentDb.setRunSession(run.id, sid);
    const submissionId = randomUUID(),
      now = new Date().toISOString();
    sessionControlDb.insert({
      submissionId,
      sessionId: sid,
      userId: 1,
      content: 'test fixture',
      options: { unattended: true },
      state: 'queued',
      result: [],
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    db.prepare("UPDATE agent_runs SET state='active',started_at=?,submission_id=? WHERE id=?").run(
      now,
      submissionId,
      run.id,
    );
    db.prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(task.id);
    personalAgentDb.insertTaskEventMessage(
      { ...run, owner: 1, task: task.id },
      'progress',
      name === 'alpha' ? '已找到调度入口，正在检查变更。' : '正在核对版本与发布记录。',
      time + 300,
    );
  }
  meta[name] = { sid, native, task: task?.id };
}
// Additional task groups don't start any external process or compete with the seeded runs.
for (const [key, title] of Object.entries({ scheduled: '检查明日计划', waiting: '确认工作范围' })) {
  const task = agentService.create(1, execution, {
    title, cwd, requirement: title, criteria: 'fixture', requiresApproval: true,
    runAt: new Date(Date.now() + 86400000).toISOString(),
  });
  if (key === 'waiting') {
    db.prepare("UPDATE agent_triggers SET enabled=0 WHERE task_id=?").run(task.id);
    db.prepare("UPDATE agent_tasks SET status='waiting' WHERE id=?").run(task.id);
  }
  meta[key] = { task: task.id };
}
await import(base + 'index.js');
while (!chatRunRegistry.isAcceptingRuns()) await new Promise((r) => setTimeout(r, 50));
for (let i = 0; running.size < 2 && i < 120; i++) await new Promise((r) => setTimeout(r, 100));
assert.equal(running.size, 2, 'both seeded submissions should have reached their synthetic providers');
for (const name of ['main']) {
  const { sid, native } = meta[name];
  chatRunRegistry.startRun({
    appSessionId: sid,
    provider: 'pi',
    providerSessionId: native,
    connection: null,
    userId: 1,
  });
}
process.on('message', ({ name, frames }) => {
  const writer = running.get(meta[name].sid)?.writer ?? chatRunRegistry.getRun(meta[name].sid).writer;
  for (const frame of frames)
    writer.send({
      id: randomUUID(),
      sessionId: meta[name].native,
      provider: 'pi',
      timestamp: new Date().toISOString(),
      ...frame,
    });
});
process.send({ meta, token: generateToken(user) });
