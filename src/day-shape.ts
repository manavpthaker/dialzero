// What a day holds besides its tasks: meetings that overlap (src/clash-fix.ts offers the fix) and plans the
// assistant heard (Omi's "plan" facts, src/omi-sync.ts) that name that day. Plain code, no model.
// Holds that don't need the owner (focus blocks, out of office, travel time, lunch holds) and long background
// blocks (6 hours or more, like a whole-day conference block) never count as a clash.

import db from './db.js';
import type { DayEvent } from './day-events.js';
import { MIN, clock, localAt, partsAt } from './lib/day-clock.js';

export interface ClashEv { e: DayEvent; s: number; x: number }

const short = (t: string) => t.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

const timed = (events: DayEvent[], ymd: string): ClashEv[] => events
  .filter((e) => !e.allDay && partsAt(Date.parse(e.start)).ymd === ymd)
  .map((e) => ({ e, s: Date.parse(e.start), x: e.end ? Date.parse(e.end) : Date.parse(e.start) + 30 * MIN }))
  .filter((t) => Number.isFinite(t.s) && t.x > t.s)
  .sort((a, b) => a.s - b.s);

/** Blocks that hold time but don't need the owner there. */
export const SOFT = /\b(hold|focus|block|ooo|out of office|commute|travel time|lunch)\b/i;
export const LONG_BLOCK_MS = 6 * 3_600_000;

/** Timed events that need the owner on a day, in order (no holds, no long background blocks). */
export function busyOn(events: DayEvent[], ymd: string): ClashEv[] {
  return timed(events, ymd).filter((t) => t.x - t.s < LONG_BLOCK_MS && !SOFT.test(t.e.title));
}

/** The overlapping pairs: a starts first, b starts during it. */
export function clashPairs(events: DayEvent[], ymd: string): Array<{ a: ClashEv; b: ClashEv }> {
  const day = busyOn(events, ymd);
  const out: Array<{ a: ClashEv; b: ClashEv }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < day.length; i++) {
    for (let j = i + 1; j < day.length; j++) {
      const a = day[i]!, b = day[j]!;
      if (b.s >= a.x) break;
      const k = `${a.e.title}|${b.e.title}`;
      if (seen.has(k) || a.e.title === b.e.title) continue;
      seen.add(k);
      out.push({ a, b });
    }
  }
  return out;
}

/** "Standup at 9:30 AM is during Dentist (9:00 AM–10:00 AM)". */
export function clashNote(p: { a: ClashEv; b: ClashEv }): string {
  return `${short(p.b.e.title)} at ${clock(p.b.s)} is during ${short(p.a.e.title)} (${clock(p.a.s)}–${clock(p.a.x)})`;
}

// ── Plans heard ─────────────────────────────────────────────────────────────

export interface HeardPlan { subject: string; object: string; source: string }
let heardDep: ((ymd: string, nowMs: number) => HeardPlan[]) | null = null;
/** Tests: the heard plans (null reads the facts table). */
export function setHeardPlans(fn: ((ymd: string, nowMs: number) => HeardPlan[]) | null): void { heardDep = fn; }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** The plan's words name this day: "2026-11-12", or "Nov 12" / "November 12th". An undated plan can't be placed. */
export function namesDay(text: string, ymd: string): boolean {
  if (text.includes(ymd)) return true;
  const [, mm, dd] = ymd.split('-').map(Number);
  const mon = MONTHS[mm - 1];
  return new RegExp(`\\b${mon}[a-z]*\\.?\\s+0?${dd}(?:st|nd|rd|th)?\\b`, 'i').test(text);
}

function heardPlans(ymd: string, nowMs: number): HeardPlan[] {
  if (heardDep) return heardDep(ymd, nowMs);
  try {
    const since = new Date(nowMs - 14 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    return (db.prepare(`SELECT subject, object, source FROM facts WHERE active = 1 AND predicate = 'plan' AND created_at >= ?
      AND (valid_until IS NULL OR valid_until >= ?) ORDER BY created_at DESC LIMIT 40`).all(since, ymd) as HeardPlan[])
      .filter((p) => namesDay(p.object, ymd));
  } catch { return []; }
}

export interface Heard { at: string; note: string }

/** Plans heard for this day, with their time when the words give one ("at 9:30 AM", "T09:30"). */
export function heardFor(ymd: string, nowMs: number): Heard[] {
  const out: Heard[] = [];
  const seen = new Set<string>();
  for (const p of heardPlans(ymd, nowMs)) {
    const t = p.object.match(new RegExp(`${ymd}T(\\d{2}):(\\d{2})`));
    const w = t ? null : p.object.match(/\bat (\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
    const wMin = w ? ((Number(w[1]) % 12) + (w[3].toLowerCase() === 'pm' ? 12 : 0)) * 60 + Number(w[2] ?? 0) : null;
    const at = t ? new Date(localAt(ymd, Number(t[1]) * 60 + Number(t[2]))).toISOString() : wMin != null ? new Date(localAt(ymd, wMin)).toISOString() : '';
    const note = p.object.replace(/\s*\((?:as of )?\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?\)\s*$/, '').replace(new RegExp(`\\s*on ${ymd}`), '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const k = note.toLowerCase().slice(0, 60);
    if (!note || seen.has(k)) continue;
    seen.add(k);
    out.push({ at, note });
  }
  return out.sort((a, b) => (a.at || '9').localeCompare(b.at || '9')).slice(0, 6);
}
