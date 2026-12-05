import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { acpChatDb } from '@/modules/database/index.js';
import { AcpRuntime } from '@/modules/providers/acp/acp-runtime.js';
import { AcpClient } from '@/modules/providers/acp/acp-client.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { ProviderInvocation, ProviderModelOption, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, probeCliVersion, SIDE_CONVERSATION_BOUNDARY_PROMPT } from '@/shared/utils.js';

import { antigravityTerminalOpen, prepareAntigravityTerminal, recoverAntigravityTerminal } from './antigravity-terminal.provider.js';
import { AntigravitySkillsProvider } from './antigravity-skills.provider.js';
import { AntigravityMcpProvider } from './antigravity-mcp.provider.js';
import { fetchAntigravityPlanUsage } from './antigravity-plan-usage.provider.js';

function findAgy() {
  const filename = process.platform === 'win32' ? 'agy.exe' : 'agy';
  // Relative PATH entries would resolve against a different (user-selected) project at spawn time.
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const executable = path.join(directory, filename);
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch {
      continue;
    }
  }
  return null;
}

function launch() {
  const executable = findAgy();
  if (!executable) throw new Error('Antigravity CLI (agy) was not found on the CloudCLI server PATH.');
  return { executable, args: ['acp'] };
}

const run = promisify(execFile);

/** Git's draft generator supplies the staged diff and needs only the assistant's final text. */
export async function generateAntigravityDraft(model: string, prompt: string, effort?: string | null) {
  const { executable } = launch();
  const cwd = await mkdtemp(path.join(tmpdir(), 'cloudcli-agy-draft-'));
  let client: AcpClient | undefined;
  let draftId: string | undefined;
  let text = '';
  try {
    client = new AcpClient(executable, ['acp', '--sandbox'], cwd, {
      update: ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') text += update.content.text;
      },
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    await client.initialize();
    draftId = await client.open(null);
    await client.configure(draftId, model, 'plan', effort ?? undefined);
    const result = await client.prompt(draftId, [{ type: 'text', text: prompt }], 120_000);
    if (result.stopReason !== 'end_turn') throw new Error(`Antigravity draft stopped: ${result.stopReason}`);
    return text.trim();
  } finally {
    await client?.close();
    try {
      if (draftId) await deleteNativeSession(draftId);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

const defaultModel = { value: 'acp-default', label: 'Antigravity CLI default' };

/** Builds the model picker from agy's installed catalog while keeping concrete IDs valid for saved selections. */
export function parseAntigravityModels(stdout: string): ProviderModelOption[] {
  const options: ProviderModelOption[] = [defaultModel];
  const families = new Map<string, ProviderModelOption>();
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  for (const line of stdout.split(/\r?\n/)) {
    const [value, label] = line.trim().split('\t');
    if (!value || !label) continue;
    const level = value.slice(value.lastIndexOf('-') + 1);
    const suffix = ` (${level})`;
    if (!levels.includes(level) || !label.toLowerCase().endsWith(suffix)) {
      options.push({ value, label });
      continue;
    }
    const familyId = value.slice(0, -(level.length + 1));
    let family = families.get(familyId);
    if (!family) {
      family = { value: familyId, label: label.slice(0, -suffix.length), effort: { values: [] } };
      families.set(familyId, family);
      options.push(family);
    }
    const values = family.effort!.values;
    values.push({ value: level });
    values.sort((a, b) => levels.indexOf(a.value) - levels.indexOf(b.value));
    options.push({ value, label, presetFor: familyId, effort: { default: level, values } });
  }
  return options;
}

async function getSupportedModels() {
  let options: ProviderModelOption[] = [defaultModel];
  const executable = findAgy();
  if (executable) {
    try {
      const lookup = run(executable, ['models'], { timeout: 15_000, windowsHide: true });
      lookup.child.stdin?.end();
      const { stdout } = await lookup;
      options = parseAntigravityModels(stdout);
    } catch {
      // Offline or signed-out installations can still use the native default.
    }
  }
  return { DEFAULT: defaultModel.value, OPTIONS: options };
}

async function deleteNativeSession(id: string): Promise<boolean> {
  // agy clean also accepts filters and can select related conversations.
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError('Expected a complete Antigravity conversation ID.', { statusCode: 400, code: 'INVALID_SESSION_ID' });
  }
  const { executable } = launch();
  try {
    const preview = await run(executable, ['conversations', 'clean', '--dry-run', id], { timeout: 15_000 });
    if (!/^Matched 1 conversation\(s\) to delete /m.test(preview.stdout)
      || !preview.stdout.split('\n').some(line => line.trimStart().split(/\s+/, 1)[0] === id)) {
      throw new AppError('Antigravity could not isolate this conversation for deletion.', { statusCode: 409, code: 'AGY_DELETE_CONFLICT' });
    }
    const result = await run(executable, ['conversations', 'clean', '--yes', id], { timeout: 15_000 });
    if (!/^Deleted 1 conversation\(s\)/m.test(result.stdout)) throw new Error('Antigravity did not confirm deletion.');
    return true;
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code === 1 && failure.stderr?.trim() === `Error: conversation "${id}" not found`) return false;
    throw error;
  }
}

function checkInstalled() {
  const executable = findAgy();
  return executable ? probeCliVersion(executable) : { installed: false, version: null, exitCode: null };
}

async function askSideQuestion(request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId || !request.projectPath) {
    return { status: 'error', error: 'Start the Antigravity conversation before asking a side question.', answer: '' };
  }
  const { executable } = launch();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
  signal.throwIfAborted();
  let branch: string | undefined;
  let answer = '';
  const client = new AcpClient(executable, ['acp', '--sandbox'], request.projectPath, {
    update: ({ sessionId, update }) => {
      if (sessionId !== branch || signal.aborted || update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return;
      answer += update.content.text;
      sink.delta(update.content.text);
    },
    permission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  const stop = () => { void client.close(); };
  try {
    branch = await client.fork(request.providerSessionId);
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    await client.configure(branch, request.model ?? undefined, 'plan');
    const text = SIDE_CONVERSATION_BOUNDARY_PROMPT + '\n\n' + request.question;
    const result = await client.prompt(branch, [{ type: 'text', text }], 300_000);
    if (result.stopReason !== 'end_turn' || !answer.trim()) throw new Error('Antigravity did not finish the side question.');
    return { status: 'done', answer };
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer };
  } finally {
    signal.removeEventListener('abort', stop);
    await client.close();
    // Clean accepts filters and IDs. Pass only the exact UUID returned for this new branch.
    if (branch) await deleteNativeSession(branch);
  }
}

const pendingCatalogs = new Map<string, Promise<ProviderInvocation[]>>();

async function readInvocations(cwd: string): Promise<ProviderInvocation[]> {
  const { executable } = launch();
  let receive!: (commands: ProviderInvocation[]) => void;
  const commands = new Promise<ProviderInvocation[]>(resolve => { receive = resolve; });
  const client = new AcpClient(executable, ['acp', '--sandbox'], cwd, {
    update: ({ update }) => {
      if (update.sessionUpdate === 'available_commands_update') {
        receive(update.availableCommands.map(command => ({
          name: '/' + command.name, description: command.description, kind: 'command',
        })));
      }
    },
    permission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  let probeId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await client.initialize();
    probeId = await client.open(null);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Antigravity command discovery timed out.')), 10_000);
    });
    return await Promise.race([commands, timeout]);
  } finally {
    clearTimeout(timer);
    await client.close();
    if (probeId) await deleteNativeSession(probeId);
  }
}

function listInvocations(options?: { workspacePath?: string }) {
  const cwd = path.resolve(options?.workspacePath ?? process.cwd());
  const existing = pendingCatalogs.get(cwd);
  if (existing) return existing;
  const pending = readInvocations(cwd).finally(() => pendingCatalogs.delete(cwd));
  pendingCatalogs.set(cwd, pending);
  return pending;
}

export const finishAntigravityTerminalHistory = (sessionId: string) => recoverAntigravityTerminal(sessionId, launch);
const runtime = new AcpRuntime('antigravity', launch, acpChatDb.save, acpChatDb.saveUsage, askSideQuestion, finishAntigravityTerminalHistory);

/** The shell gateway supplies authenticated identity and launches only the returned native conversation. */
export async function openAntigravityTerminal(sessionId: string, cwd: string, owner: unknown) {
  if (runtime.isBusy(sessionId)) throw new Error('Wait for the Antigravity chat to finish before opening the terminal.');
  const { executable } = launch();
  const handoff = await prepareAntigravityTerminal(sessionId, cwd, owner, executable);
  return { ...handoff, executable };
}

/** Registered only as an ordinary Chat provider. Cached credentials are used by agy itself. */
export const antigravityProvider: IProvider = {
  id: 'antigravity',
  runtime,
  fork: {
    requiresTranscriptFile: false,
    async forkSession({ sessionId, providerSessionId, projectPath, upToAnchorId }) {
      if (upToAnchorId) throw new AppError('Antigravity supports only whole-session forks.', { statusCode: 409, code: 'FORK_ANCHOR_UNSUPPORTED' });
      return { providerSessionId: await runtime.fork(sessionId, providerSessionId, projectPath), jsonlPath: null };
    },
  },
  auth: {
    checkInstalled,
    async getStatus() {
      const { installed, version } = checkInstalled();
      const base = { provider: 'antigravity' as const, installed, installedVersion: version, email: null, method: null };
      if (!installed) return { ...base, authenticated: false, error: 'agy is not installed.' };
      try {
        const quota = await fetchAntigravityPlanUsage();
        if (quota.status === 'ok') return { ...base, authenticated: true };
      } catch (error) {
        if (error instanceof AppError && error.code === 'AGY_SIGN_IN_REQUIRED') return { ...base, authenticated: false };
        // A failed network lookup does not establish whether the account is signed in.
      }
      return { ...base, authenticated: null, error: 'Could not verify the Antigravity account with agy usage.' };
    },
  },
  models: {
    getSupportedModels,
    getCurrentActiveModel: async () => ({ model: 'acp-default', isFallback: true }),
  },
  sessions: {
    normalizeMessage: () => [],
    async fetchHistory(id, options) {
      if (!antigravityTerminalOpen(id)) {
        try {
          await finishAntigravityTerminalHistory(id);
        } catch (error) {
          // The saved transcript remains readable if agy is offline or cannot replay the checkpoint.
          console.warn('[Antigravity] Terminal history is pending for', id, errorMessage(error));
        }
      }
      return acpChatDb.fetchHistory(id, options);
    },
    deleteSessionData: deleteNativeSession,
  },
  sessionSynchronizer: { synchronize: async () => 0, synchronizeFile: async () => null },
  skills: new AntigravitySkillsProvider(listInvocations),
  mcp: new AntigravityMcpProvider(),
};
