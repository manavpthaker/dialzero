// The guard for everything that acts in the world on its own. The owner closes or drops things on their list (items:
// "X done", "stop X", "clear X"), but the callers, emailers and runners still work from their own tables. Each one asks
// stillWanted() at the moment it acts, just before the side effect: an item the owner closed (done, dropped or
// dismissed, by their word or a source they stopped) stops it, with one actor_stop event on the item and one log line.
// No item, an open one, or one closed only because its own row finished means go. It never throws; on any error it
// says go, so it can never break sending.
// ACTOR_GUARD=off (or ITEMS_ENABLED=false) turns it off.
import { randomUUID } from 'node:crypto';
import db from '../db.js';
import { itemsOn } from './follow-hook.js';
import { ensureItems, isoNow, type ItemRow } from './store.js';

export interface GuardResult { go: boolean; why?: string; item?: string }

const CLOSED = new Set(['done', 'dropped', 'dismissed']);
export const actorGuardOn = () => itemsOn() && (process.env.ACTOR_GUARD ?? 'on').trim().toLowerCase() !== 'off';

function itemFor(ref: string): Pick<ItemRow, 'id' | 'state'> | undefined {
  return (db.prepare('SELECT id, state FROM items WHERE legacy_ref = ? ORDER BY updated_at DESC LIMIT 1').get(ref)
    ?? db.prepare('SELECT i.id, i.state FROM items i JOIN item_evidence e ON e.item_id = i.id WHERE e.ref = ? ORDER BY i.updated_at DESC LIMIT 1').get(ref)) as Pick<ItemRow, 'id' | 'state'> | undefined;
}

const one = <T>(sql: string, ...a: unknown[]): T | undefined => { try { return db.prepare(sql).get(...a) as T | undefined; } catch { return undefined; } };
/**
 * The refs plus the task each one is for (a job started for a task, an email loop filed as a task), task refs last.
 * Only tasks: a call's own proposal or a follow-up's parent finishing is not the owner closing the work. Never throws.
 */
export function withTasks(refs: Array<string | null | undefined>): string[] {
  const own = refs.filter((r): r is string => typeof r === 'string' && /^[a-z_]+:\S/.test(r));
  const tasks: string[] = [];
  for (const r of own) {
    const m = /^(job|email_open_loops):(\d+)$/.exec(r);
    if (!m) continue;
    const ref = m[1] === 'job'
      ? one<{ ref: string | null }>('SELECT ref FROM jobs WHERE id = ?', Number(m[2]))?.ref
      : (() => { const t = one<{ task_id: number | null }>('SELECT task_id FROM email_open_loops WHERE id = ?', Number(m[2]))?.task_id; return t ? `task:${t}` : null; })();
    if (ref && /^task:\d+$/.test(ref)) tasks.push(ref);
  }
  return [...new Set([...own, ...tasks])];
}

/**
 * Is the work behind these refs still wanted? The first ref that has an item decides (pass the most specific ref
 * first). A closed item → go:false, one actor_stop event on it and one log line. `closed` narrows which states stop
 * this actor.
 */
export function stillWanted(refs: string[], actor: string, what: string, opts: { closed?: readonly string[] } = {}): GuardResult {
  try {
    if (!actorGuardOn()) return { go: true, why: 'guard off' };
    ensureItems();
    const list = [...new Set(refs.filter((r) => typeof r === 'string' && r.trim()))];
    for (const ref of list) {
      const it = itemFor(ref);
      if (!it) continue;
      if (!(opts.closed ? opts.closed.includes(it.state) : CLOSED.has(it.state))) return { go: true, item: it.id };
      // Only the owner's close stops work: a close that followed the work's own row (a proposal marked done when its
      // runner took it over) is not the owner saying stop.
      if (!ownersClose(it.id)) return { go: true, item: it.id, why: 'closed by its own work' };
      const why = `item ${it.id} is ${it.state}`;
      db.prepare(`INSERT INTO item_events (item_id, type, by, reason, evidence_id, data, at, source, source_event_key)
        VALUES (?, 'actor_stop', 'rule', ?, ?, ?, ?, 'actor-guard', ?)`)
        .run(it.id, `stopped ${actor}: ${what}`.slice(0, 500), ref, JSON.stringify({ actor, what, refs: list }), isoNow(), `${actor}:${Date.now()}:${randomUUID()}`);
      console.log(`[actor-guard] stopped ${actor}: ${what} (${why})`);
      return { go: false, why, item: it.id };
    }
    return { go: true };
  } catch (err) {
    console.error(`[actor-guard] check failed for ${actor} (${what}); letting it act:`, err instanceof Error ? err.message : err);
    return { go: true, why: 'guard error' };
  }
}

/** The item's latest close was the owner's: their word (by owner, or the assistant on their words), or their standing
 *  rule (a source they said to stop, src/items/clear.ts). */
function ownersClose(itemId: string): boolean {
  const e = db.prepare("SELECT by, source, data FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(itemId) as { by: string; source: string; data: string | null } | undefined;
  if (!e) return false;
  if (e.by === 'owner' || e.source === 'source-block') return true;
  try { return (JSON.parse(e.data ?? '{}') as { ownWords?: boolean }).ownWords === true; } catch { return false; }
}

/** The note an old row carries when the guard stopped it. */
export const CLOSED_NOTE = 'The owner closed it on their list.';
