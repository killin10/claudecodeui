import { clsx } from 'clsx';
import type { ClassValue } from 'clsx';
import type { i18n as I18n } from 'i18next';
import type { Nodes, Root } from 'mdast';
import { defaultUrlTransform } from 'react-markdown';
import { twMerge } from 'tailwind-merge';

import { rozReplyBody, type RozMessageReply } from '@shared/roz';
import { CLI_DEFAULT_SENTINEL_LABELS, CLI_DEFAULT_SENTINELS, PLUGIN_TRANSLATION_KEYS } from '@/shared/constants';
import type { ChatMessage, LLMProvider, Plugin, Project, ProjectSession, QuickSettingsTab, SlashCommand, WorkspaceFilePanel } from '@/shared/types';

//----------------- TAB-LOCAL WORKSPACE MEMORY ------------

/** Keep the last 50 selections across route unmounts. Storage is only a reload backup. */
export function createSessionLru<T>(storageKey: string, parse: (value: T) => T | undefined) {
  // Insertion order tracks recency even when the browser refuses storage access.
  const entries = new Map<string, T>();
  const limit = 50;
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(stored)) {
      for (const pair of stored.slice(-limit)) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1]) continue;
        const value = parse(pair[1]);
        if (value !== undefined) entries.set(pair[0], value);
      }
    }
  } catch {
    // Disabled storage and malformed JSON are both a cold start.
  }

  function persist() {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify([...entries]));
    } catch {
      // A failed update must not resurrect a stale selection on reload.
      try { sessionStorage.removeItem(storageKey); } catch { /* memory only */ }
    }
  }

  function touch(key: string, value: T) {
    entries.delete(key);
    entries.set(key, value);
    if (entries.size > limit) entries.delete(entries.keys().next().value!);
    persist();
  }

  return {
    get(key: string) {
      const value = entries.get(key);
      if (value !== undefined) touch(key, value);
      return value;
    },
    set(key: string, value: T) {
      const parsed = parse(value);
      if (parsed !== undefined) touch(key, parsed);
    },
    delete(key: string) {
      if (entries.delete(key)) persist();
    },
  };
}

/** Whitelist file metadata on both hydration and save. */
export function parseWorkspaceFile(panel: WorkspaceFilePanel): WorkspaceFilePanel | undefined {
  if (panel.kind !== 'file') return undefined;
  const { path, projectId, line, editorWidth, editorExpanded } = panel;
  if (typeof path === 'string' && path.trim() && typeof projectId === 'string' && projectId
    && (line === null || (Number.isSafeInteger(line) && line > 0))
    && Number.isFinite(editorWidth) && editorWidth > 0 && typeof editorExpanded === 'boolean') {
    return { kind: 'file', path, projectId, line, editorWidth, editorExpanded };
  }
}

// ---------------------------

//----------------- MARKDOWN LINKS AND FENCES ------------

// react-markdown's defaultUrlTransform strips any URI whose scheme is not
// http(s)/mailto/irc(s)/xmpp — which drops `file://...` links (and
// root-level `filename.ext:12` refs, where the filename before `:` looks like
// a scheme). Preserve local file references while keeping dangerous schemes
// like `javascript:` or `vbscript:` blocked.
export const markdownUrlTransform = (url: string): string => {
  const safe = defaultUrlTransform(url);
  if (safe) {
    return safe;
  }
  const trimmed = url.trim();
  if (
    /^file:\/\//i.test(trimmed)
    || /^[a-z]:[\\/]/i.test(trimmed)
    || /^[^:/?#\s]+\.[a-z0-9]+:\d+(?::\d+)?$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return '';
};

/** Match only complete react-markdown language classes, not names like diff-example. */
export function isDiffFence(className?: string): boolean {
  return /(?:^|\s)language-(?:diff|patch)(?:\s|$)/i.test(className ?? '');
}

/** CommonMark accepts EOF as a fence end. Keep partial diagram fences as code until the delimiter arrives. */
export const remarkDiagramFences = () => (tree: Root, file: { toString(): string }) => {
  const source = file.toString();
  if (!/mermaid|svg/i.test(source)) return;
  const visit = (node: Nodes) => {
    if (node.type === 'code' && node.position && /^(svg|mermaid)$/i.test(node.lang ?? '')) {
      const block = source.slice(node.position.start.offset, node.position.end.offset);
      const opening = /^[~`]+/.exec(block)?.[0];
      const closing = /\n[> \t]*([~`]+)[ \t]*$/.exec(block)?.[1];
      if (opening && !closing?.startsWith(opening)) node.lang = null;
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  };
  visit(tree);
};

// ---------------------------

//----------------- CHAT FONT CSS ------------

/** Names CSS gives a meaning to only while they are left unquoted. */
const UNQUOTED_FONT_NAMES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif',
  'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', '-apple-system', 'blinkmacsystemfont',
]);

/**
 * Turns what the user typed ("Microsoft YaHei, sans-serif") into a CSS
 * font-family list, or an empty string when nothing usable was typed.
 *
 * Used by applyChatFontFamily and by the chat's HTML export, which writes it
 * into the exported file.
 */
export function toChatFontFamilyCss(typed: string): string {
  return typed
    .split(',')
    .map((name) => name.replace(/["'\\;{}<>()]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((name) => (UNQUOTED_FONT_NAMES.has(name.toLowerCase()) ? name : `"${name}"`))
    .join(', ');
}

// ---------------------------

//----------------- CHAT TRANSCRIPT ------------

/** A /btw question is displayed as a user row but does not end the main reply. */
export function isChatTurnStart(row: ChatMessage): boolean {
  return row.type === 'user' && !row.sideQuestion;
}

/** Compare transcript and host times without treating an unknown time as the epoch. */
export function readTimestampMs(value: unknown): number | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Keys for both independently projected search results and lazy DOM rows.
 * Count duplicate ids from the tail, so clipping older history can't renumber
 * the visible slice. Host events are added only to the rendered timeline.
 */
export function transcriptRowKeys(messages: ChatMessage[]): string[] {
  const keys = new Array<string>(messages.length);
  const counts = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.hostEvent) continue;
    const role = message.isThinking ? 'thinking' : message.isToolUse ? 'tool'
      : message.isTaskNotification ? 'notification' : message.type;
    // Each key is a single selector-safe token; folded groups expose all their tokens.
    const id = message.id ?? message.toolId ?? message.timestamp;
    const base = `${encodeURIComponent(role)}:${encodeURIComponent(String(id))}`;
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    keys[i] = occurrence ? `${occurrence}:${base}` : base;
  }
  return keys;
}

/** A folded tool has no row of its own. Match its actual group, never a timestamp neighbour. */
export function findRenderedMessageElement(container: HTMLElement, key: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-message-key~="${key}"]`);
}

/** Reduce Markdown source and rendered selections to comparable letters and digits. */
export const toQuoteMatchText = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Find the innermost block at the start of a match, even across inline markup or paragraphs. */
function quotedBlock(row: HTMLElement, quote: string): HTMLElement | null {
  const body = row.querySelector('[data-quote-body], .prose');
  const needle = toQuoteMatchText(quote);
  if (!body || !needle) return null;

  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const runs: { end: number; node: Node }[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('button, [aria-hidden="true"], [data-quote-ignore]')) continue;
    const part = toQuoteMatchText(node.textContent ?? '');
    if (!part) continue;
    text += part;
    runs.push({ end: text.length, node });
  }

  let start = text.indexOf(needle);
  // A selection can extend into another message. Prefer its first matching line.
  if (start < 0) {
    for (const line of quote.split('\n')) {
      const fragment = toQuoteMatchText(line);
      if (!fragment) continue;
      start = text.indexOf(fragment);
      if (start >= 0) break;
    }
  }
  if (start < 0) return null;
  const first = runs.find(run => run.end > start);
  return first?.node.parentElement?.closest<HTMLElement>('[data-quote-paragraph], p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, tr') ?? null;
}

/** Center and flash a search hit or the quoted passage inside a mounted reply or host card. */
export function highlightTranscriptTarget(row: HTMLElement, quote?: string, behavior: ScrollBehavior = 'smooth'): void {
  const target = (quote && quotedBlock(row, quote)) || row;
  target.scrollIntoView({ block: 'center', behavior });
  target.classList.add('search-highlight-flash');
  setTimeout(() => target.classList.remove('search-highlight-flash'), 4000);
}

/** Share an author across consecutive rows of the same type, never across notices or side questions. */
export function isGroupedChatMessage(message: ChatMessage, previous: ChatMessage | null): boolean {
  if (!previous || previous.type !== message.type || message.sideQuestion || previous.sideQuestion
    || previous.compact || previous.contextCleared || previous.isTaskNotification) {
    return false;
  }
  return message.type === 'assistant' || message.type === 'user' || message.type === 'tool' || message.type === 'error';
}

// ---------------------------

//----------------- ROZ REPLY REFERENCES ------------

/** Identify the same assistant part for manual and inline Roz replies. */
export function createRozMessageReply(session: string, message: ChatMessage, body = message.content ?? ''): RozMessageReply {
  return {
    session, body: rozReplyBody(body), time: new Date(message.timestamp).getTime(),
    ...(message.hostEvent ? { entryId: Number(message.hostEvent.id) }
      : typeof message.id === 'string' && { nativeId: message.id }),
  };
}

/** Match a leading task link or event anchor, including legacy assistant URLs. */
const ROZ_REPLY_PREFIX_PATTERN = /^\[[^\n]*?\]\(\/(roz|assistant)(?:#\1-event-\d+|\/tasks\/[^)\s]+)\)\s*/;

/** Remove just the trusted leading Roz task destination, not links in the body. */
export function stripRozReplyPrefix(value: string): string {
  return value.replace(ROZ_REPLY_PREFIX_PATTERN, '');
}

/** Shared by RozPage's reply button and selection actions; keep blockquotes on their own line. */
export function applyRozReplyPrefix(value: string, prefix: string): string {
  const body = stripRozReplyPrefix(value);
  return body.startsWith('>') ? `${prefix.trimEnd()}\n\n${body}` : prefix + body;
}

// ---------------------------

//----------------- ROZ WAIT-ONCE ------------

/** List and detail extend the current deadline. After expiry, the new window starts on click. */
export function extendedWaitDeadline(deadline = 0): string {
  return new Date(Math.max(deadline, Date.now()) + 2 * 3600000).toISOString();
}

// ---------------------------

//----------------- DEPLOYMENT MODE ------------

/** Selects hosted or self-hosted features for this build. */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- REQUEST IDEMPOTENCY ------------

/** Roz uses a 128-bit request token that also works on HTTP origins.
 * Call once per operation and retain it when retrying an uncertain response.
 */
export function createClientToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI UI';

/** Exclude the server's id fallback when using a conversation row to select a session. */
export const getConversationSummary = (sessionId: string, sessionTitle?: string): string => {
  const title = sessionTitle?.trim();
  return title && title !== sessionId ? title : '';
};

/**
 * Reads a session's own name: the persisted `summary` (the custom name the sessions API
 * returns for every provider, Cursor included), else the `name` a Cursor session object
 * may carry locally, else ''. Used by `getSessionTitle` and by the spoken session name,
 * which says nothing in place of a placeholder.
 */
export const getSessionOwnName = (session: ProjectSession): string =>
  session.summary?.trim() || session.name?.trim() || '';

/**
 * Resolves the human-readable label for a session: its own name (`getSessionOwnName`),
 * else the provider's placeholder. Reads the same fields in the same order as the
 * sidebar row, so the header, document title and sidebar never disagree about a
 * session's name.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  const title = getSessionOwnName(session);
  if (session.__provider === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

/** Canonical localStorage key for a provider's last-selected model, shared by chat and git-panel. */
export const getProviderModelStorageKey = (provider: LLMProvider): string => `${provider}-model`;

// ---------------------------

//----------------- CLI DEFAULT MODEL SENTINELS ------------

/**
 * Reports whether `model` is an internal CLI-default sentinel (`acp-default` or `pi-default`).
 * Use before rendering model labels, filtering pickers, or comparing saved execution defaults
 * so raw sentinel identifiers never leak into user-facing UI.
 */
export const isCliDefaultSentinel = (model: string | null | undefined): boolean => (
  typeof model === 'string' && CLI_DEFAULT_SENTINELS.has(model.trim())
);

/**
 * Returns the friendly fallback label for a CLI-default sentinel (`acp-default` →
 * `Antigravity CLI default`, `pi-default` → `Pi CLI default`), or `undefined` when
 * `model` is not a known sentinel.
 */
export const getCliDefaultModelLabel = (model: string | null | undefined): string | undefined => {
  if (typeof model !== 'string') {
    return undefined;
  }
  return CLI_DEFAULT_SENTINEL_LABELS[model.trim()];
};

/**
 * Reports whether a model catalog option represents a provider's CLI-managed default,
 * preferring the declarative `isCliDefault` flag and falling back to legacy sentinel
 * IDs (`acp-default`, `pi-default`).
 */
export const isCliDefaultOption = (
  option: { value: string; isCliDefault?: boolean } | null | undefined,
): boolean => Boolean(option?.isCliDefault) || isCliDefaultSentinel(option?.value);

/**
 * Resolves a user-facing label for a model ID: matching catalog option label first,
 * then canonical CLI-default sentinel label, then the raw model ID (or `''` when absent).
 */
export const formatModelDisplayLabel = (
  model: string | null | undefined,
  options?: readonly { value: string; label?: string; isCliDefault?: boolean }[],
): string => {
  if (!model) {
    return '';
  }
  const matched = options?.find((option) => option.value === model);
  return matched?.label || getCliDefaultModelLabel(model) || model;
};

// ---------------------------

//----------------- SLASH COMMANDS ------------

/**
 * Whether a slash command is a provider skill (as opposed to a built-in or a
 * custom `.md` command). Skills are mapped with `type: 'skill'`; the metadata
 * check catches entries that only carry the skill marker there. Used wherever
 * commands are grouped or executed differently by kind.
 */
export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

/** Used by chat command selection and submission: native invocations and skills travel through the provider runtime. */
export const isProviderCommand = (command: SlashCommand): boolean =>
  isSkillCommand(command) || command.type === 'native';

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** DOM id of a quick settings tab button; pairs with `getQuickSettingsTabPanelId` for aria-controls / aria-labelledby. */
export const getQuickSettingsTabId = (tab: QuickSettingsTab): string => `quick-settings-tab-${tab}`;

/** DOM id of the tabpanel a quick settings tab controls; pairs with `getQuickSettingsTabId`. */
export const getQuickSettingsTabPanelId = (tab: QuickSettingsTab): string => `quick-settings-tabpanel-${tab}`;

// ---------------------------

//----------------- LOCALIZED CLOCKS ------------

export { formatDateTime24, formatTime24 } from '@/shared/utils/index';

// ---------------------------

//----------------- SESSION ACTIVITY ------------

/** SQLite CURRENT_TIMESTAMP has no zone suffix but represents UTC, just like ISO Z activity times. */
export function parseSessionActivity(value: string | null | undefined): number {
  if (!value) return 0;
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value);
  return Date.parse(sqlite ? `${value.replace(' ', 'T')}Z` : value);
}

/**
 * Used by sidebar and project-workspace to replace a loaded prefix from page zero.
 * Re-reading the prefix avoids gaps from using a locally mutated list length as
 * an offset. Each HTTP request respects the existing 100-row endpoint limit.
 * Failure propagates so callers retain the last complete view.
 */
export async function fetchSessionListPrefix<T>(
  count: number,
  load: (limit: number, offset: number) => Promise<{ items: T[]; total: number }>,
  revision: () => number = () => 0,
): Promise<{ items: T[]; total: number }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const started = revision();
    const items: T[] = [];
    let total = 0;
    do {
      const limit = Math.min(100, Math.max(1, count - items.length));
      const page = await load(limit, items.length);
      items.push(...page.items);
      total = page.total;
      if (page.items.length < limit) break;
    } while (items.length < count && items.length < total);
    if (started === revision()) return { items, total };
  }
  throw new Error('Session list kept changing during pagination; retry the snapshot');
}

// ---------------------------

//----------------- URL SAFETY ------------

/**
 * Parses a URL string and returns its normalized href only when the protocol is
 * `http:` or `https:`. Used by interactive chat panels before rendering external links.
 */
export function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Resolves the settings card text and workspace tab label from the same plugin translation. */
export function getLocalizedPluginText(
  plugin: Pick<Plugin, 'name' | 'displayName' | 'description'>,
  i18n: Pick<I18n, 'resolvedLanguage' | 'language' | 'getFixedT'>,
) {
  const { displayName, description } = plugin;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  if (locale === 'en' || !Object.prototype.hasOwnProperty.call(PLUGIN_TRANSLATION_KEYS, plugin.name)) {
    return { name: displayName, description };
  }

  const translationKey = PLUGIN_TRANSLATION_KEYS[plugin.name as keyof typeof PLUGIN_TRANSLATION_KEYS];
  const t = i18n.getFixedT(locale, 'settings', `pluginSettings.${translationKey}`);
  return {
    name: t('name', { defaultValue: displayName, fallbackLng: false }),
    description: t('description', { defaultValue: description, fallbackLng: false }),
  };
}
