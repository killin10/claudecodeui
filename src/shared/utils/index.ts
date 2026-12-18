//----------------- LOCALIZED CLOCKS ------------

function format24(
  date: Date,
  method: 'toLocaleTimeString' | 'toLocaleString',
  locale?: string,
  options: Intl.DateTimeFormatOptions = {},
): string {
  if (Number.isNaN(date.getTime())) return '—';

  // ECMA-402 gives hour12 precedence over hourCycle, even when it is false.
  const { hour12: _hour12, ...rest } = options;
  const format: Intl.DateTimeFormatOptions = { ...rest, hourCycle: 'h23' };
  try {
    return date[method](locale, format);
  } catch (error) {
    if (!(error instanceof RangeError) || format.timeZone === undefined) throw error;
    // A saved time zone may be unknown to this browser. Use its local zone instead.
    delete format.timeZone;
    return date[method](locale, format);
  }
}

/** Display a local clock from 00:00 to 23:59, with optional custom precision. */
export function formatTime24(
  date: Date,
  locale?: string,
  options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' },
): string {
  return format24(date, 'toLocaleTimeString', locale, options);
}

/** Display a localized date and 00–23 time, retaining seconds unless a style is specified. */
export function formatDateTime24(date: Date, locale?: string, options?: Intl.DateTimeFormatOptions): string {
  return format24(date, 'toLocaleString', locale, options);
}
