import { userPreferencesDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';

import { rozLocales, type RozTextKey } from '../../../shared/i18n/roz/index.js';

/** Generates localized roz system text using the owner's saved CloudCLI language. */
export function rozStrings(owner?: number) {
  const language = owner === undefined ? undefined : userPreferencesDb.getPreferences(owner).userLanguage;
  return typeof language === 'string' && Object.hasOwn(rozLocales, language)
    ? rozLocales[language as keyof typeof rozLocales]
    : rozLocales.en;
}

/** Carries validation and result errors to the HTTP or worker boundary, where the owner is known. */
export class RozError extends AppError {
  constructor(
    private readonly key: RozTextKey,
    statusCode = 400,
    private readonly field?: { name: string; max: number },
  ) {
    super(rozLocales.en[key], { statusCode, code: 'ROZ_' + statusCode });
    this.message = this.messageFor();
  }

  messageFor(owner?: number): string {
    const strings = rozStrings(owner);
    if (!this.field) return strings[this.key];
    const name = this.field.name;
    const label = Object.hasOwn(strings, name) ? strings[name as RozTextKey] : name;
    return strings[this.key].replace('{{field}}', label).replace('{{max}}', String(this.field.max));
  }
}
