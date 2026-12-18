import { describe, expect, it } from 'vitest';

import { formatDateTime24, formatTime24 } from '@/shared/utils';

describe.each(['en-US', 'zh-CN'])('24-hour display in %s', (locale) => {
  it.each(['00:05', '14:35'])('renders %s without day periods or hour 24', (clock) => {
    const date = new Date(`2026-01-01T${clock}:00Z`);
    const timeZone = 'UTC';
    expect(formatTime24(date, locale, { timeZone, hour: '2-digit', minute: '2-digit' })).toBe(clock);
    expect(formatTime24(new Date(`2026-01-01T${clock}:00`), locale)).toBe(clock);
    const label = formatDateTime24(date, locale, { timeZone, dateStyle: 'short', timeStyle: 'short' });
    expect(label).toContain(clock);
    expect(label).not.toMatch(/AM|PM|上午|下午|24:/i);
    expect(formatDateTime24(date, locale, { timeZone })).toMatch(new RegExp(clock + ':00$'));
  });

  it('honors the time zone but not conflicting clock preferences', () => {
    const date = new Date('2026-01-01T16:05:00Z');
    expect(formatTime24(date, locale, {
      timeZone: 'Asia/Shanghai', hour12: true, hourCycle: 'h24', timeStyle: 'short',
    })).toBe('00:05');
  });

  it('uses the local zone for an invalid zone and a placeholder for invalid dates', () => {
    const date = new Date(2026, 0, 1, 14, 35);
    expect(formatDateTime24(date, locale, { timeZone: 'Invalid/Zone' })).toMatch(/14:35:00$/);
    expect(formatTime24(new Date(NaN), locale)).toBe('—');
    expect(formatDateTime24(new Date(NaN), locale)).toBe('—');
  });
});
