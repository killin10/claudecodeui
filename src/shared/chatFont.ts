import { MAX_CHAT_FONT_LENGTH } from '@/shared/constants';
import { toChatFontFamilyCss } from '@/shared/utils';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The font of chat messages, chosen in Settings.
 *
 * Shared because two modules use it: the settings dialog writes the preference
 * and the chat applies it. The preference keeps the text as the user typed it;
 * it only becomes CSS here, so nothing typed into the field can reach a style
 * as anything but a list of font names.
 */

/** The CSS variable the `font-chat` utility reads (tailwind.config.js). */
const CHAT_FONT_VARIABLE = '--chat-font-family';

/** The stored chat font text; empty when the user never chose one. Used by the settings row, the chat and its HTML export. */
export function readChatFontFamily(): string {
  const stored = readUserPreference<unknown>('chatFontFamily', '');
  return typeof stored === 'string' ? stored.slice(0, MAX_CHAT_FONT_LENGTH) : '';
}

/** Stores the chat font text as typed. Called by the settings row on every edit. */
export function writeChatFontFamily(typed: string): void {
  writeUserPreference('chatFontFamily', typed.slice(0, MAX_CHAT_FONT_LENGTH));
}

/**
 * Puts the stored chat font on the page, or takes it off again so the default
 * returns. Called by useChatFontFamily whenever the preferences change.
 */
export function applyChatFontFamily(): void {
  const fontFamily = toChatFontFamilyCss(readChatFontFamily());
  if (fontFamily) {
    document.documentElement.style.setProperty(CHAT_FONT_VARIABLE, fontFamily);
  } else {
    document.documentElement.style.removeProperty(CHAT_FONT_VARIABLE);
  }
}
