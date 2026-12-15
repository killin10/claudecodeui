import { ANTIGRAVITY_MODEL_CATALOG_POLICY } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import { openCodeModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { PI_EFFORT_LEVELS, piModels } from '@/modules/providers/list/pi/pi-models.provider.js';
import type { ProviderModelCatalogPolicy } from '@/shared/interfaces.js';
import type {
  LLMProvider,
  ProviderCapabilities,
  ProviderCatalogPolicyCapabilities,
} from '@/shared/types.js';

function pickPublicCatalogPolicy(
  policy: ProviderModelCatalogPolicy | undefined,
): ProviderCatalogPolicyCapabilities | undefined {
  if (!policy) return undefined;
  const projected: ProviderCatalogPolicyCapabilities = {
    ...(policy.usesNativeOptions !== undefined ? { usesNativeOptions: policy.usesNativeOptions } : {}),
    ...(policy.nativeAliasOnly !== undefined ? { nativeAliasOnly: policy.nativeAliasOnly } : {}),
    ...(policy.allowsCliDefault !== undefined ? { allowsCliDefault: policy.allowsCliDefault } : {}),
    ...(policy.projectScopedCatalog !== undefined ? { projectScopedCatalog: policy.projectScopedCatalog } : {}),
  };
  return Object.keys(projected).length > 0 ? projected : undefined;
}

/**
 * The capability matrix mirrors what each runtime actually implements today:
 * - permission modes match the option sets accepted by each CLI/SDK.
 * - the Claude, Codex and OpenCode integrations surface interactive permission
 *   requests (and the agent's questions); Cursor runs without them.
 * - Cursor has no token usage endpoint support (its store.db has no usage rows).
 */
const PROVIDER_CAPABILITIES: Record<LLMProvider, ProviderCapabilities> = {
  pi: {
    provider: 'pi',
    preservesBackgroundWorkOnNewTurn: false,
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsImages: true,
    supportsFiles: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: [...PI_EFFORT_LEVELS],
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsMessageForking: true,
    supportsSideQuestions: true,
    supportsSteering: true,
    supportsContextClearing: true,
    usesNativeSlashCommands: true,
    nativeEffortLevelsOnly: true,
    catalogPolicy: pickPublicCatalogPolicy(piModels.catalogPolicy),
    mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] },
  },
  antigravity: {
    provider: 'antigravity',
    preservesBackgroundWorkOnNewTurn: false,
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsMessageEditing: false,
    supportsSessionForking: true,
    supportsMessageForking: false,
    supportsSideQuestions: true,
    supportsSteering: false,
    supportsContextClearing: true,
    usesNativeSlashCommands: true,
    nativeEffortLevelsOnly: true,
    catalogPolicy: pickPublicCatalogPolicy(ANTIGRAVITY_MODEL_CATALOG_POLICY),
    mcp: { scopes: ['user'], transports: ['stdio', 'http'], fields: [] },
  },
  claude: {
    provider: 'claude',
    preservesBackgroundWorkOnNewTurn: false,
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    // `resumeSessionAt` re-runs a conversation truncated at a message, and
    // `forkSession` copies a transcript prefix into a new session file.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    // Streaming input stays open for the whole run, and a user message written
    // to it with priority `next` joins the running turn.
    supportsSteering: true,
    // `local` lives in ~/.claude.json under the project path; `.mcp.json` is the
    // project scope. Claude is the only CLI that still speaks SSE.
    mcp: { scopes: ['user', 'local', 'project'], transports: ['stdio', 'http', 'sse'], fields: [] },
    supportsContextClearing: true,
  },
  cursor: {
    provider: 'cursor',
    preservesBackgroundWorkOnNewTurn: false,
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: false,
    supportsEffort: false,
    effortLevels: [],
    supportsMessageEditing: false,
    supportsSessionForking: false,
    supportsSideQuestions: false,
    supportsSteering: false,
    mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] },
    supportsContextClearing: false,
  },
  codex: {
    provider: 'codex',
    preservesBackgroundWorkOnNewTurn: true,
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    // Native thread/fork copies the transcript through the selected turn.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    supportsSteering: true,
    // config.toml carries env_vars (names forwarded from the parent env),
    // bearer_token_env_var and env_http_headers, which no other CLI has.
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http'],
      fields: ['cwd', 'envVars', 'bearerTokenEnvVar', 'envHttpHeaders'],
    },
    supportsContextClearing: true,
  },
  opencode: {
    provider: 'opencode',
    preservesBackgroundWorkOnNewTurn: true,
    // Mapped by the runtime onto OpenCode's controls: the `plan` agent (plan),
    // and its answers to OpenCode's permission requests — every request
    // approved once (bypassPermissions), file edits approved once
    // (acceptEdits), or the chat asked (default). See
    // resolveAutomaticPermissionReply in the OpenCode runtime adapter.
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    // Passed on as OpenCode's model `variant`. `thinking` (MiniMax's on/off
    // variant, paired with `none`) is not a strength, so it sorts last.
    effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsSideQuestions: true,
    supportsSteering: true,
    mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: [] },
    supportsContextClearing: true,
    catalogPolicy: pickPublicCatalogPolicy(openCodeModels.catalogPolicy),
  },
};

/**
 * Application service exposing the provider capability matrix. Used by the
 * Providers routes (the capabilities endpoints) and by the Providers model
 * service, which reads `effortLevels` to validate custom-model effort.
 */
export const providerCapabilitiesService = {
  getProviderCapabilities(provider: LLMProvider): ProviderCapabilities {
    return PROVIDER_CAPABILITIES[provider];
  },

  listAllProviderCapabilities(): ProviderCapabilities[] {
    return Object.values(PROVIDER_CAPABILITIES);
  },
};
