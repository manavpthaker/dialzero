// The calendar as the day plan reads it (src/day-fit.ts, src/clash-fix.ts): Google Calendar events through
// src/tools/calendar.ts listRawEvents (cancellations the assistant knows about are already gone), in one small shape.
// Tests swap the source with setDayEvents.
import type { calendar_v3 } from 'googleapis';

export interface DayEvent {
  title: string;
  /** ISO time, or YYYY-MM-DD for an all-day event. */
  start: string;
  end?: string;
  allDay: boolean;
  where?: string;
  /** The owner set it up (organizer is them): easier for them to move. */
  self?: boolean;
  /** Other people on it, by first name or email (never the owner). */
  guests?: string[];
  /** Marked optional for the owner. */
  optional?: boolean;
  /** Google's id for the series (recurringEventId) or the event. */
  id?: string;
}

export function toDayEvent(e: calendar_v3.Schema$Event): DayEvent | null {
  const start = e.start?.dateTime ?? e.start?.date;
  if (!e.summary || !start) return null;
  const allDay = !e.start?.dateTime;
  const me = (e.attendees ?? []).find((a) => a.self);
  const guests = (e.attendees ?? []).filter((a) => !a.self && !a.resource)
    .map((a) => (a.displayName?.trim() || a.email?.trim() || '').split(/\s+/)[0]).filter(Boolean).slice(0, 8);
  return {
    title: e.summary.trim(), start, allDay,
    ...(e.end?.dateTime ? { end: e.end.dateTime } : {}),
    ...(e.location ? { where: e.location.split('\n')[0].slice(0, 80) } : {}),
    ...(e.organizer?.self || e.creator?.self ? { self: true } : {}),
    ...(guests.length ? { guests } : {}),
    ...(me?.optional ? { optional: true } : {}),
    ...(e.recurringEventId || e.id ? { id: e.recurringEventId ?? e.id! } : {}),
  };
}

export type EventSource = (from: Date, until: Date) => Promise<{ events: DayEvent[]; ok: boolean }>;

const realSource: EventSource = async (from, until) => {
  if (!process.env.GOOGLE_CALENDAR_REFRESH_TOKEN?.trim()) return { events: [], ok: false };
  try {
    const { listRawEvents } = await import('./tools/calendar.js');
    const raw = await listRawEvents(from.toISOString(), until.toISOString());
    return { events: raw.map(toDayEvent).filter((e): e is DayEvent => !!e), ok: true };
  } catch (err) {
    console.warn('[day-plan] calendar:', err instanceof Error ? err.message : err);
    return { events: [], ok: false };
  }
};
let source: EventSource = realSource;
/** Tests swap the calendar for a stub (null puts the real one back). */
export function setDayEvents(fn: EventSource | null): void { source = fn ?? realSource; }
export function dayEvents(from: Date, until: Date): Promise<{ events: DayEvent[]; ok: boolean }> { return source(from, until); }
