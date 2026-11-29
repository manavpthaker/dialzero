// The day, fitted. For today and the next few days: the calendar's events are fixed, and the owner's open tasks are
// placed into the open windows around them, most urgent first. One ordered timeline per day (event | task | free),
// what didn't fit, and an honest load line. Read back by text (tool plan_my_day, src/tools/day-plan.ts).
//
// Windows are settings, not guesses about anyone's life (src/modules.ts, calendar module):
//   DAY_PLAN_WORK_HOURS   work hours on work days (default 9:00-17:00); "none" = no work block
//   DAY_PLAN_WORK_DAYS    which days are work days (default mon-fri)
//   DAY_PLAN_LUNCH        a break inside work hours where calls, errands and quick phone things go (default 12:00-13:00)
//   DAY_PLAN_EVENING      personal time on work days (default 19:30-21:30)
//   DAY_PLAN_WEEKEND      personal blocks on other days (default 9:30-12:00,14:00-17:00,19:30-21:30)
//   DAY_PLAN_BUFFER_MIN   minutes kept clear around every event (default 10)
// Work tasks (the work chat, or "Work: …") go only in work hours; quick money or health tasks (15 min or less) may go
// there too; everything else goes in personal time. Nothing goes outside the windows.
//
// Placements are kept in schedule_blocks so the plan doesn't shuffle on every read. A kept placement stays while it's
// still valid (task open, same size, in the future, nothing on top of it); a missed one is placed again from now.
// Locked ones (the owner moved or locked it) never move. planDays() is pure (scripts/test-day-fit.ts); schedule()
// gathers the sources and saves.

import db from './db.js';
import { taskStillOpenSql } from './items/open-work.js';
import { dayEvents, type DayEvent } from './day-events.js';
import { MIN, addDays, ceil5, clock, dayName, dowOf, hm, iso, localAt, parseSpan, parseSpans, whenLine, ymdOf } from './lib/day-clock.js';
import { cachedFits, fitModelOn, noRoomReason, notReallyEvent, offReason, refineFits, ruleFit, settingLabel, wordsMinutes, type Setting } from './task-fit.js';

export type Area = 'work' | 'money' | 'health' | 'other';

// ── Types ──────────────────────────────────────────────────────────────────

export interface FitTask {
  key: string; title: string; minutes: number; area: Area;
  /** Local day it's due (YYYY-MM-DD), and the moment it's due by. */
  dueDay?: string; dueMs?: number;
  /** Urgent or high priority: ahead of everything else. */
  needsYou?: boolean;
  /** Not before this (snoozed, moved to tomorrow). */
  notBefore?: number;
  /** Where it'd be done (src/task-fit.ts). Missing: worked out from the area. */
  setting?: Setting; with?: string; onDay?: string;
}
export interface Placement { key: string; startMs: number; endMs: number; minutes: number; locked: boolean; boost?: boolean; off?: boolean; notBefore?: number }
export interface Hours {
  workStart: number;                        // minutes after local midnight
  workEnd: (dow: number) => number | null;  // null: no work that day
  evening: [number, number];
  /** A break inside work hours: calls, errands and quick phone things go here. */
  lunch: [number, number] | null;
  weekend: Array<[number, number]>;
  buffer: number;                           // minutes clear around an event
}
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** "mon-fri" / "mon,tue,thu" → weekday numbers. */
export function parseDays(s: string | undefined): Set<number> {
  const out = new Set<number>();
  for (const part of (s ?? 'mon-fri').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean)) {
    const [a, b] = part.split('-').map((x) => DOW.indexOf(x.slice(0, 3)));
    if (a < 0) continue;
    if (b == null || b < 0) { out.add(a); continue; }
    for (let i = a; ; i = (i + 1) % 7) { out.add(i); if (i === b) break; }
  }
  return out;
}
export const DEFAULT_HOURS: Hours = {
  workStart: 9 * 60, workEnd: (dow) => (dow >= 1 && dow <= 5 ? 17 * 60 : null), evening: [19 * 60 + 30, 21 * 60 + 30], lunch: [12 * 60, 13 * 60],
  weekend: [[9 * 60 + 30, 12 * 60], [14 * 60, 17 * 60], [19 * 60 + 30, 21 * 60 + 30]], buffer: 10,
};

/** The owner's windows from the DAY_PLAN_* settings (defaults above). */
export function hoursFromEnv(env: NodeJS.ProcessEnv = process.env): Hours {
  const work = env.DAY_PLAN_WORK_HOURS === undefined || env.DAY_PLAN_WORK_HOURS.trim() === '' ? [DEFAULT_HOURS.workStart, 17 * 60] as [number, number] : parseSpan(env.DAY_PLAN_WORK_HOURS);
  const days = parseDays(env.DAY_PLAN_WORK_DAYS?.trim() || 'mon-fri');
  const lunch = env.DAY_PLAN_LUNCH === undefined || env.DAY_PLAN_LUNCH.trim() === '' ? DEFAULT_HOURS.lunch : parseSpan(env.DAY_PLAN_LUNCH);
  const evening = parseSpan(env.DAY_PLAN_EVENING) ?? DEFAULT_HOURS.evening;
  const weekend = env.DAY_PLAN_WEEKEND?.trim() ? parseSpans(env.DAY_PLAN_WEEKEND) : DEFAULT_HOURS.weekend;
  const buffer = Number(env.DAY_PLAN_BUFFER_MIN ?? DEFAULT_HOURS.buffer);
  return {
    workStart: work?.[0] ?? DEFAULT_HOURS.workStart,
    workEnd: (dow) => (work && days.has(dow) ? work[1] : null),
    evening, lunch, weekend,
    buffer: Number.isFinite(buffer) && buffer >= 0 && buffer <= 60 ? buffer : DEFAULT_HOURS.buffer,
  };
}
/** Work hours are set at all (any day). */
export const hasWork = (h: Hours) => [0, 1, 2, 3, 4, 5, 6].some((d) => h.workEnd(d) != null);

export interface SlotItem {
  kind: 'event' | 'task' | 'free';
  start: string; end: string; title: string; key?: string; fixed: boolean;
  where?: string; minutes?: number; locked?: boolean; due?: string;
  /** Today's row of a task whose own due has passed. */
  late?: boolean;
  /** A later day's row of a task already overdue now. */
  overdue?: boolean;
  /** Why it's here: "Call · lunch · 10 min". */
  why?: string;
}
export interface Missed { key: string; title: string; minutes: number; due?: string; placedAt?: string; reason?: string }
export interface DayLoad { taskMin: number; openMin: number; overMin: number; wontFit: number; line: string }
export interface DayPlan {
  date: string; allDay: Array<{ title: string; where?: string }>; items: SlotItem[]; didntFit: Missed[]; load: DayLoad;
  /** Events the owner hid ("not for me", src/agenda-moves.ts). */
  hidden?: Array<{ title: string; start: string }>;
  /** Plans heard for that day with their time when known (src/day-shape.ts). */
  plans?: Array<{ at: string; title: string }>;
  /** A later day holding tasks already overdue: the earliest of their due days. */
  overdueSince?: string;
}
export interface PlanOut { days: DayPlan[]; placements: Placement[]; unplaced: Missed[]; /** Kept off on purpose: watch items, events, waiting on a person. */ off: Missed[] }

// ── Windows ────────────────────────────────────────────────────────────────

export type WinKind = 'work' | 'lunch' | 'evening' | 'morning' | 'afternoon';
interface Win { s: number; e: number; work: boolean; kind: WinKind; dow: number }

export function windowsFor(ymd: string, hours: Hours = DEFAULT_HOURS): Win[] {
  const dow = dowOf(ymd);
  const end = hours.workEnd(dow);
  const spans: Array<[number, number, WinKind]> = [];
  if (end != null) {
    const l = hours.lunch && hours.lunch[0] > hours.workStart && hours.lunch[1] < end ? hours.lunch : null;
    if (l) spans.push([hours.workStart, l[0], 'work'], [l[0], l[1], 'lunch'], [l[1], end, 'work']);
    else spans.push([hours.workStart, end, 'work']);
    spans.push([hours.evening[0], hours.evening[1], 'evening']);
  } else {
    for (const [a, b] of hours.weekend) spans.push([a, b, a >= 18 * 60 ? 'evening' : a >= 13 * 60 ? 'afternoon' : 'morning']);
  }
  return spans.filter(([a, b]) => b > a).map(([a, b, kind]) => ({ s: localAt(ymd, a), e: localAt(ymd, b), work: kind === 'work', kind, dow }));
}

/** Where a task is done, from its setting, or from its area when nothing set it. */
export function settingOf(t: FitTask): Setting {
  if (t.setting) return t.setting;
  if (t.area === 'work') return 'work';
  return (t.area === 'money' || t.area === 'health') && t.minutes <= 15 ? 'phone' : 'desk';
}

/** Tasks that never go on the schedule, and why. */
export function keptOff(t: FitTask): string | undefined {
  const st = settingOf(t);
  if (st === 'watch' || st === 'event' || (st === 'together' && !t.onDay)) return offReason({ setting: st, with: t.with });
  return undefined;
}

/**
 * Each setting in the hours it really happens. Work in work hours. Personal desk work in the evening and the other
 * days' blocks. Quick phone things anywhere. Calls need business hours: the lunch break or Saturday daytime.
 * Errands: lunch if short, else daytime on a day off. Hands-on house jobs: daytime on a day off. With a person: only
 * on the day the owner is with them.
 */
function fits(t: FitTask, w: Win): boolean {
  const st = settingOf(t);
  const day = w.kind === 'morning' || w.kind === 'afternoon';
  switch (st) {
    case 'work': return w.kind === 'work';
    case 'phone': return t.minutes <= 15 || !w.work && w.kind !== 'lunch';
    case 'desk': return w.kind === 'evening' || day;
    case 'call': return w.kind === 'lunch' || (day && w.dow === 6);
    case 'errand': return (w.kind === 'lunch' && t.minutes <= 45) || day;
    case 'home': return day;
    case 'together':
      if (!t.onDay) return false;
      return ymdOf(w.s) === t.onDay && (t.area === 'work' ? w.kind === 'work' || w.kind === 'lunch' : w.kind !== 'work');
    default: return false;
  }
}

const WIN_WORDS: Record<WinKind, string> = { work: 'work hours', lunch: 'lunch', evening: 'evening', morning: 'morning', afternoon: 'afternoon' };
/** "Call · lunch · 10 min", "At home · Sat morning · 2 h", "You put it here · 30 min". */
export function whyLine(t: FitTask, w: Win | undefined, locked: boolean): string {
  const where = locked ? 'You put it here' : !w ? ''
    : w.kind === 'morning' || w.kind === 'afternoon' ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][w.dow]} ${WIN_WORDS[w.kind]}`
    : WIN_WORDS[w.kind];
  return [settingLabel({ setting: settingOf(t), with: t.with }), where, hm(t.minutes)].filter(Boolean).join(' · ');
}

// ── Events: the same thing twice ───────────────────────────────────────────

const STOP = new Set(['vs', 'v', 'at', 'the', 'and', 'of', 'a', 'an', 'with', 'x', 'in', 'on', 'for', 'to']);
export function titleTokens(t: string): Set<string> {
  return new Set(t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !STOP.has(w)).map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)));
}
/** Same start (within 5 min) and mostly the same words, whatever order or calendar they came from. */
export function sameEvent(a: DayEvent, b: DayEvent): boolean {
  if (a.allDay !== b.allDay) return false;
  if (a.allDay ? a.start.slice(0, 10) !== b.start.slice(0, 10) : Math.abs(Date.parse(a.start) - Date.parse(b.start)) > 5 * MIN) return false;
  const x = titleTokens(a.title), y = titleTokens(b.title);
  if (!x.size || !y.size) return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
  const both = [...x].filter((w) => y.has(w)).length;
  const small = Math.min(x.size, y.size);
  return both / (x.size + y.size - both) >= 0.6 || (small >= 2 && both === small);
}
export function dedupeEvents(events: DayEvent[]): DayEvent[] {
  const out: DayEvent[] = [];
  for (const e of events) {
    const i = out.findIndex((o) => sameEvent(o, e));
    if (i < 0) { out.push(e); continue; }
    const o = out[i];
    const len = (x: DayEvent) => (x.end ? Date.parse(x.end) - Date.parse(x.start) : 0);
    out[i] = { ...o, where: o.where ?? e.where, end: len(e) > len(o) ? e.end : o.end };
  }
  return out;
}

// ── Planning ───────────────────────────────────────────────────────────────

interface Span { s: number; e: number }
const overlaps = (a: Span, b: Span) => a.s < b.e && b.s < a.e;
function merge(xs: Span[]): Span[] {
  const out: Span[] = [];
  for (const x of [...xs].sort((a, b) => a.s - b.s)) {
    const last = out[out.length - 1];
    if (last && x.s <= last.e) last.e = Math.max(last.e, x.e); else out.push({ ...x });
  }
  return out;
}

/** Most urgent first: flagged, then overdue and due soonest, then the smaller one. */
export function priority(a: FitTask, b: FitTask): number {
  return Number(!!b.needsYou) - Number(!!a.needsYou) || (a.dueMs ?? Infinity) - (b.dueMs ?? Infinity) || a.minutes - b.minutes || a.key.localeCompare(b.key);
}

export interface PlanInput { nowMs: number; days: number; events: DayEvent[]; tasks: FitTask[]; kept: Placement[]; hours?: Hours }

export function planDays(input: PlanInput): PlanOut {
  const { nowMs } = input;
  const offTasks = input.tasks.filter((t) => keptOff(t));
  const tasks = input.tasks.filter((t) => !keptOff(t));
  const hours = input.hours ?? DEFAULT_HOURS;
  const today = ymdOf(nowMs);
  const dates = Array.from({ length: input.days }, (_, i) => addDays(today, i));
  const horizonEnd = localAt(addDays(today, input.days), 0);
  const events = dedupeEvents(input.events);
  const timed = events.filter((e) => !e.allDay).map((e) => ({ e, s: Date.parse(e.start), x: e.end ? Date.parse(e.end) : Date.parse(e.start) + 30 * MIN }))
    .filter((t) => Number.isFinite(t.s) && t.x > t.s);
  const eventBusy: Span[] = timed.map((t) => ({ s: t.s - hours.buffer * MIN, e: t.x + hours.buffer * MIN }));
  const wins = dates.flatMap((d) => windowsFor(d, hours)).filter((w) => w.e > nowMs);
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const keptBy = new Map(input.kept.map((k) => [k.key, k]));

  const placed: Placement[] = [];
  const taken = (): Span[] => [...eventBusy, ...placed.map((p) => ({ s: p.startMs, e: p.endMs }))];
  const free = (span: Span) => !taken().some((b) => overlaps(b, span));

  // 1. What the owner locked or moved stays where they put it.
  for (const k of input.kept) if (k.locked && !k.off && byKey.has(k.key) && k.endMs > localAt(today, 0)) placed.push({ ...k });

  const first = (t: FitTask, from: number): Placement | null => {
    for (const w of wins) {
      if (!fits(t, w)) continue;
      let s = ceil5(Math.max(w.s, from));
      while (s + t.minutes * MIN <= w.e) {
        const span = { s, e: s + t.minutes * MIN };
        const hit = taken().filter((b) => overlaps(b, span)).sort((a, b) => b.e - a.e)[0];
        if (!hit) return { key: t.key, startMs: span.s, endMs: span.e, minutes: t.minutes, locked: false };
        s = ceil5(hit.e);
      }
    }
    return null;
  };

  // 2. The rest, most urgent first. A kept spot is reused while it's still good, so the plan holds still.
  const unplaced: FitTask[] = [];
  const queue = tasks.filter((t) => !placed.some((p) => p.key === t.key) && !keptBy.get(t.key)?.off)
    .sort((a, b) => Number(!!keptBy.get(b.key)?.boost) - Number(!!keptBy.get(a.key)?.boost) || priority(a, b));
  for (const t of queue) {
    const k = keptBy.get(t.key);
    const from = Math.max(nowMs, t.notBefore ?? 0, k?.notBefore ?? 0);
    const going = !!k && k.startMs <= nowMs && k.endMs > nowMs; // under way: leave it be
    if (k && !k.boost && k.minutes === t.minutes && (going || k.startMs >= from)
      && k.endMs <= horizonEnd && wins.some((w) => fits(t, w) && w.s <= k.startMs && k.endMs <= w.e) && free({ s: k.startMs, e: k.endMs })) {
      placed.push({ key: t.key, startMs: k.startMs, endMs: k.endMs, minutes: t.minutes, locked: false, ...(k.notBefore ? { notBefore: k.notBefore } : {}) });
      continue;
    }
    const p = first(t, from);
    if (p) placed.push(k?.notBefore ? { ...p, notBefore: k.notBefore } : p); else unplaced.push(t);
  }

  const placeOf = new Map(placed.map((p) => [p.key, p]));
  const days: DayPlan[] = dates.map((date) => {
    const dayStart = localAt(date, 0), dayEnd = localAt(addDays(date, 1), 0);
    const from = date === today ? nowMs : dayStart;
    const items: SlotItem[] = [];
    for (const t of timed) if (t.s >= dayStart && t.s < dayEnd) items.push({ kind: 'event', start: iso(t.s), end: iso(t.x), title: t.e.title, fixed: true, ...(t.e.where ? { where: t.e.where } : {}) });
    for (const p of placed) {
      if (p.startMs < dayStart || p.startMs >= dayEnd) continue;
      const t = byKey.get(p.key)!;
      const w = wins.find((x) => x.s <= p.startMs && p.startMs < x.e) ?? windowsFor(date, hours).find((x) => x.s <= p.startMs && p.startMs < x.e);
      items.push({ kind: 'task', start: iso(p.startMs), end: iso(p.endMs), title: t.title, key: t.key, fixed: false, minutes: t.minutes, locked: p.locked, why: whyLine(t, w, p.locked),
        ...(t.dueDay ? { due: t.dueDay } : {}), ...(t.dueMs != null && t.dueMs <= nowMs ? (date === today ? { late: true } : { overdue: true }) : {}) });
    }
    // Due by today (overdue counts on today), not done in time.
    const dueHere = tasks.filter((t) => t.dueDay && (date === today ? t.dueDay <= date : t.dueDay === date) && !keptBy.get(t.key)?.off
      && !(placeOf.get(t.key) && placeOf.get(t.key)!.startMs < dayStart && date !== today));
    // Open time: what's left of the windows once events (with their buffer) and tasks are in.
    const dayWins = windowsFor(date, hours).map((w) => ({ ...w, s: Math.max(w.s, ceil5(from)) })).filter((w) => w.e > w.s);
    // Shown against the events' real times ("Open 3:30–5:00"); the buffer only keeps tasks off their edges.
    const busy = merge([...timed.map((t) => ({ s: t.s, e: t.x })), ...placed.map((p) => ({ s: p.startMs, e: p.endMs }))]);
    const evBusy = merge(eventBusy);
    let openMin = 0;
    for (const w of dayWins) {
      let s = w.s;
      for (const b of busy) {
        if (b.e <= s || b.s >= w.e) continue;
        if (b.s - s >= 15 * MIN) items.push({ kind: 'free', start: iso(s), end: iso(b.s), title: 'Open', fixed: false });
        s = Math.max(s, b.e);
      }
      if (w.e - s >= 15 * MIN) items.push({ kind: 'free', start: iso(s), end: iso(w.e), title: 'Open', fixed: false });
      // Capacity: the window less events, before any task goes in. Only windows the day's due tasks can use.
      if (dueHere.length && !dueHere.some((t) => fits(t, w))) continue;
      let cap = w.e - w.s;
      for (const b of evBusy) cap -= Math.max(0, Math.min(b.e, w.e) - Math.max(b.s, w.s));
      openMin += Math.max(0, cap) / MIN;
    }
    items.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || ({ event: 0, task: 1, free: 2 } as const)[a.kind] - ({ event: 0, task: 1, free: 2 } as const)[b.kind]);

    const didntFit: Missed[] = dueHere.filter((t) => { const p = placeOf.get(t.key); return !p || p.startMs >= dayEnd; }).sort(priority)
      .map((t) => { const p = placeOf.get(t.key); return { key: t.key, title: t.title, minutes: t.minutes, due: t.dueDay, ...(p ? { placedAt: iso(p.startMs) } : { reason: noRoomReason({ setting: settingOf(t), with: t.with, onDay: t.onDay }) }) }; });
    const taskMin = dueHere.reduce((n, t) => n + t.minutes, 0);
    // Over: what's due that day itself, against the open time it could still use. Old overdue rolls to the next open
    // time instead, and a work task after work ends just goes to the next work day: neither is "over".
    const own = dueHere.filter((t) => t.dueDay === date && dayWins.some((w) => fits(t, w)));
    let ownCap = 0;
    for (const w of dayWins) {
      if (!own.some((t) => fits(t, w))) continue;
      let cap = w.e - w.s;
      for (const b of evBusy) cap -= Math.max(0, Math.min(b.e, w.e) - Math.max(b.s, w.s));
      ownCap += Math.max(0, cap) / MIN;
    }
    const overMin = Math.max(0, Math.round(own.reduce((n, t) => n + t.minutes, 0) - ownCap));
    openMin = Math.round(openMin);
    const fitted = items.filter((i) => i.kind === 'task').length;
    const stillOpen = Math.round(items.filter((i) => i.kind === 'free').reduce((n, i) => n + Date.parse(i.end) - Date.parse(i.start), 0) / MIN);
    // Task lengths are guesses, so their sum is never a headline ("over by 2 h"): only what fits and what doesn't.
    const line = !dueHere.length
      ? fitted ? `${fitted} task${fitted === 1 ? '' : 's'} fitted in, ${hm(stillOpen)} still open.` : `${hm(openMin)} open. Nothing due.`
      : didntFit.length
        ? `${hm(openMin)} open. ${didntFit.length} won't fit ${date === today ? 'today' : 'that day'}${didntFit.some((m) => m.placedAt) ? '; they move to the next open time' : ''}.`
        : `${hm(openMin)} open. It fits.`;
    const allDay = events.filter((e) => e.allDay && e.start.slice(0, 10) === date).map((e) => ({ title: e.title, ...(e.where ? { where: e.where } : {}) }));
    const overdueSince = date === today ? undefined : items.filter((i) => i.overdue && i.due).map((i) => i.due!).sort()[0];
    return { date, allDay, items, didntFit, load: { taskMin, openMin, overMin, wontFit: didntFit.length, line }, ...(overdueSince ? { overdueSince } : {}) };
  });

  return { days, placements: placed,
    unplaced: unplaced.map((t) => ({ key: t.key, title: t.title, minutes: t.minutes, ...(t.dueDay ? { due: t.dueDay } : {}), reason: noRoomReason({ setting: settingOf(t), with: t.with, onDay: t.onDay }) })),
    off: offTasks.map((t) => ({ key: t.key, title: t.title, minutes: t.minutes, ...(t.dueDay ? { due: t.dueDay } : {}), reason: keptOff(t)! })) };
}

// ── Sources and the saved plan ─────────────────────────────────────────────

type Stmt = { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => { changes: number } };
const q = db as unknown as { prepare: (s: string) => Stmt; exec: (s: string) => void; transaction: <T>(fn: () => T) => () => T };
let ready = false;
function table(): void {
  if (ready) return;
  q.exec(`CREATE TABLE IF NOT EXISTS schedule_blocks (
    key TEXT PRIMARY KEY, start_ms INTEGER, end_ms INTEGER, minutes INTEGER,
    locked INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0, boost INTEGER NOT NULL DEFAULT 0, not_before INTEGER,
    updated_at TEXT DEFAULT (datetime('now')))`);
  ready = true;
}

const MONEY = /\b(pay|bill|invoice|bank|tax|taxes|refund|venmo|zelle|rent|insurance|budget|card)\b/i;
const HEALTH = /\b(doctor|dentist|pharmacy|prescription|refill|appointment|therapy|vaccine|flu shot|checkup|physical)\b/i;
/** The task's area: work (the work chat, or "Work: …"), money, health, or other. Plain words, no model. */
export function areaOf(title: string, groupId?: string | null): Area {
  if (groupId === 'work' || /^\s*work\s*[:\-–]/i.test(title)) return 'work';
  if (groupId === 'health' || HEALTH.test(title)) return 'health';
  if (MONEY.test(title)) return 'money';
  return 'other';
}

const OPEN_SQL = () => `SELECT id, title, due_date, priority, group_id, source, duration_minutes, snoozed_until, created_at FROM tasks
    WHERE status IN ('open','in_progress') AND assignee = 'owner' AND retired_at IS NULL AND ${taskStillOpenSql()}
      AND (due_date IS NOT NULL OR priority IN ('urgent','high')) LIMIT 300`;

/** The owner's open tasks with a due date, plus undated urgent or high ones. */
export function openTasks(nowMs: number, hours: Hours = hoursFromEnv()): FitTask[] {
  table();
  const today = ymdOf(nowMs);
  const fitsBy = cachedFits();
  const work = hasWork(hours);
  const rows = q.prepare(OPEN_SQL()).all() as Array<{ id: number; title: string; due_date: string | null; priority: string; group_id: string; source: string; duration_minutes: number | null; snoozed_until: string | null; created_at: string | null }>;
  return rows.map((r) => {
    const key = `task:${r.id}`;
    const due = r.due_date?.trim() || null;
    const dueDay = due ? (due.length > 10 ? ymdOf(Date.parse(due)) : due.slice(0, 10)) : undefined;
    const dueMs = due ? (due.length > 10 ? Date.parse(due) : localAt(due.slice(0, 10), 24 * 60)) : undefined;
    const snooze = r.snoozed_until ? Date.parse(r.snoozed_until.includes('T') ? r.snoozed_until : `${r.snoozed_until.replace(' ', 'T')}Z`) : NaN;
    const notBefore = Number.isFinite(snooze) && snooze > nowMs ? snooze : undefined;
    // With no work hours set, work tasks are just tasks.
    const area0 = areaOf(r.title, r.group_id);
    const area: Area = area0 === 'work' && !work ? 'other' : area0;
    // The model's read when it has one for this exact title, else the rules.
    const cached = fitsBy.get(r.id);
    const got = cached && cached.title === r.title ? cached.fit : ruleFit(r.title, area === 'work', (r.created_at ?? today).slice(0, 10));
    // "Book a follow-up with Sam" is the owner's to do, even when the model calls it an event.
    const read = got.setting === 'event' && notReallyEvent(r.title) ? { ...got, setting: (area === 'work' ? 'work' : 'desk') as Setting } : got;
    // Work stays in work hours however short it is.
    let fit = area === 'work' && !['work', 'watch', 'event', 'together'].includes(read.setting) ? { ...read, setting: 'work' as const } : read;
    if (fit.setting === 'work' && !work) fit = { ...fit, setting: 'desk' };
    const stated = r.duration_minutes && r.duration_minutes > 0 ? r.duration_minutes : 0;
    const minutes = Math.max(10, Math.ceil((stated || fit.minutes || wordsMinutes(r.title)) / 5) * 5);
    return { key, title: r.title.length > 90 ? `${r.title.slice(0, 87).replace(/\s+\S*$/, '')}…` : r.title, minutes, area,
      setting: fit.setting, ...(fit.with ? { with: fit.with } : {}), ...(fit.onDay ? { onDay: fit.onDay } : {}),
      ...(dueDay ? { dueDay } : {}), ...(dueMs != null && Number.isFinite(dueMs) ? { dueMs } : {}), needsYou: r.priority === 'urgent' || r.priority === 'high', ...(notBefore ? { notBefore } : {}) };
  });
}

/** Size what the model hasn't read yet, in the background (TASK_FIT_MODEL=on only); the next read uses it. */
function refineSoon(): void {
  if (!fitModelOn()) return;
  try {
    const rows = q.prepare(OPEN_SQL()).all() as Array<{ id: number; title: string; group_id: string; created_at: string | null }>;
    void refineFits(rows.map((r) => ({ id: r.id, title: r.title, created: (r.created_at ?? '').slice(0, 10), isWork: areaOf(r.title, r.group_id) === 'work' })))
      .catch((err) => console.warn('[day-fit] sizing:', err instanceof Error ? err.message : err));
  } catch (err) { console.warn('[day-fit] sizing:', err instanceof Error ? err.message : err); }
}

function keptRows(): Placement[] {
  table();
  return (q.prepare(`SELECT key, start_ms, end_ms, minutes, locked, off, boost, not_before FROM schedule_blocks`).all() as Array<{ key: string; start_ms: number | null; end_ms: number | null; minutes: number | null; locked: number; off: number; boost: number; not_before: number | null }>)
    .map((r) => ({ key: r.key, startMs: r.start_ms ?? 0, endMs: r.end_ms ?? 0, minutes: r.minutes ?? 0, locked: !!r.locked, off: !!r.off, boost: !!r.boost, ...(r.not_before ? { notBefore: r.not_before } : {}) }));
}

function save(out: PlanOut, kept: Placement[], tasks: FitTask[]): void {
  const open = new Set(tasks.map((t) => t.key));
  const keepOff = kept.filter((k) => k.off && open.has(k.key));
  q.transaction(() => {
    q.prepare(`DELETE FROM schedule_blocks`).run();
    const put = q.prepare(`INSERT INTO schedule_blocks (key, start_ms, end_ms, minutes, locked, off, boost, not_before) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`);
    for (const p of out.placements) put.run(p.key, p.startMs, p.endMs, p.minutes, p.locked ? 1 : 0, 0, p.notBefore ?? null);
    for (const k of keepOff) put.run(k.key, null, null, k.minutes, 0, 1, null);
  })();
}

export interface Schedule extends PlanOut { calendarOk: boolean; line: string }

/** The fitted week. Plans on every read (cheap), keeps what still holds, saves the result. */
export async function schedule(days = 7, nowMs = Date.now()): Promise<Schedule> {
  table();
  const n = Math.min(Math.max(Math.round(days) || 7, 1), 14);
  const today = ymdOf(nowMs);
  const hours = hoursFromEnv();
  let ev: DayEvent[] = [];
  let calendarOk = true;
  try { const r = await dayEvents(new Date(localAt(today, 0)), new Date(localAt(addDays(today, n), 0))); ev = r.events; calendarOk = r.ok; } catch { calendarOk = false; }
  // "Not for me" events and the copies of a doubled appointment are off the plan, so their time is open.
  const moves = await import('./agenda-moves.js');
  const { withoutHiddenCopies } = await import('./clash-fix.js');
  const split = moves.splitHidden(withoutHiddenCopies(ev), nowMs);
  const tasks = openTasks(nowMs, hours);
  refineSoon();
  const kept = keptRows();
  const out = planDays({ nowMs, days: n, events: split.shown, tasks, kept, hours });
  save(out, kept, tasks);
  const { heardFor } = await import('./day-shape.js');
  for (const d of out.days) {
    const hid = split.hidden.filter((e) => (e.allDay ? e.start.slice(0, 10) : ymdOf(Date.parse(e.start))) === d.date);
    if (hid.length) d.hidden = hid.map((e) => ({ title: e.title, start: e.start }));
    const plans = heardFor(d.date, nowMs).map((p) => ({ at: p.at, title: p.note }));
    if (plans.length) d.plans = plans;
  }
  return { ...out, calendarOk, line: out.days[0]?.load.line ?? '' };
}

// ── The plan as text ───────────────────────────────────────────────────────

const span = (s: string, e: string) => `${clock(Date.parse(s))}–${clock(Date.parse(e))}`;
const idOf = (key: string) => key.replace(/^task:/, '#');

/** The fitted days in plain lines for the owner: each day's timeline, what didn't fit, and what's kept off. */
export function planText(s: Schedule, showDays = 3, nowMs = Date.now()): string {
  const out: string[] = [];
  if (!s.calendarOk) out.push("(The calendar didn't load, so this is tasks only.)");
  const today = ymdOf(nowMs);
  for (const d of s.days.slice(0, Math.max(1, showDays))) {
    const head = d.date === today ? 'Today' : d.date === addDays(today, 1) ? 'Tomorrow' : dayName(d.date);
    out.push(`${head} (${dayName(d.date)}): ${d.load.line}${d.overdueSince ? ` Overdue since ${dayName(d.overdueSince)}.` : ''}`);
    for (const a of d.allDay) out.push(`- All day: ${a.title}`);
    for (const it of d.items) {
      if (it.kind === 'event') out.push(`- ${span(it.start, it.end)} ${it.title}${it.where ? ` (${it.where})` : ''}`);
      else if (it.kind === 'task') out.push(`- ${clock(Date.parse(it.start))} ${it.title} [task ${idOf(it.key!)}] · ${it.why}${it.late ? ' · late' : ''}${it.locked ? ' · locked' : ''}`);
      else out.push(`- ${span(it.start, it.end)} open`);
    }
    for (const p of d.plans ?? []) out.push(`- Heard${p.at ? ` (${clock(Date.parse(p.at))})` : ''}: ${p.title}`);
    if (d.didntFit.length) out.push(`  Won't fit: ${d.didntFit.map((m) => `${m.title} [task ${idOf(m.key)}]${m.placedAt ? ` (moves to ${whenLine(Date.parse(m.placedAt), nowMs)})` : m.reason ? ` (${m.reason})` : ''}`).join('; ')}`);
    if (d.hidden?.length) out.push(`  ${d.hidden.length} hidden (not for you): ${d.hidden.map((h) => h.title).join(', ')}`);
  }
  if (s.unplaced.length) out.push(`No room this week: ${s.unplaced.slice(0, 6).map((m) => `${m.title} [task ${idOf(m.key)}] (${m.reason})`).join('; ')}`);
  if (s.off.length) out.push(`Kept off the schedule: ${s.off.slice(0, 6).map((m) => `${m.title} [task ${idOf(m.key)}] (${m.reason})`).join('; ')}`);
  return out.join('\n');
}

// ── What the owner does with it ────────────────────────────────────────────

function upsert(key: string, set: Partial<{ start_ms: number | null; end_ms: number | null; minutes: number; locked: number; off: number; boost: number; not_before: number | null }>): void {
  table();
  q.prepare(`INSERT OR IGNORE INTO schedule_blocks (key) VALUES (?)`).run(key);
  for (const [col, v] of Object.entries(set)) q.prepare(`UPDATE schedule_blocks SET ${col} = ?, updated_at = datetime('now') WHERE key = ?`).run(v, key);
}
function where(s: Schedule, key: string): Placement | undefined { return s.placements.find((p) => p.key === key); }
function known(key: string, nowMs: number): FitTask {
  const t = openTasks(nowMs).find((x) => x.key === key);
  if (!t) throw new Error('not_open');
  return t;
}

/** Put this one in the next open window (ahead of anything not locked). */
export async function fitTask(key: string, nowMs = Date.now()): Promise<{ key: string; start?: string; end?: string; line: string }> {
  const t = known(key, nowMs);
  upsert(key, { off: 0, boost: 1, locked: 0, start_ms: null, end_ms: null, not_before: null });
  const s = await schedule(7, nowMs);
  const p = where(s, key);
  return p ? { key, start: iso(p.startMs), end: iso(p.endMs), line: `${t.title}: ${whenLine(p.startMs, nowMs)}.` } : { key, line: `No open time this week for ${t.title}.` };
}

/** A focus block (default 25 minutes) for this task in the first open stretch that holds it, locked there. */
export async function focusBlock(key: string, minutes = 25, nowMs = Date.now()): Promise<{ key: string; start?: string; end?: string; line: string }> {
  const t = known(key, nowMs);
  const s = await schedule(7, nowMs);
  for (const d of s.days) for (const it of d.items) {
    if (it.kind !== 'free') continue;
    const start = ceil5(Math.max(Date.parse(it.start), nowMs));
    if (Date.parse(it.end) - start < minutes * MIN) continue;
    upsert(key, { off: 0, locked: 1, boost: 0, start_ms: start, end_ms: start + minutes * MIN, minutes, not_before: null });
    await schedule(7, nowMs);
    return { key, start: iso(start), end: iso(start + minutes * MIN), line: `${minutes} minutes on ${t.title}: ${whenLine(start, nowMs)}.` };
  }
  return { key, line: `No open ${minutes} minutes this week for ${t.title}.` };
}

/** Start over: everything not locked is placed again, most urgent first. */
export async function replan(nowMs = Date.now()): Promise<{ line: string; overMin: number; schedule: Schedule }> {
  table();
  q.prepare(`DELETE FROM schedule_blocks WHERE locked = 0 AND off = 0 AND not_before IS NULL`).run();
  q.prepare(`UPDATE schedule_blocks SET start_ms = NULL, end_ms = NULL WHERE locked = 0 AND off = 0`).run();
  const s = await schedule(7, nowMs);
  const d = s.days[0];
  return { line: `Replanned. ${d?.load.line ?? ''}`.trim(), overMin: d?.load.overMin ?? 0, schedule: s };
}

/** The owner picks the time: a moment ("2026-11-06T19:00:00Z"), or next / tomorrow / none (off the schedule). */
export async function moveTask(key: string, to: string, nowMs = Date.now()): Promise<{ key: string; start?: string; line: string }> {
  const t = known(key, nowMs);
  if (to === 'next') return fitTask(key, nowMs);
  if (to === 'none') {
    upsert(key, { off: 1, locked: 0, boost: 0, start_ms: null, end_ms: null });
    await schedule(7, nowMs);
    return { key, line: `Off the schedule: ${t.title}.` };
  }
  if (to === 'tomorrow') {
    upsert(key, { off: 0, locked: 0, boost: 0, start_ms: null, end_ms: null, not_before: localAt(addDays(ymdOf(nowMs), 1), 0) });
    const s = await schedule(7, nowMs);
    const p = where(s, key);
    return { key, ...(p ? { start: iso(p.startMs) } : {}), line: p ? `${t.title}: ${whenLine(p.startMs, nowMs)}.` : `No open time tomorrow or after for ${t.title}.` };
  }
  const at = Date.parse(to);
  if (!Number.isFinite(at)) throw new Error('bad_start');
  const start = Math.round(at / (5 * MIN)) * 5 * MIN;
  upsert(key, { off: 0, locked: 1, boost: 0, start_ms: start, end_ms: start + t.minutes * MIN, minutes: t.minutes, not_before: null });
  await schedule(7, nowMs);
  return { key, start: iso(start), line: `${t.title}: ${whenLine(start, nowMs)}. Locked there.` };
}

/** Keep it where it is (or let it move again). */
export async function lockTask(key: string, locked = true, nowMs = Date.now()): Promise<{ key: string; locked: boolean; line: string }> {
  const t = known(key, nowMs);
  const s = await schedule(7, nowMs);
  const p = where(s, key);
  if (!p) return { key, locked: false, line: `${t.title} isn't on the schedule yet. Fit it first.` };
  upsert(key, { locked: locked ? 1 : 0, start_ms: p.startMs, end_ms: p.endMs, minutes: p.minutes });
  return { key, locked, line: locked ? `Locked at ${whenLine(p.startMs, nowMs)}.` : 'Unlocked. It can move again.' };
}

/** Used in tests: forget every saved placement. */
export function clearSchedule(): void { table(); q.prepare(`DELETE FROM schedule_blocks`).run(); }

