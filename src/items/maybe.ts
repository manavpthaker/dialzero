// The quiet "maybe" items (state proposed): a possible to-do inside small talk, a care note or an automated reminder.
// They are kept and searchable (search_items finds them) but never on the owner's list, in a check-in or in the
// waiting block: every reader lists only needs_you, waiting, working, scheduled and awake snoozed items. A real ask on
// one makes it real (src/items/ingest.ts). Here: the maybe rate, and the owner's own corrections (labels).
import db from '../db.js';
import { ensureItems } from './store.js';

/** More maybes a day than this reads as noise in the extractor (shown in the log summary). */
export const MAYBE_DAILY_FLAG = 5;

/** Maybes made in [from, to], per day and as a share of the signals read. */
export function maybeRate(signals: number, from: string, to: string): { maybes: number; signals: number; share: number; per_day: number; flag: boolean } {
  ensureItems();
  const maybes = (db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE type = 'created' AND at >= ? AND at <= ? AND json_extract(data, '$.state') = 'proposed'").get(from, to) as { n: number }).n;
  const days = Math.max(1, (Date.parse(to) - Date.parse(from)) / 86_400_000);
  const perDay = Math.round((maybes / days) * 10) / 10;
  return { maybes, signals, share: signals ? Math.round((maybes / signals) * 1000) / 1000 : 0, per_day: perDay, flag: perDay > MAYBE_DAILY_FLAG };
}

/** The open maybes, oldest first. */
export function openMaybes(limit = 50): Array<{ id: string; title: string; created_at: string }> {
  ensureItems();
  return db.prepare("SELECT id, title, created_at FROM items WHERE state = 'proposed' ORDER BY created_at LIMIT ?").all(limit) as Array<{ id: string; title: string; created_at: string }>;
}

/** The owner's own corrections, newest first (renames, "no reply needed"), for rules to learn from. */
export function recentLabels(limit = 20): Array<{ kind: string; before: string | null; after: string | null; origin: string | null; at: string }> {
  ensureItems();
  return db.prepare('SELECT kind, before, after, origin, at FROM item_labels ORDER BY at DESC LIMIT ?').all(limit) as Array<{ kind: string; before: string | null; after: string | null; origin: string | null; at: string }>;
}
