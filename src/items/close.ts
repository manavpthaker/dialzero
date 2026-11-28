// One close. items owns open/closed. Every open and close goes through here: close (done), drop, dismiss, reopen,
// snooze and undo. Each moves the item (applyCommand), then its old rows FOLLOW: its own row (legacy_ref) and the rows
// attached to it as evidence (a dropped task stops its call, its website job and its proposal).
//
// Two ways in:
//   item first   closeItem / dropItem / reopenItem / snoozeItem / undoClose, or any applyCommand state move (the hook in
//                apply.ts lands in onItem below): the item moves, then its rows follow.
//   row first    an old row opened or closed in its own engine (a call finished, a job ended, Google Tasks completed a
//                task): db.ts tells onRow below (src/items/follow-hook.ts), and the row's item follows, then its other
//                rows. A row this file writes comes back through onRow, finds its item already there, and does nothing.
//
// Undo is applyCommand's undo_close (the exact prior state from the close event); the rows a close moved are logged on
// a 'follow' event, so an undo puts them back too.
import db, { getAction, getErrand, getJob, getTaskById, patchJob, updateTaskStatus, cancelAction, markActionStopped,
  OPEN_ACTION_STATUS, OPEN_ERRAND_STATUS, OPEN_JOB_STATUS, OPEN_LOOP_STATUS, OPEN_TASK_STATUS } from '../db.js';
import { applyCommand, type By } from './apply.js';
import { itemsOn, onItemMoved, onRowMoved, onRowSnoozed, type ItemMove, type RowWho } from './follow-hook.js';
import { ensureItems, getItem, isoNow, uuidv7, CLOSED_STATES, OPEN_STATES, type ItemRow, type ItemState } from './store.js';

export interface Who { by: By; source: string; reason: string; ownWords?: boolean; at?: string }
export type CloseTo = 'done' | 'dropped' | 'dismissed';
const isOpen = (s: string) => (OPEN_STATES as string[]).includes(s);
const isClosed = (s: string) => (CLOSED_STATES as string[]).includes(s);
let n = 0;
const keyOf = (source: string, what: string) => `${source}:${what}:${isoNow()}:${++n}`;
export type RefKind = 'task' | 'job' | 'action' | 'errand' | 'email_open_loops';
export const parseRef = (ref: string): { kind: RefKind; id: number } | null => {
  const m = /^(task|job|action|errand|email_open_loops):(\d+)$/.exec(ref);
  return m ? { kind: m[1] as RefKind, id: Number(m[2]) } : null;
};
const TABLE: Record<RefKind, string> = { task: 'tasks', job: 'jobs', action: 'actions', errand: 'errands', email_open_loops: 'email_open_loops' };
const OPEN: Record<RefKind, string[]> = { task: OPEN_TASK_STATUS, job: OPEN_JOB_STATUS, action: OPEN_ACTION_STATUS, errand: OPEN_ERRAND_STATUS, email_open_loops: OPEN_LOOP_STATUS };

/** An old row's status, or null (no such row / not an old-table ref). */
export function rowStatus(ref: string): string | null {
  const p = parseRef(ref);
  if (!p) return null;
  try { return (db.prepare(`SELECT status FROM ${TABLE[p.kind]} WHERE id = ?`).get(p.id) as { status: string } | undefined)?.status ?? null; } catch { return null; }
}
/** Open, closed, or null (no such row). */
export function rowOpen(ref: string): boolean | null {
  const p = parseRef(ref);
  const st = rowStatus(ref);
  if (!p || st == null) return null;
  return OPEN[p.kind].includes(st);
}
/** The item state a closed row means: a stop, cancel or skip is a drop; anything that finished is done. */
function closedAs(ref: string): CloseTo {
  const st = rowStatus(ref) ?? '';
  return ['cancelled', 'stopped', 'skipped', 'expired'].includes(st) ? 'dropped' : 'done';
}
const itemsOf = (ref: string): ItemRow[] => { ensureItems(); return db.prepare('SELECT * FROM items WHERE legacy_ref = ?').all(ref) as ItemRow[]; };

// ── Item first ──────────────────────────────────────────────────────────────────

export interface MoveOpts { evidence?: string; closeDuties?: boolean; sourceKey?: string; skipRefs?: string[]; rowBefore?: { ref: string; status: string }; meta?: Record<string, unknown> }

function move(itemId: string, to: ItemState, w: Who, o: MoveOpts & { snoozeUntil?: string | null; follows?: boolean } = {}) {
  return applyCommand({ type: 'set_state', item: itemId, to, by: w.by, reason: w.reason.slice(0, 300), source: w.source, sourceKey: o.sourceKey ?? keyOf(w.source, `${to}:${itemId}`),
    ...(w.at ? { at: w.at } : {}), ...(w.ownWords ? { ownWords: true } : {}), ...(o.evidence ? { evidence: o.evidence } : {}), ...(o.closeDuties ? { closeDuties: true } : {}),
    ...(o.snoozeUntil !== undefined ? { snoozeUntil: o.snoozeUntil } : {}), ...(o.follows ? { follows: true } : {}), ...(o.skipRefs ? { skipRefs: o.skipRefs } : {}),
    ...(o.rowBefore ? { rowBefore: o.rowBefore } : {}), ...(o.meta ? { meta: o.meta } : {}) });
}
/** Done: the item, its old row and the work under it. */
export const closeItem = (itemId: string, w: Who, o: MoveOpts = {}) => move(itemId, 'done', w, o);
/** Drop it: the item, its old row and everything working on it stop. Only the owner drops (apply.ts), unless it follows a row. */
export const dropItem = (itemId: string, w: Who, o: MoveOpts = {}) => move(itemId, 'dropped', w, o);
export const dismissItem = (itemId: string, w: Who, o: MoveOpts = {}) => move(itemId, 'dismissed', w, o);
export const snoozeItem = (itemId: string, until: string | null, w: Who, o: MoveOpts = {}) => move(itemId, 'snoozed', w, { ...o, snoozeUntil: until });
/** Open again: the owner's undo of a close gets the exact earlier state back; otherwise needs you. */
export function reopenItem(itemId: string, w: Who, o: MoveOpts & { to?: ItemState } = {}) {
  if (w.by === 'owner' && !o.to) { const u = undoClose(itemId, w, o); if (u.changed) return u; }
  return move(itemId, o.to ?? 'needs_you', w, o);
}
/** Undo a Done, a Drop or a Dismiss: the item and its rows back as they were. */
export function undoClose(itemId: string, w: Who, o: MoveOpts = {}) {
  return applyCommand({ type: 'undo_close', item: itemId, by: w.by, reason: w.reason.slice(0, 300), source: w.source, sourceKey: o.sourceKey ?? keyOf(w.source, `undo:${itemId}`), ...(o.skipRefs ? { skipRefs: o.skipRefs } : {}) });
}

/** Close the thing an old row stands for: its item when it has one (the rows follow), else the row alone.
 *  evidence: what showed it (an email); the row's own ref when not given. */
export function closeRef(ref: string, to: CloseTo, w: Who, o: { evidence?: string } = {}): { item: string | null; changed: boolean } {
  const its = itemsOn() ? itemsOf(ref).filter((i) => isOpen(i.state)) : [];
  let changed = false;
  for (const it of its) changed = move(it.id, to, w, { evidence: o.evidence ?? ref, follows: true }).changed || changed;
  if (rowOpen(ref)) { closeRow(ref, to, w); changed = true; }
  return { item: its[0]?.id ?? itemsOf(ref)[0]?.id ?? null, changed };
}

// ── The rows follow ─────────────────────────────────────────────────────────────

/** The old rows that follow an item: its own row, then its evidence rows, leaving out what belongs to another open item. */
export function followRefs(it: Pick<ItemRow, 'id' | 'legacy_ref'>): Array<{ ref: string; own: boolean }> {
  const out: Array<{ ref: string; own: boolean }> = [];
  const seen = new Set<string>();
  if (it.legacy_ref) { out.push({ ref: it.legacy_ref, own: true }); seen.add(it.legacy_ref); }
  const ev = (db.prepare('SELECT ref FROM item_evidence WHERE item_id = ?').all(it.id) as Array<{ ref: string }>).map((r) => r.ref);
  const otherOpen = db.prepare(`SELECT 1 FROM items WHERE legacy_ref = ? AND id <> ? AND state IN (${OPEN_STATES.map(() => '?').join(',')}) LIMIT 1`);
  for (const ref of ev) {
    if (seen.has(ref) || !parseRef(ref)) continue;
    seen.add(ref);
    if (otherOpen.get(ref, it.id, ...OPEN_STATES)) continue;
    out.push({ ref, own: false });
  }
  return out;
}

interface Before { ref: string; status: string; row?: Record<string, unknown>; mark?: number; to?: string }
const line = (w: Who) => `From the owner's list: ${w.reason}`.slice(0, 300);
function withLine(old: string | null | undefined, l: string): string { const o = old ?? ''; return o.includes(l) ? o : [o.trim(), l].filter(Boolean).join('\n'); }
const googleConnected = () => Boolean(process.env.GOOGLE_CALENDAR_CLIENT_ID && process.env.GOOGLE_CALENDAR_CLIENT_SECRET && process.env.GOOGLE_CALENDAR_REFRESH_TOKEN);
function google(taskId: number, what: 'done' | 'cancelled' | 'open'): void {
  if (!googleConnected()) return;
  void import('../sync/tasks-sync.js').then(async (m) => {
    const t = getTaskById(taskId);
    if (!t) return;
    if (what === 'cancelled') await m.deleteGoogleTaskMirror(t);
    else if (what === 'done') await m.markGoogleTaskComplete(t);
    else await m.pushTaskToGoogle(t);
  }).catch((err) => console.error('[items] Google Tasks:', err instanceof Error ? err.message : err));
}
/** A running job is stopped by its engine (the website job, the email thread), which then closes it. */
function stopLater(jobId: number, why: string): void {
  void import('../jobs.js').then(async (m) => { await m.stopJobById(jobId, why); })
    .catch((err) => console.error(`[items] could not stop job:${jobId}:`, err instanceof Error ? err.message : err));
}
const journal = (jobId: number, type: string, detail: string) => { try { db.prepare('INSERT INTO job_journal (job_id, type, detail) VALUES (?, ?, ?)').run(jobId, type, detail); } catch { /* journal is best-effort */ } };

/** One old row closes the way its item did. Returns what it was, for the undo, or null when there was nothing to do. */
function closeRow(ref: string, to: CloseTo, w: Who): Before | null {
  const p = parseRef(ref);
  if (!p || rowOpen(ref) !== true) return null;
  const quiet = { follow: false as const };
  const drop = to !== 'done';
  switch (p.kind) {
    case 'task': {
      const t = getTaskById(p.id)!;
      const st = drop ? 'cancelled' : 'done';
      updateTaskStatus(p.id, st, withLine(t.notes, line(w)), quiet);
      google(p.id, st);
      return { ref, status: t.status, row: { notes: t.notes ?? null } };
    }
    case 'job': {
      const j = getJob(p.id)!;
      const mark = (db.prepare('SELECT MAX(id) AS m FROM job_journal WHERE job_id = ?').get(p.id) as { m: number | null }).m ?? 0;
      const before: Before = { ref, status: j.status, mark, row: { status: j.status, progress: j.progress, waiting_for: j.waiting_for, ask: j.ask, answer: j.answer, answered_at: j.answered_at, code_host: j.code_host, next_check_at: j.next_check_at, outcome: j.outcome, finished_at: j.finished_at } };
      if (j.status === 'working') stopLater(p.id, line(w));
      else {
        patchJob(p.id, { status: drop ? 'stopped' : 'done', outcome: line(w), waiting_for: null, ask: null, answer: null, finished_at: new Date().toISOString() }, quiet);
        journal(p.id, drop ? 'stopped' : 'done', line(w));
      }
      return before;
    }
    case 'action': {
      const a = getAction(p.id) as (ReturnType<typeof getAction> & { error?: string | null; executed_at?: string | null }) | undefined;
      if (!a) return null;
      // A Done leaves a send or a booking that is already going; a drop stops it too.
      if (a.status === 'proposed') { if (!cancelAction(p.id, quiet)) return null; }
      else if (drop) markActionStopped(p.id, line(w), quiet);
      else return null;
      return { ref, status: a.status, row: { error: a.error ?? null, executed_at: a.executed_at ?? null } };
    }
    case 'errand': {
      const e = getErrand(p.id)!;
      const mark = (db.prepare('SELECT MAX(id) AS m FROM errand_events WHERE errand_id = ?').get(p.id) as { m: number | null }).m ?? 0;
      db.prepare("UPDATE errands SET status = 'cancelled', next_check_at = NULL, finished_at = datetime('now'), outcome = COALESCE(outcome, ?), updated_at = datetime('now') WHERE id = ?").run(line(w), p.id);
      db.prepare('INSERT INTO errand_events (errand_id, type, detail) VALUES (?, ?, ?)').run(p.id, 'cancelled', line(w));
      return { ref, status: e.status, mark, row: { status: e.status, next_check_at: e.next_check_at, outcome: e.outcome, finished_at: e.finished_at } };
    }
    case 'email_open_loops': {
      const st = rowStatus(ref)!;
      loopTo(p.id, st, 'resolved', drop ? "dropped on the owner's list" : "done on the owner's list");
      return { ref, status: st };
    }
  }
  return null;
}
function loopTo(id: number, from: string, to: string, why: string): void {
  db.prepare(`UPDATE email_open_loops SET status = ?, resolution_kind = ?, resolved_at = ${to === 'resolved' ? "COALESCE(resolved_at, datetime('now'))" : 'NULL'}, updated_at = datetime('now') WHERE id = ?`)
    .run(to, to === 'resolved' ? why.slice(0, 80) : null, id);
  db.prepare('INSERT INTO email_open_loop_transitions (open_loop_id, from_status, to_status, resolution_kind, evidence_ref, confidence, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, from, to, to === 'resolved' ? why.slice(0, 80) : null, 'items', 1, new Date().toISOString());
}

/** One old row opens again: exactly as it was when `before` has it (an undo), else plainly. */
function reopenRow(ref: string, before: Before | null): boolean {
  const p = parseRef(ref);
  if (!p || rowOpen(ref) !== false) return false;
  const quiet = { follow: false as const };
  switch (p.kind) {
    case 'task': {
      const st = before && OPEN_TASK_STATUS.includes(before.status) ? before.status : 'open';
      updateTaskStatus(p.id, st, undefined, quiet);
      if (before?.row && 'notes' in before.row) db.prepare('UPDATE tasks SET notes = ? WHERE id = ?').run(before.row.notes as string | null, p.id);
      google(p.id, 'open');
      return true;
    }
    case 'job': {
      const mark = before?.mark ?? (db.prepare('SELECT MAX(id) AS m FROM job_journal WHERE job_id = ?').get(p.id) as { m: number | null }).m ?? 0;
      // A plain reopen waits on the owner (it never starts work again on its own); an undo puts it back as it was.
      const row = (before?.row ?? { status: 'waiting_on_you', finished_at: null }) as Parameters<typeof patchJob>[1];
      patchJob(p.id, row, quiet);
      db.prepare("DELETE FROM job_journal WHERE job_id = ? AND id > ? AND type IN ('stopped', 'done', 'failed')").run(p.id, mark);
      journal(p.id, 'note', 'Undo: the owner took back the close; back as it was.');
      if (before?.status === 'working') void import('../jobs.js').then((m) => m.resumeJobKind(p.id)).catch(() => {});
      return true;
    }
    case 'action': {
      // Only a proposal comes back (it waits for the owner's Go again); a send or booking that ran is never re-run here.
      if (before && before.status !== 'proposed') return false;
      return db.prepare("UPDATE actions SET status = 'proposed', error = ?, executed_at = ? WHERE id = ? AND status = 'cancelled'")
        .run((before?.row?.error as string | null) ?? null, (before?.row?.executed_at as string | null) ?? null, p.id).changes > 0;
    }
    case 'errand': {
      if (!before?.row) return false;
      const r = before.row as { status: string; next_check_at: string | null; outcome: string | null; finished_at: string | null };
      db.prepare("UPDATE errands SET status = ?, next_check_at = ?, outcome = ?, finished_at = ?, updated_at = datetime('now') WHERE id = ? AND status = 'cancelled'").run(r.status, r.next_check_at, r.outcome, r.finished_at, p.id);
      db.prepare("DELETE FROM errand_events WHERE errand_id = ? AND id > ? AND type = 'cancelled'").run(p.id, before.mark ?? 0);
      db.prepare('INSERT INTO errand_events (errand_id, type, detail) VALUES (?, ?, ?)').run(p.id, 'note', 'Undo: the owner took back the stop; back as it was.');
      return true;
    }
    case 'email_open_loops': loopTo(p.id, rowStatus(ref) ?? 'resolved', 'open', "opened on the owner's list"); return true;
  }
  return false;
}

/** The follow event: which rows moved, with what each row was (the undo reads it). */
function logFollow(it: ItemRow, closeSeq: number | null, list: Before[], w: Who, what: string): void {
  if (!list.length) return;
  db.prepare("INSERT INTO item_events (item_id, type, by, reason, data, at, source, source_event_key) VALUES (?, 'follow', ?, ?, ?, ?, 'one-list', ?)")
    .run(it.id, w.by, `${what}: ${list.map((b) => b.ref).join(', ')}`.slice(0, 500), JSON.stringify({ close_seq: closeSeq, rows: list }), isoNow(), `follow:${it.id}:${uuidv7()}`);
}
const lastStateSeq = (itemId: string) => (db.prepare("SELECT MAX(seq) AS s FROM item_events WHERE item_id = ? AND type = 'state'").get(itemId) as { s: number | null }).s;

/** An item closed: its rows follow. */
export function followClose(it: ItemRow, to: CloseTo, w: Who, skip: string[] = [], rowBefore?: { ref: string; status: string }): Before[] {
  const done: Before[] = rowBefore ? [{ ref: rowBefore.ref, status: rowBefore.status, to }] : [];
  for (const { ref } of followRefs(it)) {
    if (skip.includes(ref)) continue;
    try { const b = closeRow(ref, to, w); if (b) done.push({ ...b, to }); } catch (err) { console.error(`[items] ${ref} did not follow ${it.id}:`, err instanceof Error ? err.message : err); }
  }
  logFollow(it, lastStateSeq(it.id), done, w, to);
  return done;
}
/** An item opened again: its rows follow (exactly, when this undoes a close whose follow was logged). */
export function followReopen(it: ItemRow, w: Who, undoOf: number | null, skip: string[] = []): string[] {
  const back: string[] = [];
  let logged: Before[] | null = null;
  if (undoOf != null) {
    const f = db.prepare("SELECT data FROM item_events WHERE item_id = ? AND type = 'follow' AND seq > ? ORDER BY seq LIMIT 5").all(it.id, undoOf) as Array<{ data: string }>;
    for (const r of f) { try { const d = JSON.parse(r.data) as { close_seq: number; rows: Before[] }; if (d.close_seq === undoOf) { logged = d.rows; break; } } catch { /* skip */ } }
  }
  // Only the rows this close moved come back; a row closed before the close is never reopened by its undo.
  const list = logged ?? (undoOf == null && it.legacy_ref ? [{ ref: it.legacy_ref, status: '' }] : []);
  for (const b of list) {
    if (skip.includes(b.ref)) continue;
    try { if (reopenRow(b.ref, logged && b.status ? b : null)) back.push(b.ref); } catch (err) { console.error(`[items] ${b.ref} did not reopen with ${it.id}:`, err instanceof Error ? err.message : err); }
  }
  if (back.length) logFollow(it, null, back.map((ref) => ({ ref, status: 'reopened' })), w, 'reopened');
  return back;
}
/** Snoozed: its task hides until then too. */
function followSnooze(it: ItemRow): void {
  const p = it.legacy_ref ? parseRef(it.legacy_ref) : null;
  if (p?.kind === 'task' && it.snooze_until) db.prepare("UPDATE tasks SET snoozed_until = ?, updated_at = datetime('now') WHERE id = ?").run(it.snooze_until, p.id);
}

// ── The hooks ───────────────────────────────────────────────────────────────────

/** apply.ts: an item's state moved. */
export function onItem(itemId: string, from: string, to: string, c: ItemMove): void {
  if (!itemsOn()) return;
  const it = getItem(itemId);
  if (!it) return;
  const w: Who = { by: c.by, source: c.source, reason: c.reason, ...(c.ownWords ? { ownWords: true } : {}) };
  const skip = Array.isArray(c.skipRefs) ? c.skipRefs as string[] : [];
  if (isClosed(to) && isOpen(from)) followClose(it, to as CloseTo, w, skip, c.rowBefore as { ref: string; status: string } | undefined);
  else if (isOpen(to) && isClosed(from)) followReopen(it, w, /^undo_/.test(c.type) ? lastUndoOf(itemId) : null, skip);
  else if (to === 'snoozed') followSnooze(it);
}
const lastUndoOf = (itemId: string): number | null => {
  const r = db.prepare("SELECT data FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(itemId) as { data: string | null } | undefined;
  try { return (JSON.parse(r?.data ?? '{}') as { undo_of?: number }).undo_of ?? null; } catch { return null; }
};

/** db.ts: an old row opened or closed in its own engine. Its own item follows, and then the item's other rows. */
export function onRow(ref: string, rw: RowWho | undefined): void {
  if (!itemsOn()) return;
  const open = rowOpen(ref);
  if (open == null) return;
  const p = parseRef(ref)!;
  const its = itemsOf(ref);
  if (!its.length) {
    // No item yet and not part of one: the mirror makes it now (in the row's own state).
    const part = db.prepare('SELECT 1 FROM item_evidence WHERE ref = ? LIMIT 1').get(ref);
    if (!part) void import('./mirror.js').then((m) => m.mirrorPass()).catch((err) => console.warn('[items] mirror:', err instanceof Error ? err.message : err));
    return;
  }
  const w: Who = { by: rw?.by ?? 'rule', source: rw?.source ?? `${p.kind}-row`, reason: rw?.reason ?? `its ${p.kind === 'email_open_loops' ? 'email loop' : p.kind} is ${rowStatus(ref)}`, ...(rw?.ownWords ? { ownWords: true } : {}) };
  for (const it of its) {
    if (!open && isOpen(it.state)) {
      move(it.id, closedAs(ref), w, { evidence: ref, follows: true, skipRefs: [ref], ...(rw?.from ? { rowBefore: { ref, status: rw.from } } : {}) });
    } else if (open && !isOpen(it.state)) {
      if (w.by === 'owner' && undoClose(it.id, w, { skipRefs: [ref] }).changed) continue;
      move(it.id, 'needs_you', { ...w, reason: rw?.reason ?? `its ${p.kind} is open again` }, { evidence: ref, skipRefs: [ref] });
    }
  }
}

/** db.ts snoozeTask: its open items snooze until the same time (the row is already hidden). */
export function onSnooze(ref: string, untilIso: string, rw: RowWho | undefined): void {
  if (!itemsOn()) return;
  const w: Who = { by: rw?.by ?? 'rule', source: rw?.source ?? 'snooze', reason: rw?.reason ?? `snoozed until ${untilIso.slice(0, 16)}` };
  for (const it of itemsOf(ref)) {
    if (!isOpen(it.state)) continue;
    move(it.id, 'snoozed', w, { snoozeUntil: untilIso, follows: true, evidence: ref, sourceKey: keyOf(w.source, `snooze:${it.id}:${untilIso}`) });
  }
}

/**
 * The agreement step (the wake runs it every 15 minutes): an item and its own old row should agree on open or closed.
 * A row that closed without telling its item (written straight to the table) closes the item; an item closed while its
 * own row stayed open closes the row. Closed wins either way: a stop is the safe side.
 */
export function agreementPass(): { closedItems: number; closedRows: number } {
  const out = { closedItems: 0, closedRows: 0 };
  if (!itemsOn()) return out;
  ensureItems();
  const rows = db.prepare("SELECT * FROM items WHERE legacy_ref IS NOT NULL AND legacy_ref GLOB '[a-z]*:[0-9]*'").all() as ItemRow[];
  const w: Who = { by: 'rule', source: 'agreement', reason: 'its own row had closed' };
  for (const it of rows) {
    const open = rowOpen(it.legacy_ref!);
    if (open == null) continue;
    if (!open && isOpen(it.state)) { if (move(it.id, closedAs(it.legacy_ref!), w, { evidence: it.legacy_ref!, follows: true, skipRefs: [it.legacy_ref!] }).changed) out.closedItems++; }
    else if (open && isClosed(it.state)) {
      const b = closeRow(it.legacy_ref!, it.state as CloseTo, { ...w, reason: 'its item had closed' });
      if (b) { logFollow(it, lastStateSeq(it.id), [{ ...b, to: it.state }], w, it.state); out.closedRows++; }
    }
  }
  return out;
}

onItemMoved(onItem);
onRowSnoozed(onSnooze);
onRowMoved(onRow);

export type { RowWho };
