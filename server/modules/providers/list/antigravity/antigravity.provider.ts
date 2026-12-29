import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { rozDb, sessionExtensionsDb, sessionMessagesDb } from '@/modules/database/index.js';
import { AcpRuntime, clearAcpSessionCostUsd, getAcpSessionCostUsd } from '@/modules/providers/acp/acp-runtime.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { ProviderAuthStatus, ProviderInvocation, ProviderModelOption, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, probeCliVersion, SIDE_CONVERSATION_BOUNDARY_PROMPT } from '@/shared/utils.js';

import {
  ANTIGRAVITY_DEFAULT_MODEL_ID,
  ANTIGRAVITY_EFFORT_CONFIG_ID,
  ANTIGRAVITY_MODEL_CATALOG_POLICY,
  deleteNativeSession,
  findAgy,
  launch,
  mapAntigravityPermissionMode,
  withSandboxedAcpClient,
} from './antigravity-cli.js';
import { antigravityTerminalOpen, prepareAntigravityTerminal, recoverAntigravityTerminal } from './antigravity-terminal.provider.js';
import { AntigravitySkillsProvider } from './antigravity-skills.provider.js';
import { AntigravityMcpProvider, getAntigravityMcpFingerprint } from './antigravity-mcp.provider.js';
import { fetchAntigravityPlanUsage } from './antigravity-plan-usage.provider.js';
import { bindAntigravityRozTurn } from './antigravity-roz.provider.js';

const run = promisify(execFile);

/** Git's draft generator supplies the staged diff and needs only the assistant's final text. */
async function generateAntigravityDraft(model: string, prompt: string, effort?: string | null) {
  let text = '';
  return withSandboxedAcpClient(
    {
      tempDirPrefix: 'cloudcli-agy-draft-',
      onUpdate: ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') text += update.content.text;
      },
      onCleanupError: (kind, cleanupError) => {
        console.warn(`[Antigravity] Could not remove ephemeral draft ${kind}:`, cleanupError);
      },
    },
    async ({ client, trackEphemeralSession }) => {
      await client.initialize();
      const draftId = await client.open(null);
      trackEphemeralSession(draftId);
      await client.configure(draftId, {
        model,
        defaultModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
        mode: 'plan',
        mapMode: mapAntigravityPermissionMode,
        effort: effort ?? undefined,
        effortConfigId: ANTIGRAVITY_EFFORT_CONFIG_ID,
      });
      const result = await client.prompt(draftId, [{ type: 'text', text: prompt }], 120_000);
      if (result.stopReason !== 'end_turn') throw new Error(`Antigravity draft stopped: ${result.stopReason}`);
      return text.trim();
    },
  );
}

const defaultModel: ProviderModelOption = {
  value: ANTIGRAVITY_DEFAULT_MODEL_ID,
  label: 'Antigravity CLI default',
  isCliDefault: true,
};

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

// A suffix alone is not a preset: e.g. a model named "Low Latency" can end in -low.
function presetLevel(model?: string, label?: string) {
  if (!model || !label) return undefined;
  const level = model.slice(model.lastIndexOf('-') + 1);
  return EFFORT_LEVELS.includes(level) && label.toLowerCase().endsWith(` (${level})`) ? level : undefined;
}

/** Builds the model picker from agy's installed catalog while keeping concrete IDs valid for saved selections. */
export function parseAntigravityModels(stdout: string): ProviderModelOption[] {
  const options: ProviderModelOption[] = [defaultModel];
  const families = new Map<string, ProviderModelOption>();
  for (const line of stdout.split(/\r?\n/)) {
    const [value, label] = line.trim().split('\t');
    if (!value || !label) continue;
    const level = presetLevel(value, label);
    if (!level) {
      options.push({ value, label });
      continue;
    }
    const familyId = value.slice(0, -(level.length + 1));
    let family = families.get(familyId);
    if (!family) {
      const suffix = ` (${level})`;
      family = { value: familyId, label: label.slice(0, -suffix.length), effort: { values: [] } };
      families.set(familyId, family);
      options.push(family);
    }
    const values = family.effort!.values;
    values.push({ value: level });
    values.sort((a, b) => EFFORT_LEVELS.indexOf(a.value) - EFFORT_LEVELS.indexOf(b.value));
    options.push({ value, label, presetFor: familyId, effort: { default: level, values } });
  }
  return options;
}

const MODELS_CACHE_TTL_MS = 60_000;
type CachedAntigravityModels = {
  executable: string;
  expiresAt: number;
  options: ProviderModelOption[];
};
let cachedModels: CachedAntigravityModels | null = null;
const pendingModels = new Map<string, Promise<ProviderModelOption[]>>();
let pendingAuthStatus: Promise<ProviderAuthStatus> | null = null;

async function getSupportedModels(): Promise<{ DEFAULT: string; OPTIONS: ProviderModelOption[] }> {
  const executable = findAgy();
  if (!executable) {
    return { DEFAULT: defaultModel.value, OPTIONS: [defaultModel] };
  }
  if (cachedModels && cachedModels.executable === executable && cachedModels.expiresAt > Date.now()) {
    return { DEFAULT: defaultModel.value, OPTIONS: [...cachedModels.options] };
  }
  let pending = pendingModels.get(executable);
  if (!pending) {
    pending = (async () => {
      try {
        const lookup = run(executable, ['models'], { timeout: 15_000, windowsHide: true });
        lookup.child.stdin?.end();
        const { stdout } = await lookup;
        const options = parseAntigravityModels(stdout);
        if (options.length > 1) {
          cachedModels = {
            executable,
            expiresAt: Date.now() + MODELS_CACHE_TTL_MS,
            options,
          };
          return options;
        }
        return cachedModels && cachedModels.executable === executable ? cachedModels.options : options;
      } catch {
        // Offline or signed-out installations fall back to the last good catalog or native default.
        return cachedModels && cachedModels.executable === executable ? cachedModels.options : [defaultModel];
      }
    })().finally(() => {
      if (pendingModels.get(executable) === pending) {
        pendingModels.delete(executable);
      }
    });
    pendingModels.set(executable, pending);
  }
  const options = await pending;
  return { DEFAULT: defaultModel.value, OPTIONS: [...options] };
}

function checkInstalled() {
  const executable = findAgy();
  return executable ? probeCliVersion(executable) : { installed: false, version: null, exitCode: null };
}

async function askSideQuestion(request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId || !request.projectPath) {
    return { status: 'error', error: 'Start the Antigravity conversation before asking a side question.', answer: '' };
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
  let branch: string | undefined;
  let answer = '';
  try {
    signal.throwIfAborted();
    return await withSandboxedAcpClient(
      {
        cwd: request.projectPath,
        onUpdate: ({ sessionId, update }) => {
          if (sessionId !== branch || signal.aborted || update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return;
          answer += update.content.text;
          sink.delta(update.content.text);
        },
        onCleanupError: (kind, cleanupError) => {
          console.warn(`[Antigravity] Could not remove ephemeral side-question ${kind}:`, cleanupError);
        },
      },
      async ({ client, trackEphemeralSession }) => {
        const stop = () => { void client.close(); };
        signal.addEventListener('abort', stop, { once: true });
        try {
          branch = await client.fork(request.providerSessionId!);
          // Clean accepts filters and IDs. Track only the exact UUID returned for this new branch.
          trackEphemeralSession(branch);
          signal.throwIfAborted();
          await client.configure(branch, {
            model: request.model ?? undefined,
            defaultModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
            mode: 'plan',
            mapMode: mapAntigravityPermissionMode,
          });
          const text = SIDE_CONVERSATION_BOUNDARY_PROMPT + '\n\n' + request.question;
          const result = await client.prompt(branch, [{ type: 'text', text }], 300_000);
          if (result.stopReason !== 'end_turn' || !answer.trim()) throw new Error('Antigravity did not finish the side question.');
          return { status: 'done', answer } as SideQuestionOutcome;
        } finally {
          signal.removeEventListener('abort', stop);
        }
      },
    );
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer };
  }
}

const INVOCATION_CACHE_TTL_MS = 60_000;
const invocationCache = new Map<string, { expiresAt: number; commands: ProviderInvocation[] }>();
const pendingCatalogs = new Map<string, Promise<ProviderInvocation[]>>();

async function readInvocations(cwd: string): Promise<ProviderInvocation[]> {
  let receive!: (commands: ProviderInvocation[]) => void;
  const commands = new Promise<ProviderInvocation[]>(resolve => { receive = resolve; });
  return withSandboxedAcpClient(
    {
      cwd,
      onUpdate: ({ update }) => {
        if (update.sessionUpdate === 'available_commands_update') {
          receive(update.availableCommands.map(command => ({
            name: '/' + command.name, description: command.description, kind: 'command',
          })));
        }
      },
      onCleanupError: (kind, cleanupError) => {
        console.warn(`[Antigravity] Could not remove ephemeral command-discovery ${kind}:`, cleanupError);
      },
    },
    async ({ client, trackEphemeralSession }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await client.initialize();
        const probeId = await client.open(null);
        trackEphemeralSession(probeId);
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Antigravity command discovery timed out.')), 10_000);
        });
        return await Promise.race([commands, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  );
}

function listInvocations(options?: { workspacePath?: string }) {
  const cwd = path.resolve(options?.workspacePath ?? process.cwd());
  const cached = invocationCache.get(cwd);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.commands);
  }
  const existing = pendingCatalogs.get(cwd);
  if (existing) return existing;
  const pending = readInvocations(cwd)
    .then((commands) => {
      invocationCache.set(cwd, { expiresAt: Date.now() + INVOCATION_CACHE_TTL_MS, commands });
      return commands;
    })
    .finally(() => pendingCatalogs.delete(cwd));
  pendingCatalogs.set(cwd, pending);
  return pending;
}

const finishAntigravityTerminalHistory = async (sessionId: string): Promise<void> => {
  await recoverAntigravityTerminal(sessionId, launch);
};

const runtime = new AcpRuntime({
  provider: 'antigravity',
  launch,
  bindTurn: bindAntigravityRozTurn,
  configFingerprint: getAntigravityMcpFingerprint,
  save: sessionMessagesDb.save,
  saveUsage: sessionExtensionsDb.saveUsage,
  askSideQuestion,
  beforeNativeAccess: finishAntigravityTerminalHistory,
  defaultModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
  effortConfigId: ANTIGRAVITY_EFFORT_CONFIG_ID,
  // Determine a saved preset's default from the open response, never a second agy models process.
  resolveDefaultEffort: presetLevel,
  mapPermissionMode: mapAntigravityPermissionMode,
});

/** The server shutdown hook drains active, starting and parked Antigravity turns. */
export function shutdownAntigravity() {
  return runtime.closeAll();
}

/** The shell gateway supplies authenticated identity and launches only the returned native conversation. */
export async function openAntigravityTerminal(sessionId: string, cwd: string, owner: unknown) {
  if (runtime.isBusy(sessionId)) throw new Error('Wait for the Antigravity chat to finish before opening the terminal.');
  const { executable } = launch();
  const handoff = await prepareAntigravityTerminal(sessionId, cwd, owner, executable, () => runtime.closeSession(sessionId));
  return { ...handoff, executable };
}

/** Ordinary Chat and Roz sessions share ACP; only a bound Roz dispatch receives task tools. */
export const antigravityProvider: IProvider = {
  id: 'antigravity',
  runtime,
  generateDraft: ({ model, prompt, effort }) => generateAntigravityDraft(model, prompt, effort),
  fork: {
    requiresTranscriptFile: false,
    async forkSession({ sessionId, providerSessionId, projectPath, upToAnchorId }) {
      if (upToAnchorId) throw new AppError('Antigravity supports only whole-session forks.', { statusCode: 409, code: 'FORK_ANCHOR_UNSUPPORTED' });
      return { providerSessionId: await runtime.fork(sessionId, providerSessionId, projectPath), jsonlPath: null };
    },
  },
  auth: {
    checkInstalled,
    getStatus() {
      if (pendingAuthStatus) return pendingAuthStatus;
      const pending = (async (): Promise<ProviderAuthStatus> => {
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
      })().finally(() => {
        if (pendingAuthStatus === pending) pendingAuthStatus = null;
      });
      pendingAuthStatus = pending;
      return pending;
    },
  },
  models: {
    catalogPolicy: ANTIGRAVITY_MODEL_CATALOG_POLICY,
    getSupportedModels,
    getCurrentActiveModel: async () => ({ model: ANTIGRAVITY_DEFAULT_MODEL_ID, isFallback: true }),
  },
  usage: {
    async getSessionTokenUsage({ session }) {
      const stored = sessionExtensionsDb.readUsage(session.session_id);
      if (!stored) return { used: 0, contextUnavailable: true };
      const cost = getAcpSessionCostUsd(session.session_id);
      return cost !== undefined ? { ...stored, cost } : stored;
    },
  },
  sessions: {
    normalizeMessage: () => [],
    searchUsesTranscriptFile: false,
    prepareSessionAccess: finishAntigravityTerminalHistory,
    isTerminalAttached: antigravityTerminalOpen,
    onContextCleared(sessionId) {
      void runtime.closeSession(sessionId);
      rozDb.revokeMainMcpToken(sessionId);
      clearAcpSessionCostUsd(sessionId);
    },
    onSessionDeleted: clearAcpSessionCostUsd,
    searchMessages(session, { userId, isAborted, includeArchived }) {
      if (userId == null) return Promise.resolve([]);
      return sessionMessagesDb.searchMessages(session.session_id, userId, isAborted, includeArchived);
    },
    async fetchHistory(id, options) {
      if (!options?.readOnly && !antigravityTerminalOpen(id)) {
        try {
          await finishAntigravityTerminalHistory(id);
        } catch (error) {
          // The saved transcript remains readable if agy is offline or cannot replay the checkpoint.
          console.warn('[Antigravity] Terminal history is pending for', id, errorMessage(error));
        }
      }
      const history = await sessionMessagesDb.fetchHistory(id, options);
      if (history.tokenUsage && typeof history.tokenUsage === 'object') {
        const cost = getAcpSessionCostUsd(id);
        if (cost !== undefined && !('cost' in history.tokenUsage)) {
          return { ...history, tokenUsage: { ...history.tokenUsage, cost } };
        }
      }
      return history;
    },
    deleteSessionData: deleteNativeSession,
  },
  sessionSynchronizer: { synchronize: async () => 0, synchronizeFile: async () => null },
  skills: new AntigravitySkillsProvider(listInvocations),
  mcp: new AntigravityMcpProvider(),
};
