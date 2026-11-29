// Open windows for an appointment (src/offer-to-book.ts): the hours this kind of place sees people (lib/bookable.ts
// slot groups), minus the owner's calendar events with 10 minutes clear on each side, from tomorrow on, never on a
// day they're away. Pure: the events come in, nothing is read here.
// (A later day planner could share these windows; this file keeps the booking offer free of it.)

import { getTimezone } from '../config.js';
import { localDayStartUtc, localYmd } from './time.js';
import type { Bookable } from './bookable.js';

const MIN = 60_000;
const DAY = 86_400_000;
/** Minutes kept clear around an event. */
const BUFFER_MIN = 10;
/** The longest window offered, so "any time Saturday" doesn't read as one. */
const MAX_WINDOW_MIN = 150;
const AWAY = /\b(trip|travel|vacation|away|ooo|out of office|flight|hotel|holiday)\b/i;

export interface BookEvent {
  title: string;
  /** ISO time, or YYYY-MM-DD for an all-day event. */
  start: string;
  /** ISO time, or the exclusive end date of an all-day event. */
  end?: string;
  allDay: boolean;
}

export interface Slot { startMs: number; endMs: number }

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dowOf = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

/** The instant of a local wall-clock time (minutes after midnight) on a local day. */
export function localAt(ymd: string, minutes: number): number {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  // The offset at that time of day (right across a clock change), not at midnight.
  const guess = localDayStartUtc(ymd).getTime() + minutes * MIN;
  const shown = new Intl.DateTimeFormat('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(guess));
  const sh = Number(shown.find((p) => p.type === 'hour')?.value ?? h) % 24;
  const sm = Number(shown.find((p) => p.type === 'minute')?.value ?? m);
  return guess - ((sh * 60 + sm) - minutes) * MIN;
}

/** Google Calendar events as BookEvents (raw `listRawEvents` rows). */
export function toBookEvents(raw: Array<{ summary?: string | null; start?: { dateTime?: string | null; date?: string | null } | null; end?: { dateTime?: string | null; date?: string | null } | null; transparency?: string | null }>): BookEvent[] {
  return raw.filter((e) => (e.start?.dateTime || e.start?.date) && e.transparency !== 'transparent').map((e) => ({
    title: e.summary ?? '',
    start: (e.start!.dateTime ?? e.start!.date)!,
    ...(e.end?.dateTime || e.end?.date ? { end: (e.end!.dateTime ?? e.end!.date)! } : {}),
    allDay: !e.start!.dateTime,
  }));
}

/** An all-day event covers this day (a trip from Friday to Monday covers Saturday). */
function coversDay(e: BookEvent, ymd: string): boolean {
  const s = e.start.slice(0, 10);
  const x = e.end ? e.end.slice(0, 10) : addDays(s, 1);
  return s <= ymd && ymd < x;
}

/**
 * Open windows in the next `days` days that fit the visit and the drive: best slot group first, then soonest.
 * Never today (the call or the booking comes first), never across an event, never on a day the owner is away.
 */
export function openSlots(b: Pick<Bookable, 'minutes' | 'travel' | 'slots'>, events: BookEvent[], nowMs: number, days = 6): Slot[] {
  const today = localYmd(new Date(nowMs));
  const block = b.minutes + 2 * b.travel;
  const busy = events.filter((e) => !e.allDay && e.end).map((e) => ({ s: Date.parse(e.start) - BUFFER_MIN * MIN, x: Date.parse(e.end!) + BUFFER_MIN * MIN }))
    .filter((e) => Number.isFinite(e.s) && Number.isFinite(e.x));
  const out: Array<Slot & { rank: number }> = [];
  for (let i = 1; i <= days; i++) {
    const ymd = addDays(today, i);
    if (events.some((e) => e.allDay && coversDay(e, ymd) && AWAY.test(e.title))) continue;
    const dow = dowOf(ymd);
    b.slots.forEach((g, rank) => {
      if (!g.days.includes(dow)) return;
      for (const [a, z] of g.spans) {
        // The span, cut by every event on it.
        let free: Slot[] = [{ startMs: localAt(ymd, a), endMs: localAt(ymd, z) }];
        for (const e of busy) {
          free = free.flatMap((f) => (e.x <= f.startMs || e.s >= f.endMs ? [f] : [
            ...(e.s > f.startMs ? [{ startMs: f.startMs, endMs: e.s }] : []),
            ...(e.x < f.endMs ? [{ startMs: e.x, endMs: f.endMs }] : []),
          ]));
        }
        for (const f of free) {
          if (f.startMs <= nowMs || f.endMs - f.startMs < block * MIN) continue;
          out.push({ startMs: f.startMs, endMs: Math.min(f.endMs, f.startMs + Math.max(block, MAX_WINDOW_MIN) * MIN), rank });
        }
      }
    });
  }
  return out.sort((x, y) => x.rank - y.rank || x.startMs - y.startMs).map(({ startMs, endMs }) => ({ startMs, endMs }));
}

/** Up to `n` windows, each on its own day, leaving out ones already offered. Soonest first. */
export function pickSlots(all: Slot[], n = 2, not: Slot[] = []): Slot[] {
  const out: Slot[] = [];
  const day = (s: Slot) => localYmd(new Date(s.startMs));
  for (const s of all) {
    if (out.length >= n) break;
    if (not.some((x) => x.startMs === s.startMs) || out.some((x) => day(x) === day(s))) continue;
    out.push(s);
  }
  return out.sort((a, c) => a.startMs - c.startMs);
}

const fmt = (ms: number, o: Intl.DateTimeFormatOptions) => new Date(ms).toLocaleString('en-US', { timeZone: getTimezone(), ...o });
const clock = (ms: number) => fmt(ms, { hour: 'numeric', minute: '2-digit' });
const meridiem = (ms: number) => clock(ms).slice(-2);
export const weekdayOf = (ms: number) => fmt(ms, { weekday: 'short' });
export const monthDayOf = (ms: number) => fmt(ms, { month: 'short', day: 'numeric' });

/** "Sat 1:00–2:30 PM", "Sat 11:30 AM–1:00 PM". */
export function slotLabel(w: Slot): string {
  const same = meridiem(w.startMs) === meridiem(w.endMs);
  return `${weekdayOf(w.startMs)} ${same ? clock(w.startMs).slice(0, -3) : clock(w.startMs)}–${clock(w.endMs)}`;
}

/** For the call or the site: when the visit itself may start, with the drive taken off both ends. */
export function visitWindow(b: Pick<Bookable, 'minutes' | 'travel'>, w: Slot): string {
  const first = w.startMs + b.travel * MIN;
  const last = w.endMs - (b.travel + b.minutes) * MIN;
  const day = `${weekdayOf(w.startMs)} ${monthDayOf(w.startMs)}`;
  return last <= first ? `${day} at ${clock(first)}` : `${day}, starting between ${clock(first)} and ${clock(last)}`;
}
