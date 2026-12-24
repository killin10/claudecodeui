import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { isRozTarget } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { keepAwakeService } from '@/modules/system/index.js';
import { AppError } from '@/shared/index.js';
import type { RuntimeRunInterceptor } from '@/shared/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRunFunction,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import { errorMessage } from '@/shared/utils.js';

type ProviderRuntimeServiceDependencies = {
  listProviders(): IProvider[];
  resolveProvider(provider: string): IProvider;
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels: typeof providerModelsService.getProviderModels;
  /**
   * Builds the SDK query for a side-question run. Production leaves this
   * unset so the runtime uses the SDK's own; tests supply a scripted stream.
   */
  createQuery?: ProviderRuntimeContext['createQuery'];
  /** Takes a keep-awake hold for one run; the returned function releases it. */
  holdKeepAwake(): () => void;
};

const defaultDependencies: ProviderRuntimeServiceDependencies = {
  listProviders: () => providerRegistry.listProviders(),
  resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
  resolveProviderSessionId: (sessionId) => sessionsService.resolveProviderSessionId(sessionId),
  resolveResumeModel: (provider, sessionId, requestedModel) =>
    providerModelsService.resolveResumeModel(provider, sessionId, requestedModel),
  getProviderModels: (provider, workspacePath) => providerModelsService.getProviderModels(provider, workspacePath, 'execution'),
  holdKeepAwake: () => keepAwakeService.acquire(),
};

const runtimeRunInterceptors = new Set<RuntimeRunInterceptor>();

/**
 * Registers a generic interceptor invoked before dispatching to a provider's runtime.
 * Returning a Promise short-circuits the default run; returning `null` falls through.
 * Returns an unsubscribe callback. Consumed by Roz bootstrap and runtime tests.
 */
export function registerRuntimeRunInterceptor(interceptor: RuntimeRunInterceptor): () => void {
  runtimeRunInterceptors.add(interceptor);
  return () => {
    runtimeRunInterceptors.delete(interceptor);
  };
}

/**
 * Creates the application-facing provider runtime dispatcher.
 *
 * The provider registry owns each concrete runtime. This service supplies the
 * registry-backed model/session lookups at execution time so runtime adapters
 * never import services that resolve back through the registry.
 */
export function createProviderRuntimeService(
  dependencyOverrides: Partial<ProviderRuntimeServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  const createRuntimeContext = (
    provider: IProvider,
    options: AnyRecord,
  ): ProviderRuntimeContext => ({
    resolveProviderSessionId: dependencies.resolveProviderSessionId,
    createQuery: dependencies.createQuery,
    resolveResumeModel: (sessionId, requestedModel) =>
      dependencies.resolveResumeModel(provider.id, sessionId, requestedModel),
    getProviderModels: async () => dependencies.getProviderModels(provider.id, options.cwd || options.projectPath),
    normalizeMessage: (raw, sessionId) => provider.sessions.normalizeMessage(raw, sessionId),
    async isProviderInstalled() {
      try {
        if (typeof provider.auth.checkInstalled === 'function') {
          return (await provider.auth.checkInstalled()).installed;
        }
        return (await provider.auth.getStatus()).installed;
      } catch {
        // Preserve the runtime's original error when installation probing fails.
        return true;
      }
    },
  });

  const run = async (
    providerName: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown> => {
    const provider = dependencies.resolveProvider(providerName);
    // The hold covers both ordinary runs and intercepted Roz runs, until settlement.
    const releaseKeepAwake = dependencies.holdKeepAwake();
    try {
      for (const interceptor of runtimeRunInterceptors) {
        const intercepted = interceptor(provider, command, options, writer, createRuntimeContext);
        if (intercepted !== null) return await intercepted;
      }
      if (isRozTarget({
        sessionId: options.sessionId,
        projectPath: options.projectPath,
        cwd: options.cwd,
      })) {
        throw new AppError('Open this conversation from Roz.', {
          statusCode: 403,
          code: 'ROZ_SESSION_LOCKED',
        });
      }
      return await provider.runtime.run(command, options, writer, createRuntimeContext(provider, options));
    } finally {
      releaseKeepAwake();
    }
  };

  return {
    run,

    hasRuntime(providerName: string): boolean {
      try {
        return Boolean(dependencies.resolveProvider(providerName).runtime);
      } catch {
        return false;
      }
    },

    getRunner(provider: LLMProvider): ProviderRunFunction {
      return (command, options, writer) => run(provider, command, options, writer);
    },

    /** Schedules and Roz also retire sessions outside the ordinary sidebar deletion flow. */
    async closeSession(providerName: string, sessionId: string) {
      await dependencies.resolveProvider(providerName).runtime.closeSession?.(sessionId);
    },

    async abort(providerName: LLMProvider, sessionId: string): Promise<boolean> {
      return Boolean(await dependencies.resolveProvider(providerName).runtime.abort(sessionId));
    },

    async stopBackgroundTask(providerName: LLMProvider, sessionId: string, taskId: string): Promise<boolean> {
      // A runtime that never holds background work has no task to stop.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.stopBackgroundTask?.(sessionId, taskId));
    },

    async steer(providerName: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
      // A runtime that cannot write into a running turn has nothing to steer.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.steer?.(sessionId, command, options));
    },

    hasBackgroundWork(sessionId: string): boolean {
      return dependencies.listProviders().some((provider) =>
        (provider.runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId));
    },

    resolveToolApproval(requestId: string, decision: ProviderPermissionDecision): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.permissions?.resolve(requestId, decision);
      }
    },

    getPendingApprovalsForSession(sessionId: string): unknown[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.permissions?.listPending(sessionId) ?? [],
      );
    },

    async askSideQuestion(
      providerName: LLMProvider,
      request: SideQuestionRequest,
      sink: SideQuestionSink,
    ): Promise<SideQuestionOutcome> {
      try {
        const provider = dependencies.resolveProvider(providerName);
        const context: ProviderRuntimeContext = {
          ...createRuntimeContext(provider, { projectPath: request.projectPath }),
          createQuery: dependencies.createQuery,
        };

        if (provider.runtime.askSideQuestion) {
          return await provider.runtime.askSideQuestion(request, sink, context);
        }

        // No runtime support: name it and stop, instead of guessing at an answer.
        return { status: 'error', error: `Provider "${providerName}" has no side questions.`, answer: '' };
      } catch (error) {
        return { status: 'error', error: errorMessage(error), answer: '' };
      }
    },
  };
}

export const providerRuntimeService = createProviderRuntimeService();
