// Prep-day lines the owner checks off by text ("chopped the onions": meal_prep with done). A check
// is kept per prep day and line, so the family morning line and meal_prep agree. A line is named by
// its group and its words: if a plan change rewrites a line ("Chop 3 onions" becomes "Chop 4
// onions"), it's a new step to do and starts unchecked.

import { createHash } from 'node:crypto';
import db from './db.js';

/** The groups with something to do now. "On the day" and "waits on food on its way" aren't checkable. */
export const PREP_CHECK_GROUPS = ['thaw', 'cook', 'chop', 'ahead'] as const;
export type PrepCheckGroup = (typeof PREP_CHECK_GROUPS)[number];

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS meal_prep_checks (
    day TEXT NOT NULL,
    line TEXT NOT NULL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL,
    by_user TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (day, line)
  )`);
  ready = true;
}

export function prepLineId(group: PrepCheckGroup, text: string): string {
  return `${group}-${createHash('sha1').update(text).digest('hex').slice(0, 12)}`;
}

/** Line ids checked off for one prep day. */
export function prepDone(day: string): Set<string> {
  ensure();
  const rows = db.prepare('SELECT line FROM meal_prep_checks WHERE day = ? AND done = 1').all(day) as Array<{ line: string }>;
  return new Set(rows.map((r) => r.line));
}

/** Sets a line's state (not a toggle), so saying it twice lands the same. */
export function setPrepCheck(day: string, line: string, text: string, done: boolean, by: string): void {
  ensure();
  db.prepare(`INSERT INTO meal_prep_checks (day, line, text, done, by_user, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (day, line) DO UPDATE SET text = excluded.text, done = excluded.done, by_user = excluded.by_user, updated_at = excluded.updated_at`)
    .run(day, line, text, done ? 1 : 0, by);
}
