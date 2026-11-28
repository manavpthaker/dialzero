// What's open comes from items. Everything that lists open work (whats_going_on, the check-ins, the waiting block in
// every reply, the morning list, the task readers in db.ts) asks here. The old tables keep the working details (a
// job's ask, a call's state, a task's due date); whether a thing is OPEN is its item's say.
//
// The rule for one old row:
//   its own item (legacy_ref)   a closed or snoozed item hides an open row (a row closed without telling its item is
//                               caught by the wake's agreement step, src/items/wake.ts, and closes its item).
//   an item it is evidence of   can only hide it: a closed item hides the row; an open one leaves the row to its own status.
//   no item at all              the mirror hasn't made one yet (it does within a minute): the row's own status counts.
// Snoozed items are open but hidden until their snooze is over.
// ITEMS_ENABLED=false: every reader here reads the old rows' own status, exactly as before.
import db, { listErrands, listOpenJobRows, type ErrandRow, type JobRow } from '../db.js';
import { itemsOn } from './follow-hook.js';
import { ensureItems, OPEN_STATES, type ItemRow, type ItemState } from './store.js';

const isOpen = (s: string) => (OPEN_STATES as string[]).includes(s);
const NOW_ISO = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

/**
 * SQL for a tasks row (`alias` is the tasks table's name or alias): its own item hasn't closed it or snoozed it.
 * Added to the open-task queries in db.ts, so a task the owner closed through the list never comes back in a reminder.
 */
export function taskStillOpenSql(alias = 'tasks'): string {
  if (!itemsOn()) return '1';
  ensureItems();
  const ref = `'task:' || ${alias}.id`;
  return `NOT EXISTS (SELECT 1 FROM items oi WHERE oi.legacy_ref = ${ref} AND (oi.state IN ('done','dropped','dismissed')
    OR (oi.state = 'snoozed' AND oi.snooze_until IS NOT NULL AND oi.snooze_until > ${NOW_ISO}))
    AND NOT EXISTS (SELECT 1 FROM items o2 WHERE o2.legacy_ref = ${ref} AND o2.id <> oi.id AND o2.state IN ('proposed','needs_you','waiting','scheduled','working')))`;
}

export interface Follow { open: boolean; state: ItemState | null; own: boolean }
/** Is the work behind this old row open, by its item? `rowOpen` is the row's own status (it stands with no item). Never throws. */
export function followRef(ref: string, rowOpen: boolean, now = Date.now()): Follow {
  if (!itemsOn()) return { open: rowOpen, state: null, own: false };
  try {
    ensureItems();
    const own = db.prepare('SELECT state, snooze_until FROM items WHERE legacy_ref = ? ORDER BY updated_at DESC').all(ref) as Array<{ state: ItemState; snooze_until: string | null }>;
    if (own.length) {
      const o = own.find((r) => isOpen(r.state)) ?? own[0];
      const snoozed = o.state === 'snoozed' && !(o.snooze_until && Date.parse(o.snooze_until) <= now);
      return { open: isOpen(o.state) && !snoozed, state: o.state, own: true };
    }
    const ev = db.prepare('SELECT i.state FROM items i JOIN item_evidence e ON e.item_id = i.id WHERE e.ref = ?').all(ref) as Array<{ state: ItemState }>;
    if (ev.length) return { open: rowOpen && ev.some((r) => isOpen(r.state)), state: (ev.find((r) => isOpen(r.state)) ?? ev[0]).state, own: false };
    return { open: rowOpen, state: null, own: false };
  } catch (err) {
    console.error(`[open-work] ${ref}:`, err instanceof Error ? err.message : err);
    return { open: rowOpen, state: null, own: false };
  }
}

function followRows<T extends { id: number }>(kind: 'job' | 'errand', listed: T[], now = Date.now()): T[] {
  return listed.filter((r) => followRef(`${kind}:${r.id}`, true, now).open);
}

/** Open jobs, by their items: an open row whose item closed (or snoozed) is hidden. */
export function openJobRows(limit = 60, now = Date.now()): JobRow[] {
  return followRows('job', listOpenJobRows(limit), now);
}
/** Open calls, by their items. */
export function openErrandRows(limit = 20, now = Date.now()): ErrandRow[] {
  return followRows('errand', listErrands({ open: true, limit }), now);
}

/** Kinds that live only in items (no old row): the readers list these next to jobs and calls. */
export const NATIVE_KINDS = ['reply_owed', 'alert', 'source_ask', 'item'];
/**
 * Open items with no old row behind them (a reply owed from email focus, a check only the owner can fix, a
 * "stop making these?" question), awake now. Its own kinds only: to-dos stay in the task list.
 */
export function nativeOpenItems(now = Date.now()): ItemRow[] {
  if (!itemsOn()) return [];
  try {
    ensureItems();
    const rows = db.prepare(`SELECT * FROM items WHERE state IN ('needs_you','waiting','working','snoozed','scheduled') ORDER BY updated_at DESC LIMIT 300`).all() as ItemRow[];
    return rows.filter((r) => !(r.legacy_ref && /^(task|job|action|errand|email_open_loops):\d+$/.test(r.legacy_ref)))
      .filter((r) => r.state !== 'snoozed' || (r.snooze_until != null && Date.parse(r.snooze_until) <= now))
      .filter((r) => r.kind !== 'todo' && r.kind !== 'task');
  } catch (err) {
    console.error('[open-work] native items:', err instanceof Error ? err.message : err);
    return [];
  }
}
