import {
  Activity,
  AlertCircle,
  Bell,
  CheckCircle2,
  Clock,
  Bot,
  GitBranch,
  Info,
  KeyRound,
  ListChecks,
  MessageCircle,
  MonitorPlay,
  PauseCircle,
  Palette,
  Plug,
  Server,
  Square,
  User,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type { RozTaskDisplayStatus } from '@shared/roz';
import type { FileStatusCode, LLMProvider, McpProvider, SettingsMainTab, SubscriptionUsageProvider } from '@/shared/types';
import type { UserPreferenceKey } from '@/shared/userSettings';

/** The four buckets the git changes view sorts working-tree files into. */
type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';

//----------------- WORKSPACE ROUTING ------------

/** Ordinary project draft view, distinct from the Roz home conversation. */
export const PROJECT_DRAFT_PATH = '/workspace';

/** Only wide workspaces can automatically restore a docked editor or Roz inspector. */
export const WORKSPACE_SPLIT_MEDIA = '(min-width: 1280px)';

// ---------------------------

//----------------- ROZ NAVIGATION ------------

/** The same UUID format gates thread URLs and owner-local conversation memory. */
export const ROZ_THREAD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// ---------------------------

//----------------- ROZ TASK PRESENTATION ------------

/** Translation keys shared by task badges and run history. */
export const ROZ_TASK_STATUS_KEYS: Record<RozTaskDisplayStatus, string> = {
  scheduled: 'scheduled',
  awaitingResult: 'awaitingResult',
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  paused: 'paused',
  stopping: 'stopping',
  stopped: 'stopped',
  completed: 'common:status.completed',
  failed: 'common:status.failed',
  interrupted: 'interrupted',
};

/** Visual grouping and icon metadata for every roz task status; shared by the task list, overview and status badges. */
export const ROZ_TASK_STATES = {
  waiting: { group: 'attention', icon: MessageCircle, color: 'text-amber-700 dark:text-amber-400' },
  failed: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  interrupted: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  running: { group: 'active', icon: Activity, color: 'text-primary' },
  scheduled: { group: 'scheduled', icon: Clock, color: 'text-muted-foreground' },
  awaitingResult: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  queued: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  stopping: { group: 'active', icon: Square, color: 'text-muted-foreground' },
  paused: { group: 'paused', icon: PauseCircle, color: 'text-muted-foreground' },
  completed: { group: 'closed', icon: CheckCircle2, color: 'text-emerald-700 dark:text-emerald-400' },
  stopped: { group: 'closed', icon: Square, color: 'text-muted-foreground' },
} as const;

// ---------------------------

//----------------- BRANDING ------------

/**
 * Font stack used to render the CloudCLI wordmark consistently wherever the brand name
 * appears as text. Apply it inline so the wordmark does not inherit a themed font.
 */
export const CLOUDCLI_WORDMARK_FONT_FAMILY =
  'ui-sans-serif, system-ui, sans-serif, Apple Color Emoji, Segoe UI Emoji, Segoe UI Symbol, Noto Color Emoji';

// ---------------------------

//----------------- APPLICATION VERSION ------------

/**
 * Version of the installed package, baked into the client bundle at build time.
 * Compare it with the version reported by `/health` to detect a package that was
 * updated without restarting the server. Empty outside a Vite build (for example
 * under the `tsx` test runner), where no build-time value is injected.
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';

// ---------------------------

//----------------- ROZ SETTINGS ------------
/** Match the digest model selectors and numeric budget controls. */
export const ROZ_DIGEST_CONTROL = 'h-10 rounded-lg border border-input bg-card px-3 text-sm text-foreground transition-colors hover:border-ring/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';

/** Digest budget inputs and their inclusive bounds, also checked when saving from another section. */
export const ROZ_DIGEST_BUDGET_FIELDS = [
  ['idleMinutes', 'unitMinutes', 5, 240],
  ['backfillDays', 'unitDays', 1, 365],
  ['maxPerHour', 'unitCalls', 1, 120],
] as const;

// ---------------------------

//----------------- SETTINGS NAVIGATION ------------

/** Shape of one entry in `SETTINGS_MAIN_TABS`; only that constant needs it. */
type SettingsMainTabMeta = {
  id: SettingsMainTab;
  label: string;
  keywords: string;
  icon: ComponentType<{ className?: string }>;
};

/**
 * The ordered list of top-level settings tabs. The settings sidebar renders it directly and
 * the command palette turns each entry into an "open settings" command, so both stay in sync.
 */
export const SETTINGS_MAIN_TABS: SettingsMainTabMeta[] = [
  { id: 'account', label: 'Account', keywords: 'account password login', icon: User },
  { id: 'agents', label: 'Agents', keywords: 'agents subagents claude code pi codex antigravity opencode', icon: Bot },
  { id: 'mcp', label: 'MCP Servers', keywords: 'mcp servers tools model context protocol', icon: Server },
  { id: 'appearance', label: 'Appearance', keywords: 'appearance theme dark light language', icon: Palette },
  { id: 'git', label: 'Git', keywords: 'git github commits', icon: GitBranch },
  { id: 'api', label: 'API Tokens', keywords: 'api tokens auth keys', icon: KeyRound },
  { id: 'tasks', label: 'Tasks', keywords: 'tasks taskmaster', icon: ListChecks },
  { id: 'browser', label: 'Browser', keywords: 'browser playwright chromium automation', icon: MonitorPlay },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications alerts push', icon: Bell },
  { id: 'plugins', label: 'Plugins', keywords: 'plugins extensions integrations', icon: Plug },
  { id: 'about', label: 'About', keywords: 'about version info', icon: Info },
];

// ---------------------------

//----------------- CHAT HISTORY ------------

/** Bound passive reading-position restoration, not explicit jumps or manual scrolling. */
export const MAX_OLDER_PAGES = 5;

// ---------------------------

//----------------- CHAT REASONING EFFORT ------------

/**
 * Sentinel effort value meaning "use whatever the model defaults to". The composer's model
 * menu renders it as the first choice and the provider state treats it as "no explicit effort".
 */
export const DEFAULT_EFFORT_VALUE = 'default';

// ---------------------------

//----------------- CLI DEFAULT MODEL SENTINELS ------------

/**
 * Canonical human-readable fallback labels for internal CLI-default model sentinels,
 * used when a provider's model catalog has not loaded yet or failed to load.
 */
export const CLI_DEFAULT_SENTINEL_LABELS: Readonly<Record<string, string>> = {
  'acp-default': 'Antigravity CLI default',
  'pi-default': 'Pi CLI default',
};

/**
 * Internal sentinel model IDs representing a provider's CLI-managed default
 * (`acp-default` for Antigravity and `pi-default` for Pi). Never render these raw
 * values to users; check via `isCliDefaultSentinel` and show friendly labels instead.
 */
export const CLI_DEFAULT_SENTINELS: ReadonlySet<string> = new Set(Object.keys(CLI_DEFAULT_SENTINEL_LABELS));

/**
 * Slash commands unavailable when Pi runs inside the Roz host
 * (RPC compaction is disabled there). Shared by the chat composer and quick-settings Commands tab.
 */
export const PI_ROZ_EXCLUDED_COMMANDS: readonly string[] = ['/compact'];

// ---------------------------

//----------------- CHAT FONT ------------

/** Long enough for a full fallback list, short enough to store with the other preferences. */
export const MAX_CHAT_FONT_LENGTH = 200;

// ---------------------------

//----------------- CHAT ATTACHMENT LIMITS ------------

/** Most files the chat composer holds at once; the composer refuses the rest and names them in its rejection notice. */
export const MAX_CHAT_ATTACHMENT_COUNT = 10;

/** Largest single chat attachment, in megabytes. Source of truth for the byte limit below and for the size shown in the rejection notice. */
export const MAX_CHAT_ATTACHMENT_SIZE_MB = 10;

/** `MAX_CHAT_ATTACHMENT_SIZE_MB` in bytes, for comparing against `File.size` when a file is attached. */
export const MAX_CHAT_ATTACHMENT_SIZE_BYTES = MAX_CHAT_ATTACHMENT_SIZE_MB * 1024 * 1024;

// ---------------------------

//----------------- GIT CHANGE GROUPS ------------

/** Shape of one entry in `FILE_STATUS_GROUPS`; only that constant needs it. */
type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

/**
 * The order in which the git changes view groups files, and the status code each group holds.
 * Both the change list and the status-grouping helper iterate it so the two stay aligned.
 */
export const FILE_STATUS_GROUPS: GitStatusGroupEntry[] = [
  { key: 'modified', status: 'M' },
  { key: 'added', status: 'A' },
  { key: 'deleted', status: 'D' },
  { key: 'untracked', status: 'U' },
];

// ---------------------------

//----------------- LLM PROVIDERS ------------

/**
 * Canonical list of all supported LLM providers in default display order.
 * Shared by chat provider state, auth probes, settings tabs, model library, MCP, and provider storage.
 */
export const ALL_PROVIDERS: readonly LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode', 'antigravity', 'pi'];

// ---------------------------

//----------------- MCP SERVERS ------------

/** Every provider that can host MCP servers, in the order the settings page lists them; what a provider accepts comes from the capabilities endpoint, not from here. */
export const MCP_PROVIDERS: McpProvider[] = [...ALL_PROVIDERS];

/** Canonical display name for each LLM provider, shared across chat, MCP, settings, and model library UI. */
export const PROVIDER_DISPLAY_NAMES: Record<LLMProvider, string> = {
  antigravity: 'Antigravity',
  pi: 'Pi',
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
};

/** Display name for each provider that can host MCP servers, used in headings, chips and error messages. */
export const MCP_PROVIDER_NAMES: Record<McpProvider, string> = PROVIDER_DISPLAY_NAMES;

/**
 * Tool name the backend gives an MCP server's request for input ("elicitation") when it
 * forwards it as a permission request. The permission banner draws it with the elicitation
 * panel, and the composer steps aside while one is open, as it does for a question.
 */
export const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/** Display order of subscription/plan quota providers shown in the Token Usage modal. */
export const SUBSCRIPTION_PROVIDERS: readonly SubscriptionUsageProvider[] = ['antigravity', 'codex', 'zai'];

// ---------------------------

//----------------- QUICK SETTINGS PANEL ROWS ------------

/**
 * Class list for one row in the quick settings panel. Shared so plain rows and the clickable
 * toggle row (which appends `cursor-pointer`) stay visually identical.
 */
export const SETTING_ROW_CLASS =
  'flex items-center justify-between p-3 rounded-lg bg-muted/60 hover:bg-accent transition-colors border border-transparent hover:border-border';

// ---------------------------

//----------------- TERMINAL TIMING ------------

/**
 * Delay before the terminal is measured and fitted after it is attached. Gives the browser one
 * layout pass so the initial fit and the resize message sent to the backend use real dimensions.
 */
export const TERMINAL_INIT_DELAY_MS = 100;

// ---------------------------

//----------------- CODE EDITOR DISPLAY SETTINGS ------------

/**
 * The four localStorage keys the code-editor display settings used to live
 * under, kept only so `userSettings` can migrate an existing install onto the
 * stored `codeEditorSettings` preference. Nothing writes them any more.
 */
export const CODE_EDITOR_STORAGE_KEYS = {
  wordWrap: 'codeEditorWordWrap',
  showMinimap: 'codeEditorShowMinimap',
  lineNumbers: 'codeEditorLineNumbers',
  fontSize: 'codeEditorFontSize',
} as const;

/**
 * Values applied when a code-editor setting has never been written. These are
 * the editor's own historical defaults; the settings dialog used to carry its
 * own copy with a different fontSize, so merely opening it rewrote the user's
 * editor font.
 */
export const CODE_EDITOR_DEFAULTS = {
  wordWrap: false,
  showMinimap: true,
  lineNumbers: true,
  fontSize: '12',
} as const;


// ---------------------------

//----------------- PROVIDER TOOL SETTINGS STORAGE ------------

/** OpenCode chat modes used by the settings cards and composer before capability discovery. */
export const OPENCODE_PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan'] as const;

/** Antigravity chat modes used by the settings cards and composer before capability discovery. */
export const ANTIGRAVITY_PERMISSION_MODES = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'] as const;

/** Pi chat modes used by the settings cards and composer before capability discovery. */
export const PI_PERMISSION_MODES = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'] as const;

/**
 * Per-provider preference key holding that provider's tool-permission
 * settings, sent with every `chat.send`.
 *
 * `opencode` intentionally maps to its own key even though no settings UI
 * writes it yet: without the entry the lookup would fall through to Claude's
 * key and OpenCode sessions would silently inherit Claude's `skipPermissions`.
 */
export const PROVIDER_PERMISSION_PREFERENCE_KEYS: Partial<Record<LLMProvider, UserPreferenceKey>> = {
  claude: 'claudePermissions',
  cursor: 'cursorPermissions',
  codex: 'codexPermissions',
  opencode: 'opencodePermissions',
};

// ---------------------------

//----------------- HTML PREVIEW ------------

/** Both inline and new-tab previews must retain an opaque origin and cannot navigate the host. */
export const HTML_PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups';

// ---------------------------

//----------------- TEXT INPUT COMPOSITION ------------

/**
 * How long after an IME composition ends an Enter still belongs to it, in
 * milliseconds.
 *
 * An Enter that confirms an IME candidate must not also submit.
 * `event.isComposing` alone is not enough: Safari fires `compositionend`
 * BEFORE the confirming Enter's `keydown`, so the flag is already `false` when
 * the handler runs. Chrome and Firefox fire it after, which is why the naive
 * guard looks correct on those two. That Safari sequence is synchronous
 * (microseconds), while a person pressing Enter a second time takes at least
 * 100ms and never lands inside this window. Used by the chat composer and by
 * the deny-reason field of a permission prompt: compare it with the time since
 * the field's last `compositionend`.
 */
export const SAFARI_IME_RACE_WINDOW_MS = 30;

// ---------------------------

//----------------- KEYBOARD ESCAPE LAYERS ------------

/**
 * Matches an open layer that dismisses itself on Escape: a menu, a modal
 * dialog, or any overlay marked with `data-escape-layer`. Page-wide Escape
 * handlers (closing the code editor, stopping a running chat turn) check for it
 * with `document.querySelector` and step aside while one is open, so dismissing
 * the layer is all that Escape does.
 */
export const ESCAPE_LAYER_SELECTOR = '[data-escape-layer], [aria-modal="true"], [role="menu"]';

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Links installed manifest IDs to the settings resource shared by recommendation cards and tab labels. */
export const PLUGIN_TRANSLATION_KEYS = {
  'project-stats': 'starterPlugin',
  'web-terminal': 'terminalPlugin',
  'workspace-scheduled-prompts': 'scheduledPromptPlugin',
  'prism': 'prismCloudCLI',
  'session-manager': 'sessionManagerPlugin',
  'token-cost-calculator': 'tokenCostCalculatorPlugin',
  'task-queue': 'taskQueuePlugin',
  'claude-github-issue': 'githubIssuesBoardPlugin',
  'claude-usage': 'claudeUsagePlugin',
  'codex-usage': 'codexUsagePlugin',
  'glm-usage': 'glmUsagePlugin',
  'agent-monitor': 'agentMonitorPlugin',
} as const;
