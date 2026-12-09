import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sessionsDb } from '@/modules/database/index.js';
import { callAssistantMcp, getAssistantMcpEndpointUrl, getAssistantProviderHooks, resolveActiveAssistantContext } from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, ProviderRuntimeContext } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage } from '@/shared/utils.js';

import { piSessionArgs, preparePiAgent } from './pi-environment.js';
import { PiRpc } from './pi-rpc.js';
import { PiTurn } from './pi-turn.js';

async function bind(cwd: string, session: string, command: string) {
  const run = resolveActiveAssistantContext(cwd, session, true);
  if (!run) return { request: command, prompt: command, tools: [] as string[] };
  const hooks = getAssistantProviderHooks();
  if (!run.capability || !run.context) throw new Error(hooks.strings(run.owner).taskToolsDenied);
  const listed = await callAssistantMcp(run.capability, 'tools/list', {}, { owner: run.owner });
  const names: string[] = listed.tools.map((tool: { name: string }) => tool.name);
  if (!hooks.requiredTools(run.task).every(name => names.includes(name))) throw new Error(hooks.strings(run.owner).toolsOffline);
  const data = JSON.parse(run.context);
  const request = data.restartInstruction || data.request;
  if (typeof request !== 'string') throw new Error('Missing assistant request.');
  return {
    request, prompt: [hooks.instructions(run.task), JSON.stringify(data), request].join('\n\n'),
    tools: names.map(name => 'mcp__cloudcli_assistant__' + name),
    endpoint: getAssistantMcpEndpointUrl(), token: run.capability,
  };
}

function modelArgs(model: string | undefined, defaults: string[]) {
  if (!model || model === 'pi-default') return defaults;
  const slash = model.indexOf('/');
  if (slash < 1 || slash === model.length - 1) throw new Error('Select a Pi model as provider/model.');
  return ['--provider', model.slice(0, slash), '--model', model.slice(slash + 1)];
}

const active = new Map<string, PiTurn>();

async function startRpc(turn: PiTurn, options: AnyRecord, native: string | null,
  agent: Awaited<ReturnType<typeof preparePiAgent>>, binding: Awaited<ReturnType<typeof bind>>) {
  const compiled = fileURLToPath(new URL('pi-extension.js', import.meta.url));
  const extension = existsSync(compiled) ? compiled : fileURLToPath(new URL('pi-extension.ts', import.meta.url));
  const args = [
    '--agent-dir', agent.directory,
    ...await piSessionArgs(turn.sessionId, native),
    '-e', extension,
    ...modelArgs(options.model, agent.defaultArgs),
    ...(binding.endpoint ? ['-e', 'builtin:mcp'] : ['--no-mcp']),
    '--tools', ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', ...binding.tools].join(','),
  ];
  const scope = { ready: turn.ready, mode: options.permissionMode,
    tools: binding.tools, endpoint: binding.endpoint, token: binding.token };
  turn.cancelled.signal.throwIfAborted();
  const rpc = new PiRpc(args, options.projectPath, { ...process.env, CLOUDCLI_PI_TURN: JSON.stringify(scope) },
    event => turn.event(event));
  turn.rpc = rpc;
  return rpc;
}

async function verifyBinding(turn: PiTurn, rpc: PiRpc, native: string | null, model: string | undefined, context: ProviderRuntimeContext) {
  const state = await rpc.request('get_state');
  if (!turn.installed || typeof state.sessionId !== 'string' || !state.sessionId || (native && state.sessionId !== native)) {
    throw new Error('Pi session or permission extension did not initialize.');
  }
  const check = await rpc.request('prompt', { message: '/cloudcli-check-tools' });
  if (!turn.toolsReady || check.disposition !== 'handled') throw new Error('Pi did not load the tools for this submission.');
  if (!state.model?.provider || !state.model.id) throw new Error('Pi has no configured model.');
  const selected = `${state.model.provider}/${state.model.id}`;
  if (model && model !== 'pi-default' && selected !== model) throw new Error('Pi did not load the selected model.');
  turn.writer.setSessionId!(state.sessionId);
  if (context.resolveProviderSessionId(turn.sessionId) !== state.sessionId) throw new Error('Could not bind the native Pi session.');
  turn.transcript.model = selected;
}

async function execute(turn: PiTurn, command: string, options: AnyRecord, context: ProviderRuntimeContext) {
  const binding = await bind(options.projectPath, turn.sessionId, command);
  const agent = await preparePiAgent();
  try {
    const native = context.resolveProviderSessionId(turn.sessionId);
    const rpc = await startRpc(turn, options, native, agent, binding);
    await verifyBinding(turn, rpc, native, options.model, context);
    turn.cancelled.signal.throwIfAborted();
    turn.transcript.user(binding.request, [], []);
    // Chat messages must not dispatch Pi slash commands or shell shortcuts.
    const message = /^[!/]/.test(binding.prompt.trimStart()) ? `User request:\n${binding.prompt}` : binding.prompt;
    const accepted = await rpc.request('prompt', { message });
    if (accepted.disposition !== 'started') throw new Error(`Pi did not start this turn (${accepted.disposition}).`);
    await turn.wait(rpc.signal);
  } finally {
    await turn.rpc?.close();
    await agent.cleanup();
  }
}

/** Provider registry runtime: each submission owns a subprocess, permission requests and an exact native binding. */
export const piRuntime: IProviderRuntime = {
  permissions: {
    listPending: session => Array.from(active.get(session)?.permissions.values() ?? [], entry => entry.message),
    resolve: (id, decision) => active.get(decision.sessionId ?? '')?.decide(id, decision),
  },
  async abort(session) {
    const turn = active.get(session);
    if (!turn) return false;
    turn.cancelled.abort();
    if (turn.rpc) {
      if (!turn.rpc.signal.aborted) turn.rpc.send({ type: 'abort' });
      await turn.rpc.close();
    }
    await turn.waitForClose();
    return true;
  },
  async run(command, options, writer, context) {
    const session = options.sessionId;
    if (!session || !writer.setSessionId || !options.projectPath) throw new Error('Pi requires a bound Chat session.');
    if (active.has(session)) throw new Error('This Pi session is already running.');
    if (options.images?.length || options.files?.length) throw new Error('Pi attachments are not supported.');
    const turn = new PiTurn(session, writer);
    active.set(session, turn);
    let exitCode = 1;
    try {
      const model = options.model || await context.resolveResumeModel(session);
      const permissionMode = options.permissionMode ?? sessionsDb.getPermissionMode(session) ?? 'default';
      await execute(turn, command, { ...options, model, permissionMode }, context);
      // This completes the submission; only the Personal Agent reporting tools change the task outcome.
      exitCode = 0;
    } catch (error) {
      if (!turn.cancelled.signal.aborted) {
        writer.send(createNormalizedMessage({ provider: 'pi', sessionId: session, kind: 'error', content: errorMessage(error) }));
        throw error;
      }
    } finally {
      active.delete(session);
      turn.finish();
      if (!turn.cancelled.signal.aborted) writer.send(createCompleteMessage({ provider: 'pi', sessionId: session, exitCode }));
    }
  },
};
