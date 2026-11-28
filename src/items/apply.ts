// The one writer: applyCommand is the only code that changes items, item_duties or item_evidence. In one transaction
// it checks the move is allowed, writes it, and appends an item_events row with who and why. Every command carries
// (source, sourceKey): a command already applied is a no-op, so a rerun changes nothing.
import { itemMoved, type ItemMove } from './follow-hook.js';
import db from '../db.js';
import { isBusinessPerson } from '../people/business.js';
import { counterpartyPersonId, ensureItems, getItem, isoNow, itemByKey, uuidv7, CLOSED_STATES, OPEN_STATES, STATES, type ActionKind, type ItemRow, type ItemState, type Owner, type Role } from './store.js';

export type By = 'owner' | 'assistant' | 'rule';
/** ownWords: the assistant acting on the owner's own words (their chat), logged so it counts as theirs. */
interface Base { by: By; reason: string; source: string; sourceKey: string; at?: string; ownWords?: boolean; /** More on the state event (a clear's reason and source). */ meta?: Record<string, unknown> }
export type DutyKind = 'primary' | 'reply' | 'waiting_on';
export type Command =
  | (Base & { type: 'create'; key: string; kind: string; title: string; state: ItemState; owner: Owner; dueAt?: string | null; legacyRef?: string | null; origin: string; counterparty?: string | null; actionKind?: ActionKind | null })
  /** closeDuties: a done also closes the item's open duties. follows: the move copies an old row that just closed
   *  (src/items/close.ts), so whoever closed the row may close the item. viaClose: close.ts moves the rows itself. */
  | (Base & { type: 'set_state'; item: string; to: ItemState; evidence?: string; snoozeUntil?: string | null; closeDuties?: boolean; follows?: boolean; viaClose?: boolean; skipRefs?: string[]; rowBefore?: { ref: string; status: string } })
  /** Undo a close (done, dropped or dismissed): back to the exact state the close event logged. Only the owner, only
   *  the item's latest move, only within UNDO_DAYS. */
  | (Base & { type: 'undo_close'; item: string; viaClose?: boolean; skipRefs?: string[] })
  | (Base & { type: 'add_evidence'; item: string; ref: string; role: Role; episodeId?: string | null })
  | (Base & { type: 'add_duty'; item: string; kind: DutyKind; label: string; slots?: Record<string, unknown> })
  | (Base & { type: 'close_duty'; item: string; kind: DutyKind; label: string; evidence?: string })
  /** The owner's "no reply needed" (or any duty they remove): dropped, and kept as a label. */
  | (Base & { type: 'drop_duty'; item: string; kind: DutyKind; label: string })
  | (Base & { type: 'seen'; item: string })
  | (Base & { type: 'set_title'; item: string; title: string })
  | (Base & { type: 'set_action_kind'; item: string; actionKind: ActionKind | null })
  /** When a waiting item comes back on its own (src/items/wake.ts), or null once it's back. */
  | (Base & { type: 'set_check_back'; item: string; when: string | null })
  /** The person an item is with. A rule only fills an empty one (or repairs a bare id, the owner, a business); the
   *  owner's own pick is never changed by a rule. */
  | (Base & { type: 'set_counterparty'; item: string; entity: string | null; repair?: boolean })
  /** The owner's reason for a clear they just made (src/items/clear.ts): set on that SAME close event, never a second
   *  close. Only the owner, only a cleared close that is still the item's latest move, only within UNDO_DAYS. `to`
   *  moves it between done and dropped (did it vs the rest); `data` is merged into the close event's data. */
  | (Base & { type: 'clear_reason'; item: string; to: 'done' | 'dropped'; data: Record<string, unknown> });

export interface Applied { changed: boolean; item?: string; why?: string }

export const UNDO_DAYS = 7;

/**
 * Who may make which move. The mirror (source 'mirror') only creates items in the state their old rows already say.
 * Live moves keep to their owners: only the owner drops, dismisses or snoozes (unless the move follows a row that
 * closed); the assistant closes an item only with evidence; a closed item only reopens to needs_you.
 */
export function moveAllowed(from: ItemState | null, to: ItemState, by: By, o: { source: string; evidence?: string; follows?: boolean }): string | null {
  if (!STATES.includes(to)) return `unknown state ${to}`;
  if (o.source === 'mirror' && from == null) return null;
  // Its old row closed (the owner's word, the assistant's engine or a rule), so the open item closes the same way.
  if (o.follows && CLOSED_STATES.includes(to) && from && OPEN_STATES.includes(from)) return null;
  // Its task was snoozed on its row: the open item snoozes with it.
  if (o.follows && to === 'snoozed' && from && OPEN_STATES.includes(from)) return null;
  // A source the owner said to stop (src/items/clear.ts): a new item from it closes at once, by their standing rule.
  if (to === 'dropped' && by === 'rule' && o.source === 'source-block' && from && OPEN_STATES.includes(from)) return null;
  if (from && !OPEN_STATES.includes(from) && to !== 'needs_you') return `${from} is closed; only a reopen (to needs_you) moves it`;
  if (to === 'working' && by !== 'assistant') return 'only running work (the assistant) makes an item working';
  if (to === 'done' && by === 'assistant' && !o.evidence) return 'the assistant closes an item only with evidence';
  if ((to === 'dropped' || to === 'dismissed' || to === 'snoozed') && by !== 'owner') return `only the owner ${to === 'snoozed' ? 'snoozes' : 'drops or dismisses'} an item`;
  if (to === 'proposed' && from) return 'an item is proposed only when it is made';
  return null;
}

function event(item: string, type: string, c: Base, data?: Record<string, unknown>, evidence?: string): void {
  if (c.ownWords && (type === 'state' || type === 'reopened')) data = { ...(data ?? {}), ownWords: true };
  if (c.meta && type === 'state') data = { ...(data ?? {}), ...c.meta };
  db.prepare('INSERT INTO item_events (item_id, type, by, reason, evidence_id, data, at, source, source_event_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(item, type, c.by, c.reason.slice(0, 500), evidence ?? null, data ? JSON.stringify(data) : null, c.at ?? isoNow(), c.source, c.sourceKey);
}
// The owner's corrections, kept as labels.
function label(item: string, kind: string, before: string | null, after: string | null, at: string): void {
  const origin = (db.prepare("SELECT ref FROM item_evidence WHERE item_id = ? AND role = 'origin' LIMIT 1").get(item) as { ref: string } | undefined)?.ref ?? null;
  db.prepare('INSERT OR IGNORE INTO item_labels (item_id, kind, before, after, origin, at) VALUES (?, ?, ?, ?, ?, ?)').run(item, kind, before, after, origin, at);
}
const applied = (source: string, key: string) => !!db.prepare('SELECT 1 FROM item_events WHERE source = ? AND source_event_key = ?').get(source, key);

/** State moves to hand to close.ts once the transaction is in (the old rows follow). */
let moved: Array<{ item: string; from: ItemState; to: ItemState; c: Command }> = [];

export function applyCommand(c: Command): Applied {
  ensureItems();
  const out = applyInTx(c);
  if (moved.length) { if (db.inTransaction) queueMicrotask(flushMoves); else flushMoves(); }
  return out;
}
function flushMoves(): void {
  if (db.inTransaction) { queueMicrotask(flushMoves); return; }
  const list = moved; moved = [];
  for (const m of list) itemMoved(m.item, m.from, m.to, m.c as unknown as ItemMove);
}

function applyInTx(c: Command): Applied {
  return db.transaction((): Applied => {
    if (applied(c.source, c.sourceKey)) return { changed: false, why: 'already applied' };
    const now = c.at ?? isoNow();
    if (c.type === 'create') {
      const had = itemByKey(c.key);
      if (had) return { changed: false, item: had.id, why: 'an item with that key exists' };
      const bad = moveAllowed(null, c.state, c.by, { source: c.source });
      if (bad) return { changed: false, why: bad };
      const id = uuidv7(Date.parse(now) || Date.now());
      // A business is never who an item is with (unless the owner says so).
      let cp = c.counterparty ?? null;
      const named = counterpartyPersonId(cp);
      if (named != null && c.by !== 'owner' && safeBusiness(named)) cp = null;
      const found = cp ? null : originCounterparty(c.origin);
      if (found) cp = found.entity;
      db.prepare(`INSERT INTO items (id, kind, title, state, owner, counterparty_entity_id, due_at, idempotency_key, legacy_ref, action_kind, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, c.kind, c.title.slice(0, 300), c.state, c.owner, cp, c.dueAt ?? null, c.key, c.legacyRef ?? null, c.actionKind ?? null, now, now);
      db.prepare('INSERT INTO item_evidence (item_id, ref, role, added_at) VALUES (?, ?, ?, ?)').run(id, c.origin, 'origin', now);
      event(id, 'created', c, { kind: c.kind, title: c.title, state: c.state, owner: c.owner }, c.origin);
      if (found) event(id, 'counterparty', { ...c, by: 'rule', reason: found.via, sourceKey: `${c.sourceKey}:counterparty` }, { from: null, to: found.entity });
      return { changed: true, item: id };
    }
    const it = getItem(c.item);
    if (!it) return { changed: false, why: 'no such item' };
    switch (c.type) {
      case 'set_state': {
        if (it.state === c.to && (c.snoozeUntil ?? null) === (it.snooze_until ?? null)) return { changed: false, item: it.id, why: 'already in that state' };
        const bad = moveAllowed(it.state, c.to, c.by, { source: c.source, evidence: c.evidence, follows: c.follows });
        if (bad) return { changed: false, item: it.id, why: bad };
        db.prepare('UPDATE items SET state = ?, snooze_until = ?, updated_at = ? WHERE id = ?').run(c.to, c.to === 'snoozed' ? c.snoozeUntil ?? null : null, now, it.id);
        // What a close leaves behind is logged with it, so an undo can put it back exactly.
        const openDuties = c.to === 'done' && c.closeDuties ? (db.prepare("SELECT id FROM item_duties WHERE item_id = ? AND state = 'open'").all(it.id) as Array<{ id: string }>).map((d) => d.id) : [];
        event(it.id, 'state', c, { from: it.state, to: c.to, ...(CLOSED_STATES.includes(c.to) ? { snooze_before: it.snooze_until ?? null, duties_closed: openDuties } : {}) }, c.evidence);
        if (openDuties.length) {
          const seq = (db.prepare('SELECT MAX(seq) AS s FROM item_events WHERE item_id = ?').get(it.id) as { s: number }).s;
          const up = db.prepare("UPDATE item_duties SET state = 'done', closed_by_event = ? WHERE id = ? AND state = 'open'");
          for (const d of openDuties) up.run(seq, d);
        }
        if (!OPEN_STATES.includes(it.state) && OPEN_STATES.includes(c.to)) event(it.id, 'reopened', { ...c, sourceKey: `${c.sourceKey}:reopened` }, { from: it.state, to: c.to }, c.evidence);
        if (!c.viaClose) moved.push({ item: it.id, from: it.state, to: c.to, c });
        return { changed: true, item: it.id };
      }
      case 'add_evidence': {
        const r = db.prepare('INSERT OR IGNORE INTO item_evidence (item_id, ref, episode_id, role, added_at) VALUES (?, ?, ?, ?, ?)').run(it.id, c.ref, c.episodeId ?? null, c.role, now);
        if (!r.changes) return { changed: false, item: it.id, why: 'already evidence' };
        db.prepare('UPDATE items SET updated_at = ? WHERE id = ?').run(now, it.id);
        event(it.id, 'evidence', c, { ref: c.ref, role: c.role }, c.ref);
        return { changed: true, item: it.id };
      }
      case 'add_duty': {
        const r = db.prepare('INSERT OR IGNORE INTO item_duties (id, item_id, kind, label, slots) VALUES (?, ?, ?, ?, ?)').run(uuidv7(), it.id, c.kind, c.label.slice(0, 300), JSON.stringify(c.slots ?? {}));
        if (!r.changes) return { changed: false, item: it.id, why: 'duty exists' };
        event(it.id, 'duty', c, { kind: c.kind, label: c.label });
        return { changed: true, item: it.id };
      }
      case 'close_duty': {
        const d = db.prepare('SELECT id, state FROM item_duties WHERE item_id = ? AND kind = ? AND label = ?').get(it.id, c.kind, c.label) as { id: string; state: string } | undefined;
        if (!d || d.state === 'done') return { changed: false, item: it.id, why: d ? 'duty already done' : 'no such duty' };
        event(it.id, 'duty_done', c, { kind: c.kind, label: c.label }, c.evidence);
        const seq = (db.prepare('SELECT MAX(seq) AS s FROM item_events WHERE item_id = ?').get(it.id) as { s: number }).s;
        db.prepare("UPDATE item_duties SET state = 'done', closed_by_event = ? WHERE id = ?").run(seq, d.id);
        return { changed: true, item: it.id };
      }
      case 'drop_duty': {
        if (c.by !== 'owner') return { changed: false, item: it.id, why: 'only the owner removes a duty' };
        const d = db.prepare('SELECT id, state FROM item_duties WHERE item_id = ? AND kind = ? AND label = ?').get(it.id, c.kind, c.label) as { id: string; state: string } | undefined;
        if (!d || d.state !== 'open') return { changed: false, item: it.id, why: d ? `duty ${d.state}` : 'no such duty' };
        event(it.id, 'duty_dropped', c, { kind: c.kind, label: c.label });
        db.prepare("UPDATE item_duties SET state = 'dropped' WHERE id = ?").run(d.id);
        label(it.id, c.kind === 'reply' ? 'no_reply_needed' : `drop_${c.kind}`, c.label, null, now);
        // Nothing left open: they're done with it.
        if (OPEN_STATES.includes(it.state) && !db.prepare("SELECT 1 FROM item_duties WHERE item_id = ? AND state = 'open'").get(it.id)) {
          db.prepare('UPDATE items SET state = ?, updated_at = ? WHERE id = ?').run('done', now, it.id);
          event(it.id, 'state', { ...c, sourceKey: `${c.sourceKey}:done` }, { from: it.state, to: 'done', snooze_before: it.snooze_until ?? null, duties_closed: [] });
          moved.push({ item: it.id, from: it.state, to: 'done', c });
        }
        return { changed: true, item: it.id };
      }
      case 'seen': {
        if (!it.seen_at || it.seen_at < now) db.prepare('UPDATE items SET seen_at = ? WHERE id = ?').run(now, it.id);
        event(it.id, 'seen', c);
        return { changed: true, item: it.id };
      }
      case 'set_title': {
        if (it.title === c.title) return { changed: false, item: it.id, why: 'same title' };
        // The owner's rename is kept: nothing but another rename by them changes it.
        if (c.by !== 'owner' && db.prepare("SELECT 1 FROM item_events WHERE item_id = ? AND type = 'title' AND by = 'owner' LIMIT 1").get(it.id)) return { changed: false, item: it.id, why: 'the owner renamed it' };
        db.prepare('UPDATE items SET title = ?, updated_at = ? WHERE id = ?').run(c.title.slice(0, 300), now, it.id);
        event(it.id, 'title', c, { from: it.title, to: c.title });
        if (c.by === 'owner') label(it.id, 'rename', it.title, c.title, now);
        return { changed: true, item: it.id };
      }
      case 'set_action_kind': {
        if ((it.action_kind ?? null) === c.actionKind) return { changed: false, item: it.id, why: 'same action' };
        db.prepare('UPDATE items SET action_kind = ?, updated_at = ? WHERE id = ?').run(c.actionKind, now, it.id);
        event(it.id, 'action_kind', c, { action_kind: c.actionKind });
        return { changed: true, item: it.id };
      }
      case 'set_check_back': {
        if ((it.check_back_at ?? null) === c.when) return { changed: false, item: it.id, why: 'same check-back' };
        db.prepare('UPDATE items SET check_back_at = ?, updated_at = ? WHERE id = ?').run(c.when, now, it.id);
        event(it.id, 'check_back', c, { when: c.when });
        return { changed: true, item: it.id };
      }
      case 'set_counterparty': {
        if (it.counterparty_entity_id === c.entity) return { changed: false, item: it.id, why: 'already that person' };
        if (c.entity == null && !c.repair && c.by !== 'owner') return { changed: false, item: it.id, why: 'only a repair or the owner clears it' };
        if (it.counterparty_entity_id && c.by !== 'owner') {
          if (!c.repair) return { changed: false, item: it.id, why: 'it already names a person' };
          const theirs = (db.prepare("SELECT by FROM item_events WHERE item_id = ? AND type = 'counterparty' ORDER BY seq DESC LIMIT 1").get(it.id)
            ?? db.prepare("SELECT by FROM item_events WHERE item_id = ? AND type = 'created' ORDER BY seq LIMIT 1").get(it.id)) as { by: string } | undefined;
          if (theirs?.by === 'owner') return { changed: false, item: it.id, why: 'the owner picked that person' };
        }
        const pid = counterpartyPersonId(c.entity);
        if (pid != null && c.by !== 'owner' && safeBusiness(pid)) return { changed: false, item: it.id, why: 'a business is never the person an item is with' };
        db.prepare('UPDATE items SET counterparty_entity_id = ?, updated_at = ? WHERE id = ?').run(c.entity, now, it.id);
        event(it.id, 'counterparty', c, { from: it.counterparty_entity_id, to: c.entity });
        return { changed: true, item: it.id };
      }
      case 'clear_reason': {
        if (c.by !== 'owner') return { changed: false, item: it.id, why: 'only the owner gives a reason' };
        if (it.state !== 'done' && it.state !== 'dropped') return { changed: false, item: it.id, why: `it is ${it.state}, not cleared` };
        const last = db.prepare("SELECT seq, data, at FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(it.id) as { seq: number; data: string | null; at: string } | undefined;
        let d: Record<string, unknown> = {};
        try { d = last?.data ? JSON.parse(last.data) as Record<string, unknown> : {}; } catch { d = {}; }
        if (!last || !d.cleared || d.to !== it.state) return { changed: false, item: it.id, why: 'its last move was not a clear' };
        if (Date.parse(now) - Date.parse(last.at) > UNDO_DAYS * 86_400_000) return { changed: false, item: it.id, why: `more than ${UNDO_DAYS} days ago` };
        db.prepare('UPDATE item_events SET data = ?, reason = ? WHERE seq = ?').run(JSON.stringify({ ...d, ...c.data, to: c.to }), c.reason.slice(0, 500), last.seq);
        if (it.state !== c.to) db.prepare('UPDATE items SET state = ?, updated_at = ? WHERE id = ?').run(c.to, now, it.id);
        event(it.id, 'clear_reason', c, { close_seq: last.seq, from: it.state, to: c.to, reason_before: d.reason ?? null, ...c.data });
        return { changed: true, item: it.id };
      }
      case 'undo_close': {
        if (c.by !== 'owner') return { changed: false, item: it.id, why: 'only the owner undoes a close' };
        if (!CLOSED_STATES.includes(it.state)) return { changed: false, item: it.id, why: `it is ${it.state}, not closed` };
        const last = db.prepare("SELECT seq, by, data, at FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(it.id) as { seq: number; by: By; data: string | null; at: string } | undefined;
        if (!last) return { changed: false, item: it.id, why: 'no close to undo' };
        let d: { from?: string; to?: string; snooze_before?: string | null; duties_closed?: string[] } = {};
        try { d = last.data ? JSON.parse(last.data) : {}; } catch { d = {}; }
        if (d.to !== it.state) return { changed: false, item: it.id, why: 'its last move was not that close' };
        if (Date.parse(now) - Date.parse(last.at) > UNDO_DAYS * 86_400_000) return { changed: false, item: it.id, why: `more than ${UNDO_DAYS} days ago` };
        const exact = !!d.from && OPEN_STATES.includes(d.from as ItemState);
        const to: ItemState = exact ? d.from as ItemState : 'needs_you';
        const snooze = to === 'snoozed' ? d.snooze_before ?? null : null;
        const back: ItemState = to === 'snoozed' && !snooze ? 'needs_you' : to;
        db.prepare('UPDATE items SET state = ?, snooze_until = ?, updated_at = ? WHERE id = ?').run(back, back === 'snoozed' ? snooze : null, now, it.id);
        const ids = d.duties_closed ?? [];
        const reopened = ids.length
          ? db.prepare(`UPDATE item_duties SET state = 'open', closed_by_event = NULL WHERE item_id = ? AND closed_by_event = ? AND id IN (${ids.map(() => '?').join(',')})`).run(it.id, last.seq, ...ids).changes
          : 0;
        event(it.id, 'state', c, { from: it.state, to: back, undo_of: last.seq, exact: back === d.from, duties_reopened: reopened });
        event(it.id, 'reopened', { ...c, sourceKey: `${c.sourceKey}:reopened` }, { from: it.state, to: back, undo_of: last.seq });
        if (!c.viaClose) moved.push({ item: it.id, from: it.state, to: back, c });
        return { changed: true, item: it.id };
      }
    }
    return { changed: false, item: it.id, why: 'unknown command' };
  })();
}

const safeBusiness = (id: number) => { try { return isBusinessPerson(id); } catch { return false; } };

/** Who an item is with from its origin, when exactly one real person is on it (src/people/item-links.ts sets it). */
type OriginFinder = (origin: string) => { entity: string; via: string } | null;
let originFinder: OriginFinder | null = null;
export function setOriginCounterparty(fn: OriginFinder | null): void { originFinder = fn; }
function originCounterparty(origin: string): { entity: string; via: string } | null {
  if (!originFinder) return null;
  try { return originFinder(origin); } catch { return null; }
}

export type { ItemRow };

// The rows follow their item: close.ts registers its hooks when it loads; any process that moves items loads it.
void import('./close.js').catch(() => {});
