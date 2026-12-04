/**
 * Time display helpers.
 *
 * Files store times as ISO-8601 in UTC (e.g. "2026-12-04T13:35:40.755Z"): unambiguous and stable.
 * Everything a person reads (file names, dates in the UI, copied logs) uses the browser's local time.
 */

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** "20261204-203540" in local time, for file names. */
export function fileStamp(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** "UTC+7", "UTC-3:30", "UTC" for the local offset at that moment. */
export function utcOffsetLabel(d: Date): string {
  const mins = -d.getTimezoneOffset();
  if (mins === 0) return 'UTC';
  const sign = mins > 0 ? '+' : '-';
  const h = Math.floor(Math.abs(mins) / 60);
  const m = Math.abs(mins) % 60;
  return `UTC${sign}${h}${m ? `:${pad(m)}` : ''}`;
}

/** "2026-12-04 20:35:40.755" in local time, for copied logs. */
export function localTimestamp(d: Date): string {
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

/** "2026-12-04 20:35" (local) from a stored ISO time; falls back to the raw text if it doesn't parse. */
export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
