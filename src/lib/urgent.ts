// Urgent tasks: something due within hours today (a show, a pickup, a cutoff). An errand
// whose calls loop in a menu and retry next week, or a job that waits silently, leaves the
// owner doing it by hand at the last minute. So:
//   1. Due within hours today is urgent, and the first reply says so.
//   2. A failed first attempt hands the owner the fastest manual route at once (the number,
//      the menu path the call took, the form in their email), alongside any retry.
//   3. It never waits silently: when the assistant can't act now (the browser is busy with
//      another job), the owner hears within a minute, with the manual route.

import { localOffset, localYmd, tzAbbrev } from './time.js';
import { getTimezone } from '../config.js';

/** Urgent: the deadline is today and within this many hours. */
export const URGENT_WITHIN_H = 12;

export function isUrgent(deadline: Date | null, now = new Date()): boolean {
  if (!deadline) return false;
  const left = deadline.getTime() - now.getTime();
  return left > 0 && left <= URGENT_WITHIN_H * 3_600_000 && localYmd(deadline) === localYmd(now);
}

const fmtTime = (d: Date) => d.toLocaleTimeString('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: '2-digit' });
/** "⏰ Urgent: due today at 1:10 PM (3h 26m from now)." */
export function urgentLine(deadline: Date, now = new Date()): string {
  const m = Math.max(0, Math.round((deadline.getTime() - now.getTime()) / 60_000));
  return `⏰ Urgent: due today at ${fmtTime(deadline)} (${m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`} from now).`;
}

/** The keys a call pressed, from its menu log ("Pressed 2 (existing customer)") → "2, then 2, then 0". */
export function menuPath(menuLog: string[] = []): string {
  return menuLog.map((l) => l.match(/^Pressed ([0-9*#]+)/)?.[1]).filter(Boolean).join(', then ');
}

/**
 * The fastest way to do it by hand right now: call the number (with the menu path the
 * assistant took), and the form route when the goal or the call mentions one.
 */
export function manualRoute(o: { name: string; phone: string; menuLog?: string[]; said?: string; goal?: string }): string {
  const path = menuPath(o.menuLog);
  const form = /\bform\b|confirmation email|support\.\w+\.com|online/i.test(`${o.said ?? ''} ${o.goal ?? ''}`);
  return [
    `Fastest by hand: call ${o.name} at ${o.phone}${path ? ` (the menu I took: ${path}; say "representative" or press 0 when it loops)` : ''}.`,
    form ? 'Or use the form link in your confirmation email (they pointed to it on the call).' : '',
  ].filter(Boolean).join(' ');
}

/** A local wall-clock time on a local day (YYYY-MM-DD) → Date, DST-aware. */
export function localAt(ymd: string, hour: number, minute: number): Date {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return new Date(`${ymd}T${hh}:${mm}:00${localOffset(new Date(`${ymd}T12:00:00Z`))}`);
}

/** "today … 1:10 PM" in a job's own words → that time today (local), else null. For web jobs, which carry no deadline. */
export function todayAtFromText(text: string, now = new Date()): Date | null {
  if (!/\b(today|tonight|this (afternoon|evening|morning))\b/i.test(text)) return null;
  const m = text.match(/\b(\d{1,2})(?::(\d\d))?\s*(am|pm)\b/i);
  if (!m) return null;
  const h = Number(m[1]) % 12 + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  return localAt(localYmd(now), h, Number(m[2] ?? 0));
}

/** The manual route for a web job: the page to do it on yourself. */
export function webManualRoute(text: string): string {
  const url = text.match(/https?:\/\/[^\s)"'<>]+/)?.[0];
  return url ? `Fastest by hand: do it yourself at ${url}.` : 'Fastest by hand: do it yourself on the site now.';
}

/** The urgent-asks rule for the owner's chat: the same 12-hour window as errands. */
export function urgentRule(now = new Date()): string {
  const t = now.toLocaleString('en-US', { timeZone: getTimezone(), weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return `URGENT ASKS (now ${t} ${tzAbbrev()}): if what the owner asks is due today within ${URGENT_WITHIN_H} hours (a show, a pickup, an appointment, a cutoff), your first reply starts with "Urgent: due today at <time>." and goes for the fastest route. If a first try fails or you can't act right now, give the manual route in the same reply (the number and the menu path that reaches a person, the form or link), alongside any retry.`;
}
