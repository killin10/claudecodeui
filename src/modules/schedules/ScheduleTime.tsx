import { useTranslation } from 'react-i18next';

function formatScheduleTime(value: string, language: string, timezone: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return date.toLocaleString(language, {
      timeZone: timezone,
      dateStyle: 'medium',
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
export function ScheduleTime({ value, timezone }: { value: string; timezone: string }) {
  const { i18n } = useTranslation('common');
  return (
    <time dateTime={value} className="tabular-nums">
      {formatScheduleTime(value, i18n.language, timezone)}
    </time>
  );
}
