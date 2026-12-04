import { describe, expect, it } from 'vitest';
import { fileStamp, formatWhen, localTimestamp, utcOffsetLabel } from './time';

// The user's real case: a backup made at 20:35 local (UTC+7) was stored and named as 13:35.
const iso = '2026-12-04T13:35:40.755Z';

describe('local time display', () => {
  it('uses local time, whatever the machine timezone is', () => {
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, '0');
    expect(fileStamp(d)).toBe(`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`);
    expect(formatWhen(iso)).toBe(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`);
    expect(localTimestamp(d)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
  });

  it('keeps unparseable text as-is', () => {
    expect(formatWhen('not a date')).toBe('not a date');
  });

  it('labels the UTC offset', () => {
    const d = new Date(iso);
    const mins = -d.getTimezoneOffset();
    if (mins === 0) expect(utcOffsetLabel(d)).toBe('UTC');
    else expect(utcOffsetLabel(d)).toMatch(/^UTC[+-]\d{1,2}(:\d\d)?$/);
    if (mins === 420) expect(utcOffsetLabel(d)).toBe('UTC+7'); // the user's zone
  });
});
