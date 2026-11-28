// Cancelled meetings leave the day. A calendar the owner subscribes to (a work feed, a shared calendar) can keep showing
// a cancelled event for hours, and then it leads the morning briefing, the wake-up call and the meeting reminders.
// A cancellation is kept here, from either side:
//   - email: a "Canceled event: <title> @ <date>" (Google) or "Canceled: <title>" (Outlook) message, scanned at most
//     every 15 minutes through the configured email source;
//   - the assistant: mark_event_cancelled, when it learns from anywhere else (an email it read, the owner's word).
// listRawEvents (src/tools/calendar.ts) drops an event that matches one (same title, same day).
import db from './db.js';
import { localYmd } from './lib/time.js';

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS event_cancels (id INTEGER PRIMARY KEY AUTOINCREMENT, title_key TEXT NOT NULL, day TEXT,
    title TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (title_key, day))`);
  ready = true;
}

/** Titles compared without case, punctuation or a leading "FW:"/"Updated invitation:". */
export const titleKey = (t: string) => t.toLowerCase().replace(/^(?:fw|fwd|re|updated invitation|invitation):\s*/i, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Record a cancelled event (day null: the next one by that title, within two days). */
export function markCancelled(title: string, day: string | null, source: string): void {
  ensure();
  const k = titleKey(title);
  if (!k) return;
  db.prepare('INSERT OR IGNORE INTO event_cancels (title_key, day, title, source) VALUES (?, ?, ?, ?)').run(k, day, title.slice(0, 200), source.slice(0, 60));
}

/** Is this event cancelled: same title, and its local day or (no day given) within two days of when it was seen. */
export function isCancelled(ev: { title: string; start: string }): boolean {
  ensure();
  const k = titleKey(ev.title);
  if (!k) return false;
  const start = Date.parse(ev.start);
  if (!Number.isFinite(start)) return false;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(ev.start) ? ev.start : localYmd(new Date(start));
  const rows = db.prepare('SELECT day, at FROM event_cancels WHERE title_key = ?').all(k) as Array<{ day: string | null; at: string }>;
  return rows.some((r) => {
    if (r.day) return r.day === day;
    const seen = Date.parse(`${r.at.replace(' ', 'T')}Z`);
    return start - seen < 2 * 86_400_000 && start > seen - 86_400_000;
  });
}

/** A cancellation email's event: title and day, or null. */
export function cancelFromSubject(subject: string): { title: string; day: string | null } | null {
  const g = subject.match(/^\s*(?:canceled|cancelled) event:\s*(.+?)\s+@\s+\w{3}\s+(\w{3})\s+(\d{1,2}),\s+(\d{4})/i);
  if (g) {
    const d = new Date(`${g[2]} ${g[3]}, ${g[4]} 12:00 UTC`);
    return { title: g[1], day: Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null };
  }
  const o = subject.match(/^\s*(?:canceled|cancelled):\s*(.+?)\s*$/i);
  return o ? { title: o[1], day: null } : null;
}

type Search = () => Promise<Array<{ subject?: string }>>;
const realSearch: Search = async () => {
  const { getEmailSource } = await import('./email/source.js');
  const source = await getEmailSource();
  if (!source) return [];
  return source.search('subject:(canceled OR cancelled)', { newerThan: '2d', limit: 40 });
};
let search: Search = realSearch;
export function setCancelSearch(fn: Search | null): void { search = fn ?? realSearch; }

let lastScan = 0;
/** At most every 15 minutes: cancellation emails into event_cancels. Never throws. */
export async function scanCancellations(now = Date.now()): Promise<number> {
  if (now - lastScan < 15 * 60_000) return 0;
  lastScan = now;
  let n = 0;
  try {
    for (const m of await search()) {
      const c = cancelFromSubject(m.subject ?? '');
      if (c) { markCancelled(c.title, c.day, 'email'); n++; }
    }
  } catch (err) { console.warn('[event-cancels] scan:', err instanceof Error ? err.message : err); }
  return n;
}
/** Tests: scan again now. */
export function resetCancelScan(): void { lastScan = 0; }

/** The events that aren't cancelled. Starts a background email scan (rate-limited); never throws. */
export function withoutCancelled<T extends { summary?: string | null; start?: { dateTime?: string | null; date?: string | null } | null }>(events: T[]): T[] {
  if (!(process.env.ASSISTANT_DB_PATH && !process.env.EVENT_CANCELS_LIVE)) void scanCancellations().catch(() => {});
  try {
    return events.filter((e) => {
      const start = e.start?.dateTime ?? e.start?.date ?? '';
      return !(e.summary && start && isCancelled({ title: e.summary, start }));
    });
  } catch { return events; }
}
