// Loops close themselves when the outcome happens. Plain code, no model. Each outcome is read from the record
// (episodes) and the item's own history, and each close is a rule's, with that evidence:
//   reply    the person it waits on wrote back on its thread, and waiting on them was all that was left
//   replied  only a reply from the owner was owed (email focus), and their own message landed on its thread
//   event    the calendar event it was for ended more than 2 hours ago (a calendar entry in its record, or a scheduled
//            event item whose start time is long past: an event with no end counts an hour long)
//   idle     nothing new on it, or on the work under it, for 14 days, and nothing on it waits on the owner
// There is no "PR merged" rule: nothing in the assistant can check a pull request read-only.
// Every close goes through applyCommand's set_state done with closeDuties, the same path as the owner's done, so the
// duties and the old rows under it agree, and "undo that" (undo_done) puts it back exactly for 7 days.
// Never: money, health or kids (src/memory/sensitivity.ts, on its title or any entry in its record); anything waiting
// on the owner (on their list, or an open duty of their own on an item they own); running work; a snooze.
// AUTO_CLOSE: off (default) | log (write what it would close to logs/auto-close/<day>.jsonl, change nothing) | on.
// AUTO_CLOSE_RULES: which rules may close when on (default reply,replied,event,idle); log mode logs them all.
// It runs as a 15-minute step of the items loop (src/items/wake.ts).
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import db from '../db.js';
import { setAutoClosedLines } from '../jobs.js';
import { tagText } from '../memory/sensitivity.js';
import { ownerId } from '../people/identity.js';
import { applyCommand } from './apply.js';
import { parseRef } from './close.js';
import { registerWakeStep } from './wake.js';
import { counterpartyPersonId, ensureItems, OPEN_STATES, type ItemRow } from './store.js';

export type CloseRule = 'reply' | 'replied' | 'event' | 'idle';
export const RULES: CloseRule[] = ['reply', 'replied', 'event', 'idle'];
export const IDLE_DAYS = 14;
export const EVENT_GRACE_MS = 2 * 3_600_000;
/** An event with only a start time counts this long. */
export const EVENT_LENGTH_MS = 3_600_000;
export const SOURCE = 'auto-close';
const DAY = 86_400_000;

export type Mode = 'off' | 'log' | 'on';
export function mode(): Mode { const v = (process.env.AUTO_CLOSE ?? '').trim().toLowerCase(); return v === 'on' ? 'on' : v === 'log' ? 'log' : 'off'; }
export function rulesOn(): Set<CloseRule> {
  const raw = process.env.AUTO_CLOSE_RULES?.trim();
  if (!raw) return new Set(RULES);
  return new Set(raw.split(',').map((s) => s.trim()).filter((s): s is CloseRule => (RULES as string[]).includes(s)));
}

/** The words kept as the close's reason (and shown in "what are you working on?"). */
export const REASON: Record<CloseRule, string> = {
  reply: 'Closed: reply came',
  replied: 'Closed: you replied',
  event: 'Closed: the event passed',
  idle: `Closed: nothing new in ${IDLE_DAYS} days`,
};

export interface Close { item: string; title: string; rule: CloseRule; evidence: string; why: string }
interface Duty { kind: string; label: string; state: string; slots: string; at: string | null }
interface Ep { id: string; source: string; source_ref: string; thread_ref: string | null; actor_entity_id: string | null; t_ref: string | null; t_end: string | null; body_json: string | null; body_text: string | null; sensitivity_topic: string | null }

const MONEY_KINDS = new Set(['bill', 'spend', 'income', 'order', 'payment', 'money']);
const MONEY_UNSURE = new Set(['payment', 'invoice', 'bill']);
const topicWord = (t: string) => (t === 'finance' ? 'money' : t === 'child' ? 'kids' : 'health');
// Times in this database are ISO, or "YYYY-MM-DD HH:MM:SS" in UTC.
const ms = (t: string | null | undefined) => { if (!t) return NaN; return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`); };

/** Never closed by a rule, whatever happened. */
export function neverClose(it: Pick<ItemRow, 'id' | 'kind' | 'title'>, eps: Ep[] = []): string | null {
  if (MONEY_KINDS.has(it.kind)) return 'money';
  const t = tagText(it.title);
  if (t.topic) return topicWord(t.topic);
  if (t.unsure && MONEY_UNSURE.has(t.unsure)) return 'money';
  for (const e of eps) {
    if (e.sensitivity_topic) return topicWord(e.sensitivity_topic);
    const b = tagText(`${e.body_text ?? ''}`.slice(0, 2000));
    if (b.topic) return topicWord(b.topic);
  }
  return null;
}

function duties(item: string): Duty[] {
  return db.prepare(`SELECT d.kind, d.label, d.state, d.slots,
      (SELECT MIN(e.at) FROM item_events e WHERE e.item_id = d.item_id AND e.type = 'duty' AND json_extract(e.data, '$.label') = d.label) AS at
    FROM item_duties d WHERE d.item_id = ?`).all(item) as Duty[];
}
function episodesOf(item: string): Ep[] {
  try {
    return db.prepare(`SELECT p.id, p.source, p.source_ref, p.thread_ref, p.actor_entity_id, p.t_ref, p.t_end, p.body_json, p.body_text, p.sensitivity_topic
      FROM item_evidence v JOIN episodes p ON p.source_ref = v.ref OR p.id = v.episode_id WHERE v.item_id = ? AND p.deleted_at IS NULL`).all(item) as Ep[];
  } catch { return []; }
}

/** Waiting on the owner: it's on their list, or one of their own duties (primary, reply) is open on an item they own. */
export function waitsOnOwner(it: Pick<ItemRow, 'state' | 'owner'>, ds: Pick<Duty, 'kind' | 'state'>[]): boolean {
  if (it.state === 'needs_you') return true;
  return it.owner === 'owner' && ds.some((d) => d.state === 'open' && (d.kind === 'primary' || d.kind === 'reply'));
}

/** The newest touch of the old rows under it: a job's step, a task's edit, a call, a proposal's move. */
function rowTouched(refs: string[]): number {
  let best = 0;
  const one = (sql: string, id: number) => { try { return (db.prepare(sql).get(id) as { at: string | null } | undefined)?.at ?? null; } catch { return null; } };
  for (const ref of refs) {
    const p = parseRef(ref);
    if (!p) continue;
    const ats = p.kind === 'job' ? [one('SELECT updated_at AS at FROM jobs WHERE id = ?', p.id), one('SELECT MAX(at) AS at FROM job_journal WHERE job_id = ?', p.id)]
      : p.kind === 'task' ? [one('SELECT updated_at AS at FROM tasks WHERE id = ?', p.id)]
      : p.kind === 'errand' ? [one('SELECT updated_at AS at FROM errands WHERE id = ?', p.id)]
      : p.kind === 'action' ? [one('SELECT MAX(COALESCE(executed_at, confirmed_at, proposed_at)) AS at FROM actions WHERE id = ?', p.id)]
      : [];
    for (const a of ats) { const t = ms(a); if (Number.isFinite(t) && t > best) best = t; }
  }
  return best;
}
function lastTouched(it: ItemRow): number {
  const r = db.prepare(`SELECT MAX(at) AS at FROM (
      SELECT at FROM item_events WHERE item_id = ? AND type != 'seen'
      UNION ALL SELECT added_at AS at FROM item_evidence WHERE item_id = ?)`).get(it.id, it.id) as { at: string | null };
  const refs = [it.legacy_ref, ...(db.prepare('SELECT ref FROM item_evidence WHERE item_id = ?').all(it.id) as Array<{ ref: string }>).map((x) => x.ref)].filter((x): x is string => !!x);
  return Math.max(ms(r.at ?? it.updated_at) || ms(it.updated_at) || 0, rowTouched(refs));
}

/** When the event it was for ended: a calendar entry in its record, else a scheduled event's start plus an hour. */
function eventEnd(it: ItemRow, eps: Ep[], ds: Duty[]): { end: number; evidence: string } | null {
  const cal = eps.filter((e) => e.source === 'calendar').map((e) => {
    let end: string | null = e.t_end;
    if (!end) { try { end = (JSON.parse(e.body_json ?? '{}') as { end?: string | null }).end ?? null; } catch { end = null; } }
    return { e, end: ms(end) };
  }).filter((x) => Number.isFinite(x.end)).sort((a, b) => b.end - a.end)[0];
  if (cal) return { end: cal.end, evidence: cal.e.source_ref };
  const isEvent = ds.some((d) => { try { return !!(JSON.parse(d.slots || '{}') as { event_what?: string | null }).event_what; } catch { return false; } });
  if (it.state === 'scheduled' && isEvent && it.due_at && /T\d\d:\d\d/.test(it.due_at)) {
    const start = ms(it.due_at);
    if (Number.isFinite(start)) return { end: start + EVENT_LENGTH_MS, evidence: `event:${it.id}:${new Date(start).toISOString().slice(0, 16)}` };
  }
  return null;
}

export interface PlanOpts { now?: number }
/** What would close now, and why. Reads only. */
export function plan(o: PlanOpts = {}): Close[] {
  ensureItems();
  const now = o.now ?? Date.now();
  const out: Close[] = [];
  const items = db.prepare(`SELECT * FROM items WHERE state IN (${OPEN_STATES.map(() => '?').join(',')}) AND state != 'working' AND state != 'snoozed'`).all(...OPEN_STATES) as ItemRow[];
  const me = ownerId();
  for (const it of items) {
    const eps = episodesOf(it.id);
    if (neverClose(it, eps)) continue;
    const ds = duties(it.id);
    const open = ds.filter((d) => d.state === 'open');
    const since = open.map((d) => d.at).filter(Boolean).sort()[0] ?? it.created_at;
    const threads = [...new Set(eps.map((e) => e.thread_ref).filter((t): t is string => !!t))];
    const inThreads = threads.map(() => '?').join(',');

    // reply: waiting on them was all that was left, and they wrote on its thread after it started.
    if (it.counterparty_entity_id && open.length && open.every((d) => d.kind === 'waiting_on') && threads.length) {
      const who = String(counterpartyPersonId(it.counterparty_entity_id) ?? it.counterparty_entity_id);
      const hit = db.prepare(`SELECT source_ref, t_ref FROM episodes WHERE actor_entity_id = ? AND thread_ref IN (${inThreads})
          AND t_ref > ? AND deleted_at IS NULL AND sensitivity_topic IS NULL ORDER BY t_ref LIMIT 1`).get(who, ...threads, since) as { source_ref: string; t_ref: string } | undefined;
      if (hit) { out.push({ item: it.id, title: it.title, rule: 'reply', evidence: hit.source_ref, why: `${REASON.reply} (${hit.t_ref.slice(0, 16)})` }); continue; }
    }
    // replied: only the owner's reply was owed, and their own message landed on its thread after the duty started.
    // That's their reply, so it closes even though the item is on them.
    if (open.length && open.every((d) => d.kind === 'reply') && me != null && threads.length) {
      const mine = db.prepare(`SELECT source_ref, t_ref FROM episodes WHERE actor_entity_id = ? AND thread_ref IN (${inThreads})
          AND t_ref > ? AND deleted_at IS NULL ORDER BY t_ref LIMIT 1`).get(String(me), ...threads, since) as { source_ref: string; t_ref: string } | undefined;
      if (mine) { out.push({ item: it.id, title: it.title, rule: 'replied', evidence: mine.source_ref, why: `${REASON.replied} (${mine.t_ref.slice(0, 16)})` }); continue; }
    }
    if (waitsOnOwner(it, ds)) continue;

    // event: the event it was for is over (2 hours' grace).
    const ev = eventEnd(it, eps, ds);
    if (ev && ev.end + EVENT_GRACE_MS < now) { out.push({ item: it.id, title: it.title, rule: 'event', evidence: ev.evidence, why: `${REASON.event} (ended ${new Date(ev.end).toISOString().slice(0, 16)})` }); continue; }

    // idle: nothing new for 14 days, on the item or the work under it.
    const last = lastTouched(it);
    if (last && now - last > IDLE_DAYS * DAY) out.push({ item: it.id, title: it.title, rule: 'idle', evidence: `idle:${IDLE_DAYS}d:${new Date(last).toISOString().slice(0, 10)}`, why: `${REASON.idle} (last ${new Date(last).toISOString().slice(0, 10)})` });
  }
  return out;
}

export interface TickResult { mode: Mode; planned: number; closed: number; logged: number }
export function closerTick(o: PlanOpts & { logDir?: string } = {}): TickResult {
  const m = mode();
  if (m === 'off') return { mode: m, planned: 0, closed: 0, logged: 0 };
  const now = o.now ?? Date.now();
  const at = new Date(now).toISOString();
  const all = plan(o);
  if (m === 'log') {
    const dir = o.logDir ?? join(process.cwd(), 'logs', 'auto-close');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${at.slice(0, 10)}.jsonl`);
    for (const c of all) appendFileSync(file, `${JSON.stringify({ at, would: 'close', ...c })}\n`);
    return { mode: m, planned: all.length, closed: 0, logged: all.length };
  }
  const on = rulesOn();
  let closed = 0;
  for (const c of all) {
    if (!on.has(c.rule)) continue;
    const r = applyCommand({ type: 'set_state', item: c.item, to: 'done', by: 'rule', reason: c.why.slice(0, 300), evidence: c.evidence, closeDuties: true,
      source: SOURCE, sourceKey: `${SOURCE}:${c.rule}:${c.item}:${c.evidence}`, at });
    if (r.changed) closed++;
  }
  return { mode: m, planned: all.length, closed, logged: 0 };
}

/** Closed by a rule lately, newest first, with its reason (no detail) and whether "undo that" still applies. */
export function recentAutoCloses(now = Date.now(), days = 7): Array<{ item: string; title: string; reason: string; at: string; undoable: boolean }> {
  ensureItems();
  const since = new Date(now - days * DAY).toISOString();
  return (db.prepare(`SELECT e.item_id AS item, i.title, e.reason, e.at, i.state, e.seq,
      (SELECT MAX(seq) FROM item_events x WHERE x.item_id = e.item_id AND x.type = 'state') AS last
    FROM item_events e JOIN items i ON i.id = e.item_id
    WHERE e.type = 'state' AND e.source = ? AND json_extract(e.data, '$.to') = 'done' AND e.at >= ? ORDER BY e.at DESC`).all(SOURCE, since) as Array<{ item: string; title: string; reason: string; at: string; state: string; seq: number; last: number }>)
    .map((r) => ({ item: r.item, title: r.title, reason: r.reason.replace(/ \(.*\)$/, ''), at: r.at, undoable: r.state === 'done' && r.seq === r.last }));
}

/**
 * The owner's reply closed it (email focus): the same close as the closer's (set_state done by rule, evidence their
 * message, duties closed in the same move), so "undo that" works. Used whether or not AUTO_CLOSE is on.
 */
export function closeOnReply(item: string, evidence: string, at = new Date().toISOString()): boolean {
  return applyCommand({ type: 'set_state', item, to: 'done', by: 'rule', reason: `${REASON.replied} (${at.slice(0, 16)})`, evidence, closeDuties: true,
    source: SOURCE, sourceKey: `${SOURCE}:replied:${item}:${evidence}`, at }).changed;
}

// The 15-minute step, and the closes it made in "what are you working on?" (so the owner can say "undo that").
registerWakeStep('auto-close', (now) => {
  const r = closerTick({ now });
  if (r.planned) console.log(`[auto-close] ${r.mode}: ${r.planned} would close, ${r.closed} closed`);
});
setAutoClosedLines((hours) => recentAutoCloses(Date.now(), hours / 24).filter((r) => r.undoable).slice(0, 5).map((r) => `${r.title.replace(/\.$/, '')}: ${r.reason.replace(/^Closed: /, '')}`));
