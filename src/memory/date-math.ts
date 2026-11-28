// Date math is code, not memory search. "What day of the week is 12/6?" and "next Friday (what date is it?)" are
// answered from the calendar in the owner's time zone, and go into the reply's context as computed lines.
import { getTimezone } from '../config.js';
import { tzAbbrev } from '../lib/time.js';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Today's local date as a UTC-midnight Date (so day arithmetic never crosses a time zone). */
function todayLocal(now: Date, tz: string): Date {
  const [y, m, d] = now.toLocaleDateString('en-CA', { timeZone: tz }).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
const fmt = (d: Date) => d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

/** A month/day with no year means the next one on or after today (a past date this year means next year). */
function nextOccurrence(month: number, day: number, today: Date, year?: number): Date | null {
  const y = year ?? today.getUTCFullYear();
  let d = new Date(Date.UTC(y, month - 1, day));
  if (d.getUTCMonth() !== month - 1) return null;
  if (year == null && d < today) d = new Date(Date.UTC(y + 1, month - 1, day));
  return d;
}

/** The computed answer lines for a question, or [] when it asks no date math. */
export function dateMath(q: string, now = new Date(), tz = getTimezone()): string[] {
  const today = todayLocal(now, tz);
  const out: string[] = [];
  const s = q.toLowerCase();
  if (/\b(what|which)\s+day\b|\bday of the week\b|\bwhat date\b|\bwhich date\b/.test(s)) {
    // 12/6, 12/6/2026, Dec 6, December 6th
    for (const m of s.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
      const yr = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : undefined;
      const d = nextOccurrence(Number(m[1]), Number(m[2]), today, yr);
      if (d) out.push(`${m[0]} is ${fmt(d)}`);
    }
    for (const m of s.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/g)) {
      const d = nextOccurrence(MONTHS.indexOf(m[1]) + 1, Number(m[2]), today);
      if (d) out.push(`${m[0]} is ${fmt(d)}`);
    }
  }
  // next Friday / this Friday / coming Friday
  for (const m of s.matchAll(/\b(next|this|coming)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g)) {
    const want = DAYS.indexOf(m[2]);
    let ahead = (want - today.getUTCDay() + 7) % 7;
    if (m[1] === 'next' && ahead === 0) ahead = 7;
    const day = new Date(today.getTime() + ahead * 86_400_000);
    // "next Friday" said early in the week before is ambiguous: name both.
    if (m[1] === 'next' && ahead > 0 && ahead < 7) out.push(`next ${m[2]} is ${fmt(new Date(day.getTime() + 7 * 86_400_000))} (or ${fmt(day)} if you meant this one)`);
    else out.push(`${m[1]} ${m[2]} is ${fmt(day)}`);
  }
  if (out.length) out.unshift(`Today is ${fmt(today)} (${tzAbbrev(tz)}).`);
  return [...new Set(out)];
}
