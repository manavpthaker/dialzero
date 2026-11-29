// Moves on the owner's day, by text. What kind of thing a row is decides how the plan treats it:
//
//   task     → done · later (a date) · not mine · drop it         (the existing task and item tools)
//   fill     → a form, a sign-up, "confirm you're joining", an enrollment
//   waiting  → "check Sam sent…": waiting on someone, never a block of the owner's time
//   meeting  → not for me (hides that date, or every date of a series, from the plan and the clash lines)
//
// "Not for me" only hides the event from the assistant's day plan and clash lines (agenda_hides). It never declines
// the invite and never changes the calendar. Declining or writing to the organizer goes through the approval gate
// like any other message. Later takes tonight, tomorrow, weekend, nextweek or a day (YYYY-MM-DD); three laters on
// one task and the reply asks whether it's still wanted.

import { createHash } from 'node:crypto';
import db, { getMemory, setMemory } from './db.js';
import { addDays, dowOf, localAt, ymdOf } from './lib/day-clock.js';

export type MoveKind = 'task' | 'fill' | 'waiting' | 'meeting';

/** "Work: …", "Home: …": the area in front of a task's words. */
const lead = (title: string) => title.replace(/^\s*[A-Z][\w&'’ ]{0,30}:\s+/, '').trim();

/** The one rule for "something to fill in": a task that starts with one of these. */
export function isFill(title: string): boolean {
  return /^(?:confirm (?:you(?:'|’)re|you are) joining|fill\b|sign up\b|sign-up\b|rsvp\b|(?:re-?)?enroll)/i.test(lead(title));
}

/** "check Sam sent the slides" → "Sam": who the owner is waiting on, from the words. Null when it isn't that shape. */
export function waitingFromTitle(title: string): string | null {
  const m = /^check (?!whether\b|if\b|that\b|how\b|what\b|which\b|on\b|in\b)(.{1,60}?) (?:sent|shared|added|forwarded|delivered|resent|got|raised|messaged|put|found|set up|came|emailed|replied|returned|uploaded|posted|fixed|booked|confirmed|signed|finished|followed up|answered|approved|moved|made)\b/i.exec(lead(title));
  if (!m) return null;
  const who = m[1].replace(/['’]s\b.*$/, '').trim();
  // "check the report came around": waiting, but on no one named.
  return /^the\b/i.test(who) ? 'them' : who;
}

/** What kind of row a task is. */
export function taskKind(t: { title: string; assignee?: string | null }): Exclude<MoveKind, 'meeting'> {
  if (isFill(t.title)) return 'fill';
  if (waitingFromTitle(t.title)) return 'waiting';
  if (t.assignee && !['owner', 'assistant'].includes(t.assignee)) return 'waiting';
  return 'task';
}

/** Who a waiting task is on. */
export function waitingWho(t: { title: string; assignee?: string | null }): string {
  return waitingFromTitle(t.title) || (t.assignee && !['owner', 'assistant'].includes(t.assignee) ? t.assignee : 'them');
}

// ── Later ▸ ─────────────────────────────────────────────────────────────────

const EVENING_MIN = 19 * 60;
/**
 * The moment a "later" word means: tonight (7 PM today, or now if later), tomorrow (8 AM), weekend (Saturday 9 AM),
 * nextweek (next Monday 8 AM), or a day (8 AM that day). Null when it isn't one.
 */
export function laterUntil(word: string, nowMs = Date.now()): number | null {
  const w = word.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const today = ymdOf(nowMs);
  if (w === 'tonight') return Math.max(nowMs, localAt(today, EVENING_MIN));
  if (w === 'tomorrow') return localAt(addDays(today, 1), 8 * 60);
  if (w === 'weekend' || w === 'thisweekend') {
    const dow = dowOf(today);
    // Already the weekend: a few hours from now (not before 9 AM).
    if (dow === 6 || dow === 0) return Math.max(nowMs + 3 * 3_600_000, localAt(today, 9 * 60));
    return localAt(addDays(today, 6 - dow), 9 * 60);
  }
  if (w === 'nextweek') {
    const dow = dowOf(today);
    return localAt(addDays(today, ((8 - dow) % 7) || 7), 8 * 60);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(word.trim())) {
    const at = localAt(word.trim(), 8 * 60);
    return at > nowMs ? at : null;
  }
  return null;
}

/** How many times a task has been put off ("later"). Three or more: ask whether it's still wanted. */
export function laterCount(taskId: number): number { return Number(getMemory('day-plan', `later:${taskId}`) ?? 0) || 0; }
export function noteLater(taskId: number): number {
  const n = laterCount(taskId) + 1;
  setMemory('day-plan', `later:${taskId}`, String(n));
  return n;
}
export const STILL_WANT = 'That\'s the third time it\'s been put off. Still want it, or drop it?';

// ── Hidden events (agenda_hides) ────────────────────────────────────────────

const ALL = '*';
let ready = false;
function table(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS agenda_hides (
    key TEXT PRIMARY KEY, series_key TEXT, title TEXT, until TEXT, at TEXT)`);
  ready = true;
}

/** The event's id for hiding: Google's series id, else a hash of its title. */
export function seriesOf(e: { id?: string; title: string }): string {
  return e.id || `t${createHash('sha256').update(e.title.trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex').slice(0, 16)}`;
}
/** One date of a series. Times are compared as instants, so "…-05:00" and "…Z" for the same start match. */
const occurrence = (series: string, start: string) => {
  if (start === ALL || /^\d{4}-\d\d-\d\d$/.test(start)) return `${series}@${start}`;
  const ms = Date.parse(start);
  return `${series}@${Number.isFinite(ms) ? new Date(ms).toISOString() : start}`;
};

/** An event's start as the hides key it: the day for an all-day event, else the moment. */
export const startOf = (e: { start: string; allDay?: boolean }) => (e.allDay ? e.start.slice(0, 10) : e.start);

/** Hide one date of an event ("not for me"), or every date of its series. */
export function hideEvent(e: { id?: string; title: string; start: string; allDay?: boolean }, all: boolean, nowMs = Date.now()): void {
  table();
  const series = seriesOf(e);
  const start = startOf(e);
  const until = all ? null : new Date((/^\d{4}-\d\d-\d\d$/.test(start) ? Date.parse(`${start}T12:00:00Z`) : Date.parse(start) || nowMs) + 86_400_000).toISOString();
  db.prepare(`INSERT OR REPLACE INTO agenda_hides (key, series_key, title, until, at) VALUES (?, ?, ?, ?, ?)`)
    .run(occurrence(series, all ? ALL : start), all ? series : null, e.title.slice(0, 120), until, new Date(nowMs).toISOString());
}

/** Show it again: the one date, or every date of the series. */
export function unhideEvent(e: { id?: string; title: string; start: string; allDay?: boolean }, all: boolean): number {
  table();
  const series = seriesOf(e);
  if (!all) return db.prepare(`DELETE FROM agenda_hides WHERE key = ?`).run(occurrence(series, startOf(e))).changes;
  return db.prepare(`DELETE FROM agenda_hides WHERE key = ? OR (series_key IS NULL AND key LIKE ?)`).run(occurrence(series, ALL), `${series.replace(/[%_]/g, '')}@%`).changes;
}

/** What's hidden now, read once per plan read. Past one-date hides clear themselves after a week. */
export function hides(nowMs = Date.now()): { has: (e: { id?: string; title: string; start: string; allDay?: boolean }) => boolean } {
  table();
  db.prepare(`DELETE FROM agenda_hides WHERE until IS NOT NULL AND until < ?`).run(new Date(nowMs - 7 * 86_400_000).toISOString());
  const rows = db.prepare(`SELECT key, series_key FROM agenda_hides`).all() as Array<{ key: string; series_key: string | null }>;
  const keys = new Set(rows.map((r) => r.key));
  const series = new Set(rows.filter((r) => r.series_key).map((r) => r.series_key!));
  return { has: (e) => { const s = seriesOf(e); return series.has(s) || keys.has(occurrence(s, startOf(e))); } };
}

/** The events of a read split into shown and hidden. */
export function splitHidden<E extends { id?: string; title: string; start: string; allDay?: boolean }>(events: E[], nowMs = Date.now()): { shown: E[]; hidden: E[] } {
  const h = hides(nowMs);
  const shown: E[] = [], hidden: E[] = [];
  for (const e of events) (h.has(e) ? hidden : shown).push(e);
  return { shown, hidden };
}

const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1));
/** The event a few words name: the best title match (at least half the words), earliest first on a tie. */
export function findEvent<E extends { title: string; start: string }>(events: E[], words: string): E | null {
  const want = tokens(words);
  if (!want.size) return null;
  let best: { e: E; score: number } | null = null;
  for (const e of [...events].sort((a, b) => a.start.localeCompare(b.start))) {
    const have = tokens(e.title);
    const shared = [...want].filter((w) => have.has(w)).length;
    const score = shared / Math.min(want.size, Math.max(1, have.size));
    if (score >= 0.5 && (!best || score > best.score)) best = { e, score };
  }
  return best?.e ?? null;
}
