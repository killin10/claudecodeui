import { useTranslation } from 'react-i18next';

function formatScheduleTime(value: string, language: string, timezone: string, compact: boolean): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return date.toLocaleString(language, {
      timeZone: timezone,
      dateStyle: compact ? 'short' : 'medium',
      timeStyle: 'short',
      hourCycle: 'h23',
    });
  } catch {
    return date.toLocaleString(language, {
      dateStyle: 'medium',
      timeStyle: 'short',
      hourCycle: 'h23',
    });
  }
}

/** Schedule cards, history and previews share explicit 00–23 hour formatting. */
export function ScheduleTime({ value, timezone, compact = false }: { value: string; timezone: string; compact?: boolean }) {
  const { i18n } = useTranslation('common');
  return (
    <time dateTime={value} className="tabular-nums">
      {formatScheduleTime(value, i18n.language, timezone, compact)}
    </time>
  );
}
