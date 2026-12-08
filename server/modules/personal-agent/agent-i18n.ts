import { userPreferencesDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';

import { assistantLocales, type AssistantTextKey } from '../../../shared/i18n/personal-agent/index.js';

/** Generates localized personal-agent system text using the owner's saved CloudCLI language. */
export function assistantStrings(owner?: number) {
  const language = owner === undefined ? undefined : userPreferencesDb.getPreferences(owner).userLanguage;
  return typeof language === 'string' && Object.hasOwn(assistantLocales, language)
    ? assistantLocales[language as keyof typeof assistantLocales]
    : assistantLocales.en;
}

/** Carries validation and result errors to the HTTP or worker boundary, where the owner is known. */
export class AssistantError extends AppError {
  constructor(
    private readonly key: AssistantTextKey,
    statusCode = 400,
    private readonly field?: { name: string; max: number },
  ) {
    super(assistantLocales.en[key], { statusCode, code: 'AGENT_' + statusCode });
    this.message = this.messageFor();
  }

  messageFor(owner?: number): string {
    const strings = assistantStrings(owner);
    if (!this.field) return strings[this.key];
    const name = this.field.name;
    const label = Object.hasOwn(strings, name) ? strings[name as AssistantTextKey] : name;
    return strings[this.key].replace('{{field}}', label).replace('{{max}}', String(this.field.max));
  }
}
