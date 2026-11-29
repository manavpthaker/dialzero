// Local-clock helpers for the day plan (src/day-fit.ts, src/day-shape.ts, src/clash-fix.ts): the owner's own
// timezone (getTimezone()), never a fixed one. Pure apart from reading the timezone.
import { getTimezone } from '../config.js';

export const MIN = 60_000;
export const DAY = 86_400_000;

export interface LocalParts { ymd: string; h: number; m: number; dow: number }

/** The local date, hour, minute and weekday (0 = Sunday) of a moment. */
export function partsAt(ms: number, timeZone: string = getTimezone()): LocalParts {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  return { ymd, h: Number(p.hour) % 24, m: Number(p.minute), dow: new Date(`${ymd}T12:00:00Z`).getUTCDay() };
}

/** How far local time is behind UTC at this moment, in minutes. */
function offsetMin(ms: number): number {
  const p = partsAt(ms);
  const asUtc = Date.parse(`${p.ymd}T${String(p.h).padStart(2, '0')}:${String(p.m).padStart(2, '0')}:00Z`);
  return Math.round((Math.floor(ms / MIN) * MIN - asUtc) / MIN);
}

/** The moment `min` minutes after local midnight on `ymd` (summer or winter time). */
export function localAt(ymd: string, min: number): number {
  const guess = Date.parse(`${ymd}T00:00:00Z`) + min * MIN;
  let ms = guess + offsetMin(guess) * MIN;
  const again = guess + offsetMin(ms) * MIN;
  if (again !== ms) ms = again;
  return ms;
}

export const ymdOf = (ms: number) => partsAt(ms).ymd;
export const dowOf = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
export const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const iso = (ms: number) => new Date(ms).toISOString();
export const ceil5 = (ms: number) => Math.ceil(ms / (5 * MIN)) * 5 * MIN;

/** "2:15 PM". */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: '2-digit' });

/** "45 min", "2 h", "1 h 30 min". */
export const hm = (min: number) => {
  const m = Math.max(0, Math.round(min));
  return m < 60 ? `${m} min` : m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** "Thu, Nov 28". */
export const dayName = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "2:15 PM today", "9:00 AM tomorrow", "Mon 8:00 PM". */
export function whenLine(ms: number, nowMs: number): string {
  const d = ymdOf(ms), today = ymdOf(nowMs);
  if (d === today) return `${clock(ms)} today`;
  if (d === addDays(today, 1)) return `${clock(ms)} tomorrow`;
  return `${new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${clock(ms)}`;
}

/** "9:30" / "21:00" / "9:30 pm" → minutes after midnight. */
export function parseClock(s: string): number | undefined {
  const x = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/i.exec(s);
  if (!x) return undefined;
  let h = Number(x[1]);
  const m = Number(x[2] ?? 0);
  const ap = x[3]?.toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 24 || m > 59) return undefined;
  return h * 60 + m;
}

/** "9:00-17:00" → [540, 1020]; "none" or blank → null. */
export function parseSpan(s: string | undefined): [number, number] | null {
  if (!s || /^\s*(none|off|no)\s*$/i.test(s)) return null;
  const [a, b] = s.split(/[-–]/);
  const x = parseClock(a ?? ''), y = parseClock(b ?? '');
  return x != null && y != null && y > x ? [x, y] : null;
}

/** "9:30-12:00, 14:00-17:00" → spans (bad ones dropped). */
export function parseSpans(s: string | undefined): Array<[number, number]> {
  if (!s) return [];
  return s.split(',').map((x) => parseSpan(x)).filter((x): x is [number, number] => !!x);
}
