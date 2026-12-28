import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sessionExtensionsDb, sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  normalizeAttachmentDescriptors,
  readBase64ImageAttachments,
} from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, ProviderRuntimeContext } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage, notifyBestEffort } from '@/shared/utils.js';

import { bindPiRozTurn, type PiRozTurnBinding } from './pi-roz.provider.js';
import {
  createPiTurnScratchDir,
  hasPiMcpConfig,
  PI_CHAT_BASE_FLAGS,
  piSessionArgs,
  resolvePiAgentConfig,
  writePiTempFile,
} from './pi-environment.js';
import { askPiSideQuestion } from './pi-fork.provider.js';
import { formatPiEffortArgs, formatPiModelArgs, PI_DEFAULT_MODEL } from './pi-models.provider.js';
import { piApprovalStore } from './pi-permissions.js';
import { PI_TOOL_CHECK_COMMAND, PiRpc } from './pi-rpc.js';
import { PiTurn } from './pi-turn.js';

const PLAN_MODE_SYSTEM_PROMPT = [
  'You are operating in read-only Plan Mode.',
  'Inspect the codebase with read-only tools only (`read`, `grep`, `find`, `ls`).',
  'Do not attempt to run shell commands or modify files until your plan is approved.',
  'When your implementation plan is ready, call the `exit_plan_mode` tool with the complete Markdown plan so the user can approve and switch to execution.',
].join(' ');

const PLAN_MODE_READONLY_SYSTEM_PROMPT = [
  'You are operating in read-only Plan Mode.',
  'Inspect the codebase with read-only tools only (`read`, `grep`, `find`, `ls`).',
  'Do not attempt to run shell commands or modify files.',
  'Present your complete implementation plan directly in your response.',
].join(' ');

const MAX_SESSION_APPROVAL_ENTRIES = 500;
const USER_MCP_TOOLS = [
  'codemode',
  'tool_search',
  'mcp__*',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
] as const;

const active = new Map<string, PiTurn>();
const sessionApprovedRules = new Map<string, Set<string>>();

const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

function recordSessionApprovedRule(sessionId: string, rule: string): void {
  const existing = sessionApprovedRules.get(sessionId);
  if (existing) {
    existing.add(rule);
    sessionApprovedRules.delete(sessionId);
    sessionApprovedRules.set(sessionId, existing);
    return;
  }
  if (sessionApprovedRules.size >= MAX_SESSION_APPROVAL_ENTRIES) {
    const oldestKey = sessionApprovedRules.keys().next().value;
    if (oldestKey !== undefined) sessionApprovedRules.delete(oldestKey);
  }
  sessionApprovedRules.set(sessionId, new Set([rule]));
}

function listSessionApprovedRules(sessionId: string): string[] {
  const existing = sessionApprovedRules.get(sessionId);
  return existing ? Array.from(existing) : [];
}

/** Parses a `/compact [custom instructions]` user command for Pi's native RPC `compact` request. Used by `pi-runtime.ts` and Pi unit tests. */
export function parsePiCompactCommand(text: string): { customInstructions?: string } | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const instructions = match[1]?.trim();
  return instructions ? { customInstructions: instructions } : {};
}

/**
 * Builds the CLI arguments for launching a Pi RPC subprocess. Both ordinary coding chats
 * and Roz turns run against the user's real Pi agent directory with `PI_CHAT_BASE_FLAGS`;
 * user MCP extensions (`builtin:mcp`, `builtin:codemode`, `builtin:tool-search`) and `USER_MCP_TOOLS`
 * are enabled whenever user/workspace MCP config exists, while Roz turns also attach
 * `builtin:mcp` and `bindingTools` for `cloudcli_roz`.
 * Used by `pi-runtime.ts` and Pi unit tests.
 */
export function buildPiRpcArgs(input: {
  agentDir: string;
  sessionArgs: string[];
  sessionName?: string;
  extensionPath: string;
  modelArgs: string[];
  effortArgs: string[];
  systemPromptArgs: string[];
  isRoz: boolean;
  hasRozEndpoint: boolean;
  hasUserMcpConfig: boolean;
  unattended: boolean;
  permissionMode: string | undefined;
  bindingTools: string[];
}): string[] {
  const userMcp = input.hasUserMcpConfig;
  const mcpArgs = userMcp
    ? ['-e', 'builtin:mcp', '-e', 'builtin:codemode', '-e', 'builtin:tool-search']
    : input.hasRozEndpoint
      ? ['-e', 'builtin:mcp']
      : ['--no-mcp'];
  const interactiveTools = input.isRoz || input.unattended
    ? []
    : ['ask_user_question', ...(input.permissionMode === 'plan' ? ['exit_plan_mode'] : [])];
  const userMcpTools = userMcp ? [...USER_MCP_TOOLS] : [];
  const trimmedSessionName = !input.isRoz && typeof input.sessionName === 'string'
    ? input.sessionName.trim()
    : '';
  const sessionNameArgs = trimmedSessionName ? ['--name', trimmedSessionName] : [];
  return [
    ...PI_CHAT_BASE_FLAGS,
    '--agent-dir', input.agentDir,
    ...input.sessionArgs,
    ...sessionNameArgs,
    '-e', input.extensionPath,
    ...input.modelArgs,
    ...input.effortArgs,
    ...input.systemPromptArgs,
    ...mcpArgs,
    '--tools', ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', ...interactiveTools, ...userMcpTools, ...input.bindingTools].join(','),
  ];
}

function resolveExtensionPath(): string {
  const compiled = fileURLToPath(new URL('pi-extension.js', import.meta.url));
  return existsSync(compiled) ? compiled : fileURLToPath(new URL('pi-extension.ts', import.meta.url));
}

function sanitizePiPromptText(text: string, allowSlashCommands: boolean): string {
  const trimmed = text.trimStart();
  // Never allow Pi's interactive `!` shell escape, which bypasses tool permission hooks.
  if (trimmed.startsWith('!')) {
    return `User request:\n${text}`;
  }
  if (!allowSlashCommands && trimmed.startsWith('/')) {
    return `User request:\n${text}`;
  }
  return text;
}

async function preparePiUserInput(
  text: string,
  options: AnyRecord,
  projectPath: string,
  allowSlashCommands: boolean,
) {
  const images = normalizeAttachmentDescriptors(options.images);
  const files = normalizeAttachmentDescriptors(options.files);
  const encoded = await readBase64ImageAttachments(images, projectPath);
  if (encoded.length !== images.length) {
    throw new Error('One or more attached images could not be read.');
  }
  const rpcImages = encoded.map((image) => ({
    type: 'image' as const,
    data: image.data,
    mimeType: image.mediaType,
  }));
  const withFiles = appendFilesInputTag(text, files);
  const message = sanitizePiPromptText(withFiles, allowSlashCommands);
  return { images, files, rpcImages, message };
}

async function publishBestEffortUsage(turn: PiTurn, rpc: PiRpc): Promise<void> {
  if (turn.cancelled.signal.aborted || rpc.signal.aborted) return;
  try {
    const stats = await rpc.request('get_session_stats', {}, 5_000);
    turn.publishUsage(stats, sessionExtensionsDb.saveUsage);
  } catch {
    // Usage reporting is best-effort and must not fail a completed turn or command.
  }
}

async function startRpc(
  turn: PiTurn,
  options: AnyRecord,
  native: string | null,
  storedJsonlPath: string | null | undefined,
  initialSessionName: string | undefined,
  approvedRules: string[],
  agent: Awaited<ReturnType<typeof resolvePiAgentConfig>>,
  scratchDir: string,
  binding: PiRozTurnBinding,
) {
  const isInteractivePlan = !binding.isRoz && options.unattended !== true;
  const scope = {
    ready: turn.ready,
    mode: options.permissionMode,
    isRoz: binding.isRoz,
    unattended: options.unattended === true,
    tools: binding.tools,
    approvedRules,
    endpoint: binding.endpoint,
  };
  const scopeFile = await writePiTempFile(scratchDir, 'turn-scope.json', JSON.stringify(scope));

  const appendedPrompts = [
    binding.systemPrompt,
    options.permissionMode === 'plan'
      ? (isInteractivePlan ? PLAN_MODE_SYSTEM_PROMPT : PLAN_MODE_READONLY_SYSTEM_PROMPT)
      : undefined,
  ].filter((text): text is string => Boolean(text));
  const systemPromptArgs = appendedPrompts.length > 0
    ? ['--append-system-prompt', await writePiTempFile(scratchDir, 'system-prompt.md', appendedPrompts.join('\n\n'))]
    : [];

  const sessionArgs = await piSessionArgs(turn.sessionId, native, {
    storedJsonlPath,
    projectPath: options.projectPath,
    isRoz: binding.isRoz,
  });
  const args = buildPiRpcArgs({
    agentDir: agent.agentDir,
    sessionArgs,
    sessionName: initialSessionName,
    extensionPath: resolveExtensionPath(),
    modelArgs: formatPiModelArgs(options.model, agent.defaultArgs),
    effortArgs: formatPiEffortArgs(options.effort, agent.defaultThinkingLevel, { isResuming: Boolean(native) }),
    systemPromptArgs,
    isRoz: binding.isRoz,
    hasRozEndpoint: Boolean(binding.endpoint),
    hasUserMcpConfig: hasPiMcpConfig(options.projectPath, agent.agentDir),
    unattended: options.unattended === true,
    permissionMode: typeof options.permissionMode === 'string' ? options.permissionMode : undefined,
    bindingTools: binding.tools,
  });
  turn.cancelled.signal.throwIfAborted();
  const rpc = new PiRpc(
    args,
    options.projectPath,
    { ...process.env, CLOUDCLI_PI_TURN_FILE: scopeFile, CLOUDCLI_PI_ROZ_BEARER: binding.token },
    (event) => turn.event(event),
  );
  turn.rpc = rpc;
  return rpc;
}

function syncFlushedPiSessionBinding(sessionId: string, providerSessionId: string, sessionFile: string): void {
  if (!existsSync(sessionFile)) return;
  const row = sessionsDb.getSessionById(sessionId);
  if (row && (row.jsonl_path !== sessionFile || row.provider_session_id !== providerSessionId)) {
    sessionsDb.repointSessionToProviderSession(sessionId, {
      providerSessionId,
      jsonlPath: sessionFile,
    });
  }
}

async function verifyBinding(
  turn: PiTurn,
  rpc: PiRpc,
  native: string | null,
  model: string | undefined,
  requireStrictTools: boolean,
  context: ProviderRuntimeContext,
): Promise<string> {
  const state = await rpc.request('get_state');
  if (!turn.installed || typeof state.sessionId !== 'string' || !state.sessionId || (native && state.sessionId !== native)) {
    throw new Error('Pi session or permission extension did not initialize.');
  }
  if (requireStrictTools) {
    const check = await rpc.request('prompt', { message: PI_TOOL_CHECK_COMMAND });
    if (!turn.toolsReady || check.disposition !== 'handled') {
      throw new Error('Pi did not load the tools for this submission.');
    }
  }
  if (!state.model?.provider || !state.model.id) {
    throw new Error('Pi has no configured model.');
  }
  const selected = `${state.model.provider}/${state.model.id}`;
  if (model && model !== PI_DEFAULT_MODEL && selected !== model) {
    throw new Error('Pi did not load the selected model.');
  }
  turn.writer.setSessionId!(state.sessionId);
  if (context.resolveProviderSessionId(turn.sessionId) !== state.sessionId) {
    throw new Error('Could not bind the native Pi session.');
  }
  turn.transcript.model = selected;
  if (typeof state.sessionFile === 'string' && state.sessionFile) {
    turn.sessionFile = state.sessionFile;
    // Pi creates new JSONL files lazily on first message flush; only persist jsonl_path
    // once the file exists on disk so pre-prompt failures never brick brand-new sessions.
    syncFlushedPiSessionBinding(turn.sessionId, state.sessionId, state.sessionFile);
  }
  if (typeof state.model?.contextWindow === 'number' && state.model.contextWindow > 0) {
    turn.contextWindow = state.model.contextWindow;
  }
  return state.sessionId;
}

async function execute(
  turn: PiTurn,
  command: string,
  options: AnyRecord,
  approvedRules: string[],
  context: ProviderRuntimeContext,
) {
  const binding = await bindPiRozTurn(options.projectPath, turn.sessionId, command);
  turn.isRoz = binding.isRoz;
  const native = context.resolveProviderSessionId(turn.sessionId);
  const hasAttachments = normalizeAttachmentDescriptors(options.images).length > 0
    || normalizeAttachmentDescriptors(options.files).length > 0;
  const compactCommand = !binding.isRoz && !hasAttachments
    ? parsePiCompactCommand(binding.userPrompt)
    : null;
  if (compactCommand && !native) {
    throw new Error('Cannot compact an empty session before the first message.');
  }

  const agent = await resolvePiAgentConfig();
  const scratch = await createPiTurnScratchDir();
  let boundNativeId: string | null = native;
  try {
    const sessionRow = sessionsDb.getSessionById(turn.sessionId);
    const storedJsonlPath = native ? sessionRow?.jsonl_path : null;
    const rawSessionName = sessionRow?.custom_name?.trim()
      || (typeof options.sessionSummary === 'string' ? options.sessionSummary.trim() : '');
    const initialSessionName = !native
      && !binding.isRoz
      && rawSessionName
      && rawSessionName !== 'Untitled Pi Session'
      && rawSessionName !== 'New Session'
      ? rawSessionName
      : undefined;
    const rpc = await startRpc(
      turn,
      options,
      native,
      storedJsonlPath,
      initialSessionName,
      approvedRules,
      agent,
      scratch.directory,
      binding,
    );
    boundNativeId = await verifyBinding(turn, rpc, native, options.model, binding.isRoz, context);
    turn.cancelled.signal.throwIfAborted();

    const prepared = await preparePiUserInput(
      binding.userPrompt,
      options,
      options.projectPath,
      !binding.isRoz,
    );
    turn.cancelled.signal.throwIfAborted();

    if (compactCommand) {
      await rpc.request(
        'compact',
        compactCommand.customInstructions ? { customInstructions: compactCommand.customInstructions } : {},
      );
      await publishBestEffortUsage(turn, rpc);
      return;
    }

    turn.transcript.user(binding.request, prepared.images, prepared.files);

    if (context.promptTiming) turn.beginPrompt(context.promptTiming);
    const accepted = await rpc.request('prompt', {
      message: prepared.message,
      ...(prepared.rpcImages.length > 0 ? { images: prepared.rpcImages } : {}),
    });
    if (accepted.disposition === 'handled') {
      await publishBestEffortUsage(turn, rpc);
      return;
    }
    if (accepted.disposition !== 'started') {
      throw new Error(`Pi did not start this turn (${accepted.disposition}).`);
    }
    await turn.wait(rpc.signal);
    if (turn.sessionFile && boundNativeId) {
      syncFlushedPiSessionBinding(turn.sessionId, boundNativeId, turn.sessionFile);
    }
    await publishBestEffortUsage(turn, rpc);
  } finally {
    await turn.rpc?.close();
    if (!native && turn.sessionFile && boundNativeId) {
      if (existsSync(turn.sessionFile)) {
        syncFlushedPiSessionBinding(turn.sessionId, boundNativeId, turn.sessionFile);
      } else {
        // Pi never flushed a session file to disk (e.g. pre-prompt failure or early abort);
        // detach the phantom binding so the next message starts cleanly.
        sessionsDb.detachProviderSession(turn.sessionId);
      }
    }
    await scratch.cleanup();
  }
}

/** Provider registry runtime: each submission owns a subprocess, permission requests, steering, and an exact native binding. Used by `list/pi/pi.provider.ts`. */
export const piRuntime: IProviderRuntime = {
  permissions: {
    listPending: (session) => active.get(session)?.permissions.list() ?? [],
    resolve: (id, decision) => {
      const sessionId = typeof decision.sessionId === 'string' ? decision.sessionId.trim() : '';
      if (sessionId) {
        active.get(sessionId)?.decide(id, decision);
        return;
      }
      for (const turn of active.values()) {
        if (turn.decide(id, decision)) return;
      }
    },
  },
  askSideQuestion: askPiSideQuestion,
  async steer(sessionId, command, options) {
    const turn = active.get(sessionId);
    const rozReply = options.rozReply === true;
    if (!turn || !turn.canSteer(rozReply) || !turn.rpc) return false;
    const messageId = typeof options.messageId === 'string' && options.messageId.length > 0
      ? options.messageId
      : undefined;
    return turn.dedupeSteer(messageId, async () => {
      const prepared = await preparePiUserInput(command, options, turn.projectPath, !turn.isRoz);
      if (!turn.canSteer(rozReply) || !turn.rpc) return false;
      const entry = {
        messageId,
        content: command,
        images: prepared.images,
        files: prepared.files,
      };
      turn.queueSteer(entry);
      try {
        const response = await turn.rpc.request('steer', {
          message: prepared.message,
          ...(prepared.rpcImages.length > 0 ? { images: prepared.rpcImages } : {}),
        });
        // Pi can send agent_settled in the ACK batch, before the usage lookup
        // and submission terminal. Keep Roz's fallback in that case.
        if (rozReply && !turn.canSteer(rozReply)) return false;
        if (response.disposition === 'handled') {
          turn.dropSteer(entry);
          const persisted = turn.transcript.user(
            entry.content,
            entry.images,
            entry.files,
            entry.messageId ? { id: entry.messageId, steerMessageId: entry.messageId } : {},
          );
          turn.writer.send(persisted);
        }
        return true;
      } catch (error) {
        turn.dropSteer(entry);
        throw error;
      }
    });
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
    if (!session || !writer.setSessionId || !options.projectPath) {
      throw new Error('Pi requires a bound Chat session.');
    }
    if (!command.trim() && !options.images?.length && !options.files?.length) {
      throw new Error('Pi requires text or an attachment.');
    }
    if (active.has(session)) {
      throw new Error('This Pi session is already running.');
    }
    const persistedRules = await piApprovalStore.listRules(writer.userId);
    const mergedApprovedRules = Array.from(new Set([...persistedRules, ...listSessionApprovedRules(session)]));
    const turnRules = new Set(mergedApprovedRules);
    const turn = new PiTurn(session, writer, {
      approvedRules: turnRules,
      unattended: options.unattended === true,
      onRememberRule: async (rule) => {
        await piApprovalStore.addRule(writer.userId, rule);
      },
      onRememberSessionRule: (rule) => {
        recordSessionApprovedRule(session, rule);
      },
      onLiveUsage: sessionExtensionsDb.saveUsage,
      onPlanApproved: () => sessionsDb.setSessionPermissionMode(session, 'acceptEdits'),
    });
    turn.projectPath = options.projectPath;
    active.set(session, turn);
    let exitCode = 1;
    let reportedStop = false;
    try {
      const sessionRow = sessionsDb.getSessionById(session);
      const model = options.model || await context.resolveResumeModel(session);
      const permissionMode = options.permissionMode ?? sessionRow?.permission_mode ?? 'default';
      const effort = options.effort ?? sessionRow?.effort ?? undefined;
      await execute(turn, command, { ...options, model, permissionMode, effort }, mergedApprovedRules, context);
      // This completes the submission; only the Roz reporting tools change the task outcome.
      exitCode = 0;
      if (!turn.cancelled.signal.aborted) {
        reportedStop = true;
        notifyBestEffort(() => {
          reportRunStopped({
            userId: writer.userId ?? null,
            provider: 'pi',
            sessionId: session,
            sessionName: options.sessionSummary,
            stopReason: 'completed',
          });
        });
      }
    } catch (error) {
      if (!turn.cancelled.signal.aborted) {
        const failure = errorMessage(error);
        writer.send(createNormalizedMessage({ provider: 'pi', sessionId: session, kind: 'error', content: failure }));
        notifyBestEffort(() => {
          reportRunFailed({
            userId: writer.userId ?? null,
            provider: 'pi',
            sessionId: session,
            sessionName: options.sessionSummary,
            error: failure,
          });
        });
        throw error;
      }
    } finally {
      active.delete(session);
      turn.finish();
      if (turn.cancelled.signal.aborted) {
        if (!reportedStop) {
          notifyBestEffort(() => {
            reportRunStopped({
              userId: writer.userId ?? null,
              provider: 'pi',
              sessionId: session,
              sessionName: options.sessionSummary,
              stopReason: 'aborted',
            });
          });
        }
      } else {
        writer.send(createCompleteMessage({ provider: 'pi', sessionId: session, exitCode }));
      }
    }
  },
};
