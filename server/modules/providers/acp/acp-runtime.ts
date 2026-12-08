import { setTimeout as delay } from 'node:timers/promises';

import type { ContentBlock } from '@agentclientprotocol/sdk';

import { appendFilesInputTag, normalizeAttachmentDescriptors, readBase64ImageAttachments } from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage } from '@/shared/utils.js';

import { AcpClient } from './acp-client.js';
import { AcpPermissions } from './acp-permissions.js';
import { AcpTranscript } from './acp-transcript.js';

type ActiveTurn = {
  client: AcpClient;
  approvals: AcpPermissions;
  nativeId: string | null;
  cancelled: boolean;
  prompt?: Promise<unknown>;
};

/** Configuration supplied by a concrete ACP provider adapter when constructing `AcpRuntime`. */
type AcpRuntimeOptions = {
  provider: LLMProvider;
  launch: (permissionMode?: string) => { executable: string; args: string[] };
  save: (message: NormalizedMessage) => void;
  saveUsage?: (sessionId: string, used: number, total: number) => void;
  askSideQuestion?: IProviderRuntime['askSideQuestion'];
  beforeNativeAccess?: (id: string) => void | Promise<void>;
  defaultModelId?: string;
  effortConfigId?: string;
  mapPermissionMode?: (mode: string) => string;
};

const liveAcpClients = new Set<AcpClient>();
process.once('exit', () => {
  for (const client of liveAcpClients) {
    void client.close();
  }
  liveAcpClients.clear();
});

function validateChatOptions(command: string, options: AnyRecord, writer: ProviderRuntimeWriter) {
  if (!options.sessionId || !writer.setSessionId) throw new Error('ACP needs a Chat session.');
  if (!command.trim() && !options.images?.length && !options.files?.length) throw new Error('ACP needs text or an attachment.');
}

/** Registry adapters supply only trusted launch settings and the transcript sink. No agent command comes from a frame. */
export class AcpRuntime implements IProviderRuntime {
  private forking = new Set<string>();
  private active = new Map<string, ActiveTurn>();
  private readonly provider: LLMProvider;
  private readonly launch: (permissionMode?: string) => { executable: string; args: string[] };
  private readonly save: (message: NormalizedMessage) => void;
  private readonly saveUsage?: (sessionId: string, used: number, total: number) => void;
  readonly askSideQuestion?: IProviderRuntime['askSideQuestion'];
  private readonly beforeNativeAccess?: (id: string) => void | Promise<void>;
  private readonly defaultModelId?: string;
  private readonly effortConfigId?: string;
  private readonly mapPermissionMode?: (mode: string) => string;

  constructor(options: AcpRuntimeOptions) {
    this.provider = options.provider;
    this.launch = options.launch;
    this.save = options.save;
    this.saveUsage = options.saveUsage;
    this.askSideQuestion = options.askSideQuestion;
    this.beforeNativeAccess = options.beforeNativeAccess;
    this.defaultModelId = options.defaultModelId;
    this.effortConfigId = options.effortConfigId;
    this.mapPermissionMode = options.mapPermissionMode;
  }

  isBusy(sessionId: string) { return this.active.has(sessionId) || this.forking.has(sessionId); }

  readonly permissions = {
    listPending: (sessionId: string) => this.active.get(sessionId)?.approvals.list() ?? [],
    resolve: (requestId: string, decision: ProviderPermissionDecision) => {
      if (decision.sessionId) this.active.get(decision.sessionId)?.approvals.resolve(requestId, decision);
    },
  };

  async fork(sessionId: string, nativeId: string, cwd: string) {
    if (this.active.has(sessionId) || this.forking.has(sessionId)) throw new Error('Wait for the current operation before forking this session.');
    const { executable, args } = this.launch();
    const client = new AcpClient(executable, args, cwd, {
      update: () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    liveAcpClients.add(client);
    this.forking.add(sessionId);
    try {
      await this.beforeNativeAccess?.(sessionId);
      return await client.fork(nativeId);
    } finally {
      await client.close();
      liveAcpClients.delete(client);
      this.forking.delete(sessionId);
    }
  }

  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter,
    context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>) {
    const sessionId = options.sessionId;
    const base = { provider: this.provider, sessionId };
    if (this.forking.has(sessionId)) throw new Error('This ACP session is being forked.');
    if (this.active.has(sessionId)) throw new Error('This ACP session already has a turn in progress.');
    const transcript = new AcpTranscript(this.provider, sessionId, message => writer.send(message), this.save);
    let turn: ActiveTurn | undefined;
    try {
      validateChatOptions(command, options, writer);
      turn = this.start(sessionId, options.projectPath, writer, transcript, options.permissionMode);
      await this.beforeNativeAccess?.(sessionId);
      await this.prompt(turn, sessionId, command, options, transcript, writer, context);
      if (turn.cancelled) return;
      transcript.flush();
      writer.send(createCompleteMessage({ ...base, exitCode: 0 }));
    } catch (error) {
      if (turn?.cancelled) return;
      transcript.flush();
      const content = errorMessage(error);
      writer.send(createNormalizedMessage({ ...base, kind: 'error', content }));
      writer.send(createCompleteMessage({ ...base, exitCode: 1 }));
      throw error;
    } finally {
      transcript.close();
      if (turn) {
        turn.approvals.cancel();
        await turn.client.close();
        liveAcpClients.delete(turn.client);
        this.active.delete(sessionId);
      }
    }
  }

  private async prompt(turn: ActiveTurn, sessionId: string, command: string, options: AnyRecord, transcript: AcpTranscript,
    writer: ProviderRuntimeWriter, context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>) {
    const { agentCapabilities } = await turn.client.initialize();
    const nativeId = await turn.client.open(context.resolveProviderSessionId(sessionId), agentCapabilities);
    writer.setSessionId?.(nativeId);
    if (context.resolveProviderSessionId(sessionId) !== nativeId) throw new Error('Could not save the native ACP session id.');
    if (turn.cancelled) return;
    // Enable live projection only after load (and all of its historical updates) has completed.
    turn.nativeId = nativeId;
    transcript.model = await turn.client.configure(nativeId, {
      model: options.model,
      defaultModelId: this.defaultModelId,
      mode: options.permissionMode,
      mapMode: this.mapPermissionMode,
      effort: options.effort,
      effortConfigId: this.effortConfigId,
    });
    if (turn.cancelled) return;
    const images = normalizeAttachmentDescriptors(options.images);
    const files = normalizeAttachmentDescriptors(options.files);
    if (images.length && !agentCapabilities?.promptCapabilities?.image) {
      throw new Error('This ACP agent does not accept images.');
    }
    const text = appendFilesInputTag(command, files);
    const encodedImages = await readBase64ImageAttachments(images, options.projectPath);
    if (encodedImages.length !== images.length) throw new Error('One or more attached images could not be read.');
    const input: ContentBlock[] = [
      { type: 'text', text },
      ...encodedImages.map((image): ContentBlock => ({
        type: 'image',
        mimeType: image.mediaType,
        data: image.data,
      })),
    ];
    if (turn.cancelled) return;
    transcript.user(command, images, files);
    const prompt = turn.client.prompt(nativeId, input);
    turn.prompt = prompt;
    const { stopReason } = await prompt;
    if (stopReason !== 'end_turn' && !turn.cancelled) throw new Error(`ACP turn stopped: ${stopReason}`);
  }

  private start(sessionId: string, cwd: string, writer: ProviderRuntimeWriter, transcript: AcpTranscript, permissionMode?: string) {
    const approvals = new AcpPermissions(this.provider, sessionId, writer);
    const { executable, args } = this.launch(permissionMode);
    const turn: ActiveTurn = {
      nativeId: null, cancelled: false, approvals,
      client: new AcpClient(executable, args, cwd, {
        update: ({ sessionId: native, update }) => {
          if (turn.cancelled || native !== turn.nativeId) return;
          if (update.sessionUpdate === 'usage_update') {
            const { used, size } = update;
            if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return;
            this.saveUsage?.(sessionId, used, size);
            writer.send(createNormalizedMessage({ provider: this.provider, sessionId, kind: 'status',
              text: 'token_budget', tokenBudget: { used, total: size } }));
            return;
          }
          transcript.update(update);
        },
        permission: (request, signal) => {
          if (turn.cancelled || request.sessionId !== turn.nativeId) {
            return Promise.resolve({ outcome: { outcome: 'cancelled' } });
          }
          transcript.flush();
          return approvals.ask(request, signal);
        },
      }),
    };
    liveAcpClients.add(turn.client);
    this.active.set(sessionId, turn);
    return turn;
  }

  async abort(sessionId: string) {
    const turn = this.active.get(sessionId);
    if (!turn) return false;
    turn.cancelled = true;
    turn.approvals.cancel();
    try {
      if (turn.nativeId) {
        await turn.client.cancel(turn.nativeId);
        // Give a cooperative peer time to stop its tools before disposing of the transport.
        await Promise.race([turn.prompt?.catch(() => undefined), delay(2_000, undefined, { ref: false })]);
      }
    } finally {
      await turn.client.close();
    }
    return true;
  }
}
