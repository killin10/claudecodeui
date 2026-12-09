import { PI_EFFORT_LEVELS } from '@/modules/providers/list/pi/pi-models.provider.js';
import type { LLMProvider, ProviderMcpCapabilities } from '@/shared/types.js';

/**
 * Static, backend-owned description of what one provider integration supports.
 *
 * The frontend renders its composer UI (permission mode picker, image upload,
 * abort button, ...) purely from this shape, which is what keeps the frontend
 * free of per-provider conditionals. New provider features should be exposed
 * here instead of branching on the provider id in React components.
 */
type ProviderCapabilities = {
  provider: LLMProvider;
  /** Permission modes the provider runtime understands, in cycle order. */
  permissionModes: string[];
  defaultPermissionMode: string;
  /** Whether image attachments can be included in a chat.send. */
  supportsImages: boolean;
  /** Whether general file attachments can be included in a chat.send. */
  supportsFiles: boolean;
  /** Whether an in-flight run can be cancelled via chat.abort. */
  supportsAbort: boolean;
  /** Whether interactive tool permission prompts can reach the UI. */
  supportsPermissionRequests: boolean;
  /** Whether the token-usage endpoint has data for this provider. */
  supportsTokenUsage: boolean;
  /** Whether the provider runtime can accept model-level reasoning effort. */
  supportsEffort: boolean;
  /**
   * Reasoning-effort levels the runtime can pass on, weakest first, and so the
   * levels a custom model-library entry may declare. Empty exactly when
   * `supportsEffort` is false. Covers every level a predefined model declares
   * (a providers test enforces this) and, unlike the model catalog, does not
   * depend on which upstream providers this machine has connected.
   */
  effortLevels: string[];
  /**
   * Whether an already-sent message can be replaced, which requires the
   * provider to re-run a conversation truncated at a chosen point.
   */
  supportsMessageEditing: boolean;
  /**
   * Whether a session's transcript can be branched into an independent one.
   */
  supportsSessionForking: boolean;
  /** An explicit false limits branching to the entire conversation. */
  supportsMessageForking?: boolean;
  /**
   * Whether the provider can answer a question on the side without touching
   * the session's main turn. False only for Cursor, which has no headless
   * way to do that.
   */
  supportsSideQuestions: boolean;
  /**
   * Whether a message can be sent into a running turn (`chat.steer`), which the
   * model reads at its next tool-call boundary without the turn stopping.
   * Requires a runtime that keeps its CLI's input open during a turn.
   */
  supportsSteering: boolean;
  /**
   * What the provider's MCP config format can hold. The MCP adapters validate
   * scope and transport against this, and the settings UI builds its form from
   * it, so it is the one place the per-provider MCP matrix lives.
   */
  mcp: ProviderMcpCapabilities;
  /**
   * Whether a session's context can be cleared: the next message starts a new
   * provider session while the earlier conversation stays readable as history.
   * Requires a history reader that can read a transcript the session row no
   * longer points at, and an indexer that leaves such a transcript alone.
   */
  supportsContextClearing: boolean;
  /**
   * True when the provider owns its slash-command catalog natively and CloudCLI
   * should forward slash commands directly instead of loading/intercepting
   * Claude-style filesystem commands.
   */
  usesNativeSlashCommands?: boolean;
  /**
   * True when model reasoning-effort presets come strictly from the provider's
   * native model catalog and cannot be customized per custom model entry.
   */
  nativeEffortLevelsOnly?: boolean;
};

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
    mcp: { scopes: ['user', 'project'], transports: ['stdio', 'http'], fields: ['cwd'] },
  },
  antigravity: {
    provider: 'antigravity',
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
    mcp: { scopes: ['user'], transports: ['stdio', 'http'], fields: [] },
  },
  claude: {
    provider: 'claude',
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
