// Clashes come with their fix. For each overlap today and tomorrow, the assistant picks the meeting that's easier to
// move and the first time it fits that day, and offers it: in the owner's chat context (src/context-resolver.ts) and
// as one line in the next check-in (staged before the morning one for today, before the evening one for tomorrow).
// Plain code: no model call, no text of its own. Moving still goes through the assistant in chat: a note to the other
// person is a proposal the owner sees and says go to, like every message (src/tools/actions.ts).
//
// The same appointment entered twice (same start, similar titles: "Dental appointment" and "Dentist") is not a move:
// the line asks whether it's one appointment. Hiding the copy only takes it off the assistant's plan and clash lines;
// the calendar itself is never changed here.
import { getOwner } from './config.js';
import { getMemory, setMemory } from './db.js';
import { busyOn, clashPairs, type ClashEv } from './day-shape.js';
import type { DayEvent } from './day-events.js';
import { MIN, addDays, clock, localAt, ymdOf } from './lib/day-clock.js';
import { scheduleCron } from './lib/cron.js';

const BUFFER = 5 * MIN;
const DAY_START_H = 8, DAY_END_H = 18;

export interface ClashFix {
  ymd: string;
  /** The one to move, and the one it runs into. */
  move: { title: string; start: string; end: string; who: string | null };
  keep: { title: string; start: string; end: string };
  /** First time the moved one fits that day, or null: then another day. */
  to: string | null;
  /** "Design review at 11:15 AM overlaps Dentist (11:00 AM–11:30 AM)". */
  line: string;
  /** What to ask the assistant in chat to do the move. */
  ask: string;
  key: string;
  /** The same appointment entered twice: not a move. `move` is the copy. */
  dup?: true;
}

// ── Near-duplicates: one appointment on two calendars ──────────────────────

/** Words that say nothing about which appointment it is. */
const GENERIC = new Set(['the', 'and', 'with', 'for', 'at', 'call', 'meeting', 'appointment', 'appt', 'sync', 'weekly', 'daily', 'team', 'check', 'chat', 'review', 'session', 'event', 'time', 'visit', 'office']);
const tokensOf = (t: string) => [...new Set(t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !GENERIC.has(w) && !/^\d+$/.test(w)))];
/** Two words with the same stem: equal, or a shared start of 4+ letters (dental, dentist). */
const sameStem = (a: string, b: string) => a === b || (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4));

/** Similar titles: a shared stem, and at least half the words of the shorter one in common. */
export function similarTitles(a: string, b: string): boolean {
  const x = tokensOf(a), y = tokensOf(b);
  if (!x.length || !y.length) return false;
  const [small, big] = x.length <= y.length ? [x, y] : [y, x];
  const shared = small.filter((w) => big.some((v) => sameStem(w, v))).length;
  return shared >= 1 && shared / small.length >= 0.5;
}

/** Same start time and similar titles: one appointment entered twice, not a clash. */
export function nearDuplicate(a: { title: string; start: number }, b: { title: string; start: number }): boolean {
  return a.start === b.start && similarTitles(a.title, b.title);
}

const copyKey = (title: string, startIso: string) => `${title}|${new Date(startIso).toISOString()}`;
function copies(): { hidden: string[]; kept: string[] } {
  try { const v = JSON.parse(getMemory('day-plan', 'clash-copies') ?? '{}') as { hidden?: string[]; kept?: string[] }; return { hidden: v.hidden ?? [], kept: v.kept ?? [] }; } catch { return { hidden: [], kept: [] }; }
}
function saveCopies(c: { hidden: string[]; kept: string[] }): void { setMemory('day-plan', 'clash-copies', JSON.stringify(c)); cache = null; }
/** Hide the copy: the assistant stops seeing that event (plan, clash lines, chat context). The calendar is unchanged. */
export function hideCopy(title: string, startIso: string): void {
  const c = copies();
  const k = copyKey(title, startIso);
  if (!c.hidden.includes(k)) c.hidden = [...c.hidden.slice(-199), k];
  saveCopies(c);
}
/** Keep both: they're two things after all; no line for this pair again. */
export function keepBoth(key: string): void {
  const c = copies();
  if (!c.kept.includes(key)) c.kept = [...c.kept.slice(-199), key];
  saveCopies(c);
}
/** Bring a hidden copy back. */
export function showCopy(title: string, startIso: string): void {
  const c = copies();
  c.hidden = c.hidden.filter((k) => k !== copyKey(title, startIso));
  saveCopies(c);
}
/** The events without the copies the owner hid. */
export function withoutHiddenCopies<T extends { title: string; start: string }>(events: T[]): T[] {
  const hidden = new Set(copies().hidden);
  if (!hidden.size) return events;
  return events.filter((e) => { const ms = Date.parse(e.start); return !Number.isFinite(ms) || !hidden.has(copyKey(e.title, e.start)); });
}

const short = (t: string) => t.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const iso = (ms: number) => new Date(ms).toISOString();

/** How easy a meeting is to move: one the owner set up, an optional one and a short one move first; a big one last. */
function ease(t: ClashEv): number {
  let n = 0;
  if (t.e.self) n += 2;
  if (t.e.optional || /\boptional\b/i.test(t.e.title)) n += 2;
  if (t.x - t.s <= 30 * MIN) n += 1;
  if ((t.e.guests?.length ?? 0) >= 4) n -= 1;
  return n;
}

/** First start that day, at or after `from`, where a meeting this long fits around everything else. */
function firstFit(day: ClashEv[], mover: ClashEv, from: number, nowMs: number): number | null {
  const len = mover.x - mover.s;
  const ymd = ymdOf(mover.s);
  const end = localAt(ymd, DAY_END_H * 60), startOfDay = localAt(ymd, DAY_START_H * 60);
  let t = Math.ceil(Math.max(from, startOfDay, nowMs + 60 * MIN) / (5 * MIN)) * 5 * MIN;
  const others = day.filter((o) => !(o.e.title === mover.e.title && o.s === mover.s));
  while (t + len <= end) {
    const hit = others.find((o) => t < o.x + BUFFER && o.s - BUFFER < t + len);
    if (!hit) return t;
    t = Math.ceil((hit.x + BUFFER) / (5 * MIN)) * 5 * MIN;
  }
  return null;
}

function myFirstName(): string {
  try { return (getOwner().name ?? '').split(' ')[0].toLowerCase(); } catch { return ''; }
}

/** The other person on it: a guest (never the owner), else a full name in a title that joins people. */
export function whoIn(e: Pick<DayEvent, 'title' | 'guests'>): string | null {
  const me = myFirstName();
  const notMe = (name: string) => !me || name.split(/[\s@.]/)[0].toLowerCase() !== me;
  const guest = (e.guests ?? []).find((g) => notMe(g) && !g.includes('@'));
  if (guest) return guest;
  if (!/\s\+\s|\bwith\b|\bw\/|\s&\s|\b\/\b/i.test(e.title)) return null;
  const names = e.title.match(/\b[A-Z][a-z]+(?: [A-Z][a-z]+){1,2}\b/g) ?? [];
  const other = names.find((n) => notMe(n) && !/^(Podcast|Planning|Weekly|Feature|Discussion|Check|Next|Local|Info|Team|Project)\b/.test(n));
  return other ? other.split(' ')[0] : null;
}

/** The fixes for one day's clashes. */
export function fixesFor(events: DayEvent[], ymd: string, nowMs = Date.now()): ClashFix[] {
  events = withoutHiddenCopies(events);
  const day = busyOn(events, ymd);
  const out: ClashFix[] = [];
  const kept = new Set(copies().kept);
  const dayWord = ymd === ymdOf(nowMs) ? 'today' : ymd === addDays(ymdOf(nowMs), 1) ? 'tomorrow' : 'that day';
  for (const { a, b } of clashPairs(events, ymd)) {
    if (Math.max(a.s, b.s) < nowMs) continue;
    if (nearDuplicate({ title: a.e.title, start: a.s }, { title: b.e.title, start: b.s })) {
      // The copy is the one with fewer words; the fuller title stays.
      const [copy, keep] = a.e.title.length <= b.e.title.length ? [a, b] : [b, a];
      const key = `dup:${ymd}:${[a.e.title, b.e.title].sort().join('|')}`.slice(0, 200);
      if (kept.has(key)) continue;
      out.push({
        ymd, dup: true, to: null, key,
        line: `${short(copy.e.title)} and ${short(keep.e.title)} both start at ${clock(copy.s)} ${dayWord}: likely one appointment entered twice`,
        ask: `"${short(copy.e.title)}" and "${short(keep.e.title)}" both start at ${clock(copy.s)}. Are they the same appointment entered twice?`,
        move: { title: copy.e.title, start: iso(copy.s), end: iso(copy.x), who: null },
        keep: { title: keep.e.title, start: iso(keep.s), end: iso(keep.x) },
      });
      continue;
    }
    const [mover, keep] = ease(b) >= ease(a) ? [b, a] : [a, b];
    const to = firstFit(day, mover, keep.x + BUFFER, nowMs);
    const who = whoIn(mover.e);
    const what = short(mover.e.title);
    const line = `${what} at ${clock(mover.s)} ${dayWord} overlaps ${short(keep.e.title)} (${clock(keep.s)}–${clock(keep.x)})`;
    const ask = to
      ? `"${what}" ${dayWord} at ${clock(mover.s)} overlaps "${short(keep.e.title)}" (${clock(keep.s)}–${clock(keep.x)}). Draft a short note${who ? ` to ${who}` : ' to whoever set it up'} asking to move it to ${clock(to)} ${dayWord}, with another day this week as a backup. Show me the draft; don't send it.`
      : `"${what}" ${dayWord} at ${clock(mover.s)} overlaps "${short(keep.e.title)}". There's no room later ${dayWord}. Find two other times this week and draft a short note${who ? ` to ${who}` : ''} offering them. Show me the draft; don't send it.`;
    out.push({
      ymd, line, ask, to: to ? iso(to) : null,
      move: { title: mover.e.title, start: iso(mover.s), end: iso(mover.x), who },
      keep: { title: keep.e.title, start: iso(keep.s), end: iso(keep.x) },
      key: `clash:${ymd}:${mover.e.title}`.slice(0, 200),
    });
  }
  return out;
}

/** One check-in line for a fix: the clash, and the offer. */
export function fixLine(f: ClashFix): string {
  return `📅 ${f.line}. ${f.dup ? 'Same appointment twice?' : f.to ? `Move ${short(f.move.title)} to ${clock(Date.parse(f.to))}${f.move.who ? ` (ask ${f.move.who})` : ''}?` : 'Find it another day?'}`;
}

let cache: { at: number; fixes: ClashFix[] } | null = null;
let eventsDep: ((nowMs: number) => Promise<DayEvent[]>) | null = null;
/** Tests: the calendar for today and tomorrow (null restores the real one). */
export function setClashEvents(fn: ((nowMs: number) => Promise<DayEvent[]>) | null): void { eventsDep = fn; cache = null; }

async function twoDays(nowMs: number): Promise<DayEvent[]> {
  if (eventsDep) return eventsDep(nowMs);
  const { dayEvents } = await import('./day-events.js');
  const { splitHidden } = await import('./agenda-moves.js');
  const today = ymdOf(nowMs);
  const ev = (await dayEvents(new Date(localAt(today, 0)), new Date(localAt(addDays(today, 2), 0)))).events;
  // An event the owner said isn't for them never clashes.
  return splitHidden(ev, nowMs).shown;
}

/** Today's and tomorrow's fixes, cached 5 minutes. */
export async function upcomingFixes(nowMs = Date.now()): Promise<ClashFix[]> {
  if (cache && nowMs - cache.at < 5 * MIN) return cache.fixes;
  const ev = await twoDays(nowMs);
  const today = ymdOf(nowMs);
  const fixes = [...fixesFor(ev, today, nowMs), ...fixesFor(ev, addDays(today, 1), nowMs)];
  cache = { at: nowMs, fixes };
  return fixes;
}

/** For the chat prompt (sync): the last fixes worked out, refreshed behind when stale. */
export function clashFixLines(nowMs = Date.now()): string[] {
  if (!cache || nowMs - cache.at > 5 * MIN) void upcomingFixes(nowMs).catch(() => {});
  return (cache?.fixes ?? []).map((f) => f.dup ? `- ${f.line}. Ask if it's the same one; never offer to move it.` : `- ${f.line}. Offer: ${f.to ? `move it to ${clock(Date.parse(f.to))}` : 'find another day'}${f.move.who ? `, asking ${f.move.who}` : ''}.`);
}

/** The chat-context block, or '' when there's nothing to fix. */
export function clashFixBlock(nowMs = Date.now()): string {
  const lines = clashFixLines(nowMs);
  return lines.length ? `\n## Calendar clashes (with the fix to offer; moving goes through a drafted note the owner approves)\n${lines.join('\n')}` : '';
}

/** DAY_PLAN_CLASH_LINES=on: clash lines (with the fix) staged into the check-ins. Off by default: a new line in a check-in
 * can make one go out that would have stayed quiet. The chat-context block needs no switch (it sends nothing). */
export function clashLinesOn(env: NodeJS.ProcessEnv = process.env): boolean { return /^(on|true|1|yes)$/i.test((env.DAY_PLAN_CLASH_LINES ?? '').trim()); }

type Stage = (source: string, line: string, opts: { subject?: string }) => void;
/** Stage one check-in line per clash on `which` day (today or tomorrow). Returns the fixes staged. */
export async function stageClashLines(which: 'today' | 'tomorrow', nowMs = Date.now(), stage?: Stage): Promise<ClashFix[]> {
  if (!clashLinesOn()) return [];
  const day = which === 'today' ? ymdOf(nowMs) : addDays(ymdOf(nowMs), 1);
  const fixes = (await upcomingFixes(nowMs)).filter((f) => f.ymd === day);
  const put = stage ?? (await import('./cos-outbound.js')).stageAmbient;
  for (const f of fixes) put('clash-fix', fixLine(f), { subject: `clash:${f.key}` });
  return fixes;
}

/** Start key `clash-fix` (calendar module): today's clashes before the morning check-in, tomorrow's before the evening one. */
export function startClashLines(): void {
  if (!clashLinesOn()) { console.log('[clash-fix] check-in lines off (DAY_PLAN_CLASH_LINES=on turns them on)'); return; }
  const morning = process.env.DAY_PLAN_CLASH_MORNING_CRON || '15 8 * * *';
  const evening = process.env.DAY_PLAN_CLASH_EVENING_CRON || '45 17 * * *';
  scheduleCron(morning, () => { void stageClashLines('today').catch((err) => console.error('[clash-fix] stage failed:', err)); });
  scheduleCron(evening, () => { void stageClashLines('tomorrow').catch((err) => console.error('[clash-fix] stage failed:', err)); });
  console.log(`[clash-fix] clash lines staged for check-ins at "${morning}" (today) and "${evening}" (tomorrow)`);
}
