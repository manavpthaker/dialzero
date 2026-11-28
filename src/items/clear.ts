// Clear it with a reason, so the assistant learns which sources make things the owner doesn't want.
//
//   clearItem(item, reason?)    closes it now, through close.ts, as the owner: did_it → done, anything else → dropped
//                               (the work under it stops with it, as with "stop").
//   clearReason(item, reason)   a reason given right after (within the undo window) sets or upgrades the reason on
//                               that SAME close event, never a second close; did_it after a plain clear makes it done.
// Reasons:
//   did_it      → done
//   not_needed  → dropped
//   not_mine    → dropped, and a strike on its SOURCE (what made it: an email sender, a text thread, a task source
//                 like Omi, the assistant's own proposals of one kind, a check)
//   wrong       → dropped, a strike on its source, and a row on the assistant's own-mistakes list (item_mistakes)
// Every clear records who, reason, the item's kind and its source on its close event. After 3 strikes from one
// source, one question waits on the owner (kind source_ask): "Stop making these from <source>? Reply stop or keep."
// Stop adds a block the creating paths respect (the mirror's new items, new text loops); Keep asks again only after 3
// MORE strikes. A block is never silent: each thing it stops is logged (source_block_log) and counted, and the
// learned_rules tool lists every block and turns one back on. Things the owner made themselves (their own to-dos,
// the calls and website jobs they asked for) are never struck.
import db, { getTaskById, updateTaskStatus, OPEN_TASK_STATUS } from '../db.js';
import { registerItemKind } from '../jobs.js';
import { applyCommand, UNDO_DAYS } from './apply.js';
import { closeItem, dropItem } from './close.js';
import { itemsOn } from './follow-hook.js';
import { ensureItems, getItem, isoNow, OPEN_STATES, type ItemRow } from './store.js';

export const REASONS = ['did_it', 'not_needed', 'not_mine', 'wrong'] as const;
export type Reason = typeof REASONS[number];
export const REASON_WORDS: Record<Reason, string> = { did_it: 'did it', not_needed: 'not needed', not_mine: 'not mine', wrong: 'wrong' };
export const STRIKES_TO_ASK = 3;
const STRIKE_REASONS = new Set<Reason>(['not_mine', 'wrong']);
const SOURCE = 'owner-clear';
const OWNER = { by: 'owner' as const, source: SOURCE, ownWords: true };

/** What made an item. `auto`: made without the owner asking (only those take strikes and can be blocked). */
export interface Source { type: string; id: string; label: string; auto: boolean }

let ready = false;
function ensure(): void {
  if (ready) return;
  ensureItems();
  db.exec(`
  CREATE TABLE IF NOT EXISTS item_mistakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    source_type TEXT, source_id TEXT, note TEXT, at TEXT NOT NULL, UNIQUE (item_id, kind));
  CREATE TABLE IF NOT EXISTS source_marks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT NOT NULL, source_id TEXT NOT NULL, item_id TEXT NOT NULL,
    reason TEXT NOT NULL, at TEXT NOT NULL, UNIQUE (item_id));
  CREATE TABLE IF NOT EXISTS source_rules (
    source_type TEXT NOT NULL, source_id TEXT NOT NULL, label TEXT, rule TEXT NOT NULL, ask_item TEXT, kept_n INTEGER, at TEXT NOT NULL,
    PRIMARY KEY (source_type, source_id));
  CREATE TABLE IF NOT EXISTS source_block_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT NOT NULL, source_id TEXT NOT NULL, what TEXT NOT NULL, at TEXT NOT NULL);`);
  ready = true;
}

const emailIn = (s: string | null | undefined) => /[\w.+-]+@[\w-]+\.[\w.-]+/.exec(s ?? '')?.[0]?.toLowerCase() ?? null;
const words = (s: string) => s.replace(/[-_]+/g, ' ').trim();
const one = <T>(sql: string, ...a: unknown[]): T | undefined => { try { return db.prepare(sql).get(...a) as T | undefined; } catch { return undefined; } };
/** Task sources the owner made themselves: their chat (the assistant's add_task on their words), by hand, Google Tasks. */
const OWNER_TASK_SOURCES = new Set(['agent', 'manual', 'google-pull']);
/** Job kinds the owner asked for. */
const OWNER_JOB_KINDS = new Set(['web_task', 'email_thread', 'stale_resume']);

/** An email sender as a source. */
const sender = (mail: string): Source => ({ type: 'sender', id: mail, label: mail, auto: true });

/** What made this item: an email sender, a text thread, a task's source (Omi…), a kind of proposal, or a check. */
export function sourceOf(it: Pick<ItemRow, 'id' | 'legacy_ref' | 'counterparty_entity_id'>): Source {
  const ref = it.legacy_ref ?? '';
  const m = /^(task|job|action|errand|email_open_loops):(\d+)$/.exec(ref);
  const id = m ? Number(m[2]) : 0;
  switch (m?.[1]) {
    case 'task': {
      const t = one<{ source: string | null; source_ref: string | null }>('SELECT source, source_ref FROM tasks WHERE id = ?', id);
      // Filed from an email: its sender.
      const msg = /^email:(.+)$/.exec(t?.source_ref ?? '')?.[1];
      const mail = msg ? emailIn(one<{ contact: string | null }>('SELECT contact FROM email_open_loops WHERE source_message_id = ? ORDER BY id DESC LIMIT 1', msg)?.contact) : null;
      if (mail) return sender(mail);
      const src = t?.source ?? 'manual';
      return OWNER_TASK_SOURCES.has(src) ? { type: 'owner', id: src, label: "the owner's own list", auto: false } : { type: 'task_source', id: src, label: words(src), auto: true };
    }
    case 'job': {
      const j = one<{ kind: string; ref: string | null; check_spec: string | null }>('SELECT kind, ref, check_spec FROM jobs WHERE id = ?', id);
      if (j?.kind === 'text_loop') {
        let spec: { chat_id?: string; who?: string } = {};
        try { spec = JSON.parse(j.check_spec ?? '{}') as typeof spec; } catch { /* the ref */ }
        const chat = spec.chat_id ?? /^text:(.+):[a-z_]+:/.exec(j.ref ?? '')?.[1];
        if (chat) return { type: 'chat', id: chat, label: `texts with ${spec.who ?? chat}`, auto: true };
      }
      if (j && !OWNER_JOB_KINDS.has(j.kind)) return { type: 'job_kind', id: j.kind, label: `${words(j.kind)} jobs`, auto: true };
      return { type: 'owner', id: `job:${j?.kind ?? 'job'}`, label: 'what the owner asked for', auto: false };
    }
    case 'action': {
      const a = one<{ tool_name: string }>('SELECT tool_name FROM actions WHERE id = ?', id);
      if (a) return { type: 'proposal', id: a.tool_name, label: `${words(a.tool_name)} proposals`, auto: true };
      break;
    }
    case 'errand': return { type: 'owner', id: 'errand', label: 'calls the owner asked for', auto: false };
    case 'email_open_loops': {
      const mail = emailIn(one<{ contact: string | null }>('SELECT contact FROM email_open_loops WHERE id = ?', id)?.contact);
      if (mail) return sender(mail);
      return { type: 'task_source', id: 'email', label: 'email', auto: true };
    }
  }
  // An item with no old row: an email's sender (email focus), else who it is with, else what made it.
  const origin = one<{ ref: string }>("SELECT ref FROM item_evidence WHERE item_id = ? AND role = 'origin' LIMIT 1", it.id)?.ref;
  if (origin?.startsWith('mail:')) {
    let from: string | null = null;
    try { from = emailIn((JSON.parse(one<{ body_json: string | null }>("SELECT body_json FROM episodes WHERE source_ref = ? LIMIT 1", origin)?.body_json ?? '{}') as { from?: string }).from); } catch { from = null; }
    if (from) return sender(from);
  }
  if (it.counterparty_entity_id) return { type: 'person', id: it.counterparty_entity_id, label: personLabel(it.counterparty_entity_id), auto: true };
  const made = one<{ source: string }>("SELECT source FROM item_events WHERE item_id = ? AND type = 'created' ORDER BY seq LIMIT 1", it.id)?.source ?? 'unknown';
  return { type: 'maker', id: made, label: words(made), auto: made !== 'owner-text' && made !== 'owner' };
}
function personLabel(cp: string): string {
  const id = /^(?:people:)?(\d+)$/.exec(cp)?.[1];
  return (id ? one<{ name: string }>('SELECT name FROM people WHERE id = ?', Number(id))?.name : null) ?? cp;
}

// ── Clear ──────────────────────────────────────────────────────────────────────

export interface ClearResult { ok: boolean; line: string; state?: string; reason?: Reason | null; ask?: string | null; why?: string }
const isReason = (r: unknown): r is Reason => typeof r === 'string' && (REASONS as readonly string[]).includes(r);
const lastClose = (itemId: string) => db.prepare("SELECT seq, data, at FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(itemId) as { seq: number; data: string | null; at: string } | undefined;
const dataOf = (e: { data: string | null } | undefined): Record<string, unknown> => { try { return JSON.parse(e?.data ?? '{}') as Record<string, unknown>; } catch { return {}; } };

/** Close it now, as the owner, with the reason when they gave one. */
export function clearItem(itemId: string, reason?: string | null, at = isoNow()): ClearResult {
  ensure();
  const it = getItem(itemId);
  if (!it) return { ok: false, line: 'That one is gone.', why: 'not_found' };
  if (reason != null && !isReason(reason)) return { ok: false, line: 'Give a reason: did it, not needed, not mine or wrong.', why: 'bad_reason' };
  if (!OPEN_STATES.includes(it.state)) return { ok: false, line: 'Already off their list.', why: 'closed' };
  const src = sourceOf(it);
  const meta = { cleared: true, reason: reason ?? null, item_kind: it.kind, source_type: src.type, source_id: src.id, source: src.label };
  const w = { ...OWNER, reason: reason ? `Cleared: ${REASON_WORDS[reason]}` : 'Cleared', at };
  const r = reason === 'did_it' ? closeItem(itemId, w, { meta }) : dropItem(itemId, w, { meta });
  if (!r.changed) return { ok: false, line: "Couldn't clear it.", why: r.why };
  const ask = reason ? afterReason(it, src, reason, at) : null;
  return { ok: true, line: 'Cleared.', state: reason === 'did_it' ? 'done' : 'dropped', reason: reason ?? null, ask };
}

/** The reason for a clear the owner just made, set or changed on that same close event (no second close). */
export function clearReason(itemId: string, reason: string, at = isoNow()): ClearResult {
  ensure();
  if (!isReason(reason)) return { ok: false, line: 'Give a reason: did it, not needed, not mine or wrong.', why: 'bad_reason' };
  const it = getItem(itemId);
  if (!it) return { ok: false, line: 'That one is gone.', why: 'not_found' };
  const e = lastClose(itemId);
  const d = dataOf(e);
  if (!e || !d.cleared || !['done', 'dropped'].includes(it.state)) return { ok: false, line: 'Clear it first.', why: 'not_cleared' };
  if (Date.parse(at) - Date.parse(e.at) > UNDO_DAYS * 86_400_000) return { ok: false, line: 'Too long ago to change.', why: 'too_old' };
  const was = (d.reason as Reason | null) ?? null;
  if (was === reason) return { ok: true, line: 'Got it.', state: it.state, reason };
  const to = reason === 'did_it' ? 'done' : 'dropped';
  const r = applyCommand({ type: 'clear_reason', item: itemId, to, data: { reason, reason_before: was }, ...OWNER, reason: `Cleared: ${REASON_WORDS[reason]}`, sourceKey: `reason:${itemId}:${e.seq}:${reason}:${at}`, at });
  if (!r.changed) return { ok: false, line: "Couldn't change it.", why: r.why };
  db.transaction(() => {
    // A strike given back when the owner changed their mind about it.
    if (was && STRIKE_REASONS.has(was) && !STRIKE_REASONS.has(reason)) db.prepare('DELETE FROM source_marks WHERE item_id = ?').run(itemId);
    if (was === 'wrong' && reason !== 'wrong') db.prepare("DELETE FROM item_mistakes WHERE item_id = ? AND kind = 'wrong'").run(itemId);
  })();
  // Its own task says the same (done or cancelled); no other row moves: the close already stopped its work.
  const t = /^task:(\d+)$/.exec(it.legacy_ref ?? '');
  if (t && it.state !== to) {
    const row = getTaskById(Number(t[1]));
    if (row && !OPEN_TASK_STATUS.includes(row.status)) updateTaskStatus(row.id, to === 'done' ? 'done' : 'cancelled', `${row.notes ?? ''}\nCleared: ${REASON_WORDS[reason]}`.trim(), { follow: false });
  }
  const ask = afterReason(it, sourceOf(it), reason, at);
  return { ok: true, line: 'Got it.', state: to, reason, ask };
}

/** The strike, the mistakes list, and the one ask after three strikes. Returns the ask item's id when it was made. */
function afterReason(it: ItemRow, src: Source, reason: Reason, at: string): string | null {
  if (reason === 'wrong') db.prepare('INSERT OR IGNORE INTO item_mistakes (item_id, kind, title, source_type, source_id, note, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(it.id, 'wrong', it.title, src.type, src.id, 'the owner cleared it as wrong', at);
  if (!STRIKE_REASONS.has(reason) || !src.auto) return null;
  db.prepare('INSERT OR REPLACE INTO source_marks (source_type, source_id, item_id, reason, at) VALUES (?, ?, ?, ?, ?)').run(src.type, src.id, it.id, reason, at);
  const n = strikes(src.type, src.id);
  if (n < STRIKES_TO_ASK) return null;
  const rule = db.prepare('SELECT rule, kept_n FROM source_rules WHERE source_type = ? AND source_id = ?').get(src.type, src.id) as { rule: string; kept_n: number | null } | undefined;
  if (rule?.rule === 'asked' || rule?.rule === 'blocked') return null;
  // Kept (or turned back on): ask again only after 3 MORE strikes since then.
  if (rule?.rule === 'kept') {
    const since = n - (rule.kept_n ?? n);
    if (since < STRIKES_TO_ASK) return null;
    return askAboutSource(src, since, at);
  }
  return askAboutSource(src, n, at);
}
const strikes = (type: string, id: string) => (db.prepare('SELECT COUNT(*) AS n FROM source_marks WHERE source_type = ? AND source_id = ?').get(type, id) as { n: number }).n;

/** The one ask: a question waiting on the owner, "Stop making these from <source>?" (stop or keep). */
function askAboutSource(src: Source, n: number, at: string): string | null {
  // A fresh ask each time (Keep can ask again later): its own key.
  const asked = (db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'source_ask' AND idempotency_key LIKE ?").get(`source-ask:${src.type}:${src.id}%`) as { n: number }).n;
  const key = `source-ask:${src.type}:${src.id}${asked ? `:${asked + 1}` : ''}`;
  const title = `Stop making these from ${src.label}?`;
  const r = applyCommand({ type: 'create', key, kind: 'source_ask', title, state: 'needs_you', owner: 'owner', origin: key, actionKind: 'answer',
    by: 'rule', reason: `${n} cleared as not mine or wrong`, source: SOURCE, sourceKey: `create:${key}`, at });
  if (!r.item) return null;
  applyCommand({ type: 'add_duty', item: r.item, kind: 'primary', label: title, slots: { suggest: ['stop', 'keep'], source_type: src.type, source_id: src.id },
    by: 'rule', reason: "the owner's pick", source: SOURCE, sourceKey: `duty:${key}` });
  db.prepare('INSERT OR REPLACE INTO source_rules (source_type, source_id, label, rule, ask_item, kept_n, at) VALUES (?, ?, ?, ?, ?, (SELECT kept_n FROM source_rules WHERE source_type = ? AND source_id = ?), ?)')
    .run(src.type, src.id, src.label, 'asked', r.item, src.type, src.id, at);
  console.log(`[clear] asked: stop making these from ${src.type} ${src.id}? (${n} strikes)`);
  return r.item;
}

/** The owner's answer to the ask: stop blocks the source; keep asks again only after 3 more strikes. Both close it. */
export function answerSourceAsk(askItem: string, pick: 'stop' | 'keep', at = isoNow()): ClearResult {
  ensure();
  const r = db.prepare('SELECT source_type, source_id, label FROM source_rules WHERE ask_item = ?').get(askItem) as { source_type: string; source_id: string; label: string | null } | undefined;
  if (!r) return { ok: false, line: "That isn't a question about a source.", why: 'not_an_ask' };
  const label = r.label ?? r.source_id;
  db.prepare('UPDATE source_rules SET rule = ?, at = ?, kept_n = ? WHERE ask_item = ?').run(pick === 'stop' ? 'blocked' : 'kept', at, strikes(r.source_type, r.source_id), askItem);
  const it = getItem(askItem);
  if (it && OPEN_STATES.includes(it.state)) closeItem(askItem, { ...OWNER, reason: pick === 'stop' ? `Stop making these from ${label}` : `Keep making these from ${label}`, at });
  console.log(`[clear] ${pick === 'stop' ? 'blocked' : 'kept'}: ${r.source_type} ${r.source_id}`);
  return { ok: true, line: pick === 'stop' ? `Stopped. Nothing new from ${label} lands on their list (learned_rules turns it back on).` : `Kept. ${label} still files for them.` };
}

/** One example the owner cleared from the ask's source, for its line. */
function lastExample(askItem: string): string | null {
  const r = one<{ source_type: string; source_id: string }>('SELECT source_type, source_id FROM source_rules WHERE ask_item = ?', askItem);
  if (!r) return null;
  return one<{ title: string }>('SELECT i.title FROM source_marks m JOIN items i ON i.id = m.item_id WHERE m.source_type = ? AND m.source_id = ? ORDER BY m.at DESC, m.id DESC LIMIT 1', r.source_type, r.source_id)?.title ?? null;
}

/** Every source the owner stopped: when, and how many it has blocked since. */
export function rulesLearned(): Array<{ type: string; id: string; label: string; at: string; blocked: number }> {
  ensure();
  return (db.prepare("SELECT source_type AS type, source_id AS id, COALESCE(label, source_id) AS label, at FROM source_rules WHERE rule = 'blocked' ORDER BY at DESC").all() as Array<{ type: string; id: string; label: string; at: string }>)
    .map((r) => ({ ...r, blocked: (db.prepare('SELECT COUNT(*) AS n FROM source_block_log WHERE source_type = ? AND source_id = ? AND at >= ?').get(r.type, r.id, r.at) as { n: number }).n }));
}

/** Turn back on: the block goes (kept from now, so it asks again only after 3 more strikes). */
export function unblockSource(type: string, id: string, at = isoNow()): ClearResult {
  ensure();
  const r = db.prepare("SELECT label FROM source_rules WHERE source_type = ? AND source_id = ? AND rule = 'blocked'").get(type, id) as { label: string | null } | undefined;
  if (!r) return { ok: false, line: "That one isn't stopped.", why: 'not_blocked' };
  db.prepare("UPDATE source_rules SET rule = 'kept', at = ?, kept_n = ? WHERE source_type = ? AND source_id = ?").run(at, strikes(type, id), type, id);
  console.log(`[clear] turned back on: ${type} ${id}`);
  return { ok: true, line: `Back on. New things from ${r.label ?? id} land on their list again.` };
}

/** The owner's own "block them" (a sender, from email focus): stopped now, listed and turned back on like any stop. */
export function blockSource(type: string, id: string, label: string, at = isoNow()): void {
  ensure();
  db.prepare(`INSERT INTO source_rules (source_type, source_id, label, rule, ask_item, kept_n, at) VALUES (?, ?, ?, 'blocked', NULL, NULL, ?)
    ON CONFLICT (source_type, source_id) DO UPDATE SET rule = 'blocked', label = excluded.label, at = excluded.at`).run(type, id, label, at);
  console.log(`[clear] blocked by the owner: ${type} ${id}`);
}

/** A source the owner said to stop. Never throws (false on any error). */
export function isBlocked(sourceType: string, sourceId: string): boolean {
  try { ensure(); return !!db.prepare("SELECT 1 FROM source_rules WHERE source_type = ? AND source_id = ? AND rule = 'blocked'").get(sourceType, sourceId); } catch { return false; }
}
/** Every block that stops something, logged and counted (never silent). */
export function noteBlocked(sourceType: string, sourceId: string, what: string): void {
  try {
    ensure();
    db.prepare('INSERT INTO source_block_log (source_type, source_id, what, at) VALUES (?, ?, ?, ?)').run(sourceType, sourceId, what.slice(0, 300), isoNow());
    console.log(`[clear] blocked ${sourceType} ${sourceId}: ${what.slice(0, 120)}`);
  } catch (err) { console.error('[clear] could not log a block:', err instanceof Error ? err.message : err); }
}

/**
 * The mirror made an item for a new row: when its source is blocked, it closes at once (dropped, with why) and its old
 * rows close with it, logged. Called by src/items/mirror.ts right after a create. Never throws.
 */
export function blockIfStopped(itemId: string): boolean {
  try {
    const it = getItem(itemId);
    if (!it || !OPEN_STATES.includes(it.state)) return false;
    const src = sourceOf(it);
    if (!src.auto || !isBlocked(src.type, src.id)) return false;
    const reason = `The owner said stop making these from ${src.label}`;
    const r = applyCommand({ type: 'set_state', item: itemId, to: 'dropped', by: 'rule', reason, source: 'source-block', sourceKey: `blocked:${itemId}`, meta: { blocked: true, source_type: src.type, source_id: src.id } });
    noteBlocked(src.type, src.id, `${it.kind}: ${it.title}`);
    return r.changed;
  } catch (err) {
    console.error('[clear] source block check:', err instanceof Error ? err.message : err);
    return false;
  }
}

/** The assistant's own-mistakes list: items the owner called wrong, newest first. */
export function mistakes(limit = 50): Array<{ item: string; kind: string; title: string; source: string | null; at: string }> {
  ensure();
  return (db.prepare('SELECT item_id AS item, kind, title, source_type, source_id, at FROM item_mistakes ORDER BY id DESC LIMIT ?').all(limit) as Array<{ item: string; kind: string; title: string; source_type: string | null; source_id: string | null; at: string }>)
    .map((r) => ({ item: r.item, kind: r.kind, title: r.title, source: r.source_type ? `${r.source_type}:${r.source_id}` : null, at: r.at }));
}

// ── By text (src/tools/jobs.ts: clear_item, learned_rules) ─────────────────────

const STOP_WORDS = new Set(['the', 'a', 'an', 'my', 'that', 'this', 'it', 'one', 'thing', 'for', 'and', 'to', 'of', 'on', 'with', 'from', 'please', 'clear']);
const tokens = (t: string) => t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
const score = (title: string, want: string[]) => tokens(title).filter((w) => want.some((x) => w.startsWith(x) || x.startsWith(w))).length;
function best<T extends { title: string }>(rows: T[], want: string[]): { pick: T } | { ambiguous: T[] } | null {
  const s = rows.map((r) => ({ r, n: score(r.title, want) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (!s.length) return null;
  if (s.length > 1 && s[0].n === s[1].n) return { ambiguous: s.filter((x) => x.n === s[0].n).map((x) => x.r) };
  return { pick: s[0].r };
}
const which = (rows: Array<{ title: string }>) => rows.slice(0, 4).map((r) => `"${r.title.replace(/\.$/, '')}"`).join(' or ');
/** How long after a clear a bare reason ("that was not mine") still means that clear. */
const RIGHT_AFTER_MS = 30 * 60_000;

/** "clear X, not mine": the owner's words for one open item (or the clear they just made), and the reason. */
export function clearByText(whichText: string, reason?: string | null, now = Date.now()): string {
  if (!itemsOn()) return 'Clearing needs the items list (ITEMS_ENABLED is off). Use stop_job or mark_done.';
  ensure();
  if (reason != null && reason !== '' && !isReason(reason)) return 'The reason is one of: did_it, not_needed, not_mine, wrong.';
  const why = reason ? reason as Reason : null;
  const want = tokens(whichText);
  const recent = db.prepare(`SELECT i.id, i.title, e.at FROM items i JOIN item_events e ON e.item_id = i.id AND e.type = 'state' AND e.source = ?
    WHERE i.state IN ('done','dropped') AND e.seq = (SELECT MAX(seq) FROM item_events x WHERE x.item_id = i.id AND x.type = 'state') AND e.at >= ?
    ORDER BY e.seq DESC LIMIT 30`).all(SOURCE, new Date(now - UNDO_DAYS * 86_400_000).toISOString()) as Array<{ id: string; title: string; at: string }>;
  const upgrade = (id: string) => { const r = clearReason(id, why!, new Date(now).toISOString()); return r.ok ? `${r.line} Cleared as ${REASON_WORDS[why!]}: ${getItem(id)?.title.replace(/\.$/, '')}.${askLine(r.ask)}` : r.line; };
  // A bare reason right after a clear is the reason for that clear.
  if (!want.length && why && recent[0] && now - Date.parse(recent[0].at) <= RIGHT_AFTER_MS) return upgrade(recent[0].id);
  const open = db.prepare(`SELECT * FROM items WHERE state IN (${OPEN_STATES.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT 400`).all(...OPEN_STATES) as ItemRow[];
  const live = open.filter((r) => r.kind !== 'source_ask');
  let pick: ItemRow | undefined;
  if (!want.length) {
    if (live.length !== 1) return live.length ? `Ask which one to clear, in plain words: ${which(live)}?` : 'Nothing is open on their list.';
    pick = live[0];
  } else {
    const m = best(live, want);
    if (m && 'ambiguous' in m) return `Ask which one to clear, in plain words: ${which(m.ambiguous)}?`;
    if (m) pick = m.pick;
    else if (why) {
      const c = best(recent, want);
      if (c && 'pick' in c) return upgrade(c.pick.id);
    }
  }
  if (!pick) return 'Nothing open matches. Say so plainly.';
  const r = clearItem(pick.id, why, new Date(now).toISOString());
  if (!r.ok) return r.line;
  return `Cleared${why ? ` (${REASON_WORDS[why]})` : ''}: ${pick.title.replace(/\.$/, '')}. Tell them in one short line (they can say "undo that" within a week${why ? '' : ', or give a reason: did it, not needed, not mine, wrong'}).${askLine(r.ask)}`;
}
function askLine(ask: string | null | undefined): string {
  if (!ask) return '';
  const it = getItem(ask);
  return it ? ` Then ask them, in one line: "${it.title} Reply stop or keep."` : '';
}

/** learned_rules: the sources the owner stopped, or turn one back on (their words for it). */
export function learnedRulesText(turnOn?: string | null): string {
  ensure();
  const rules = rulesLearned();
  const want = tokens(turnOn ?? '');
  if (want.length) {
    const m = best(rules.map((r) => ({ ...r, title: `${r.label} ${r.id}` })), want);
    if (!m) return rules.length ? `None of the stopped sources match. Stopped: ${rules.map((r) => r.label).join(', ')}.` : 'Nothing is stopped.';
    if ('ambiguous' in m) return `Ask which one to turn back on: ${m.ambiguous.map((r) => r.label).join(' or ')}?`;
    return unblockSource(m.pick.type, m.pick.id).line;
  }
  const lines = rules.map((r) => `- ${r.label}: stopped ${r.at.slice(0, 10)}, ${r.blocked} blocked since`);
  const wrong = mistakes(5);
  const out = [lines.length ? `Sources the owner stopped:\n${lines.join('\n')}` : 'No stopped sources.'];
  if (wrong.length) out.push(`Lately cleared as wrong (the assistant's own mistakes):\n${wrong.map((w) => `- ${w.title}`).join('\n')}`);
  return out.join('\n\n');
}

// The ask in the owner's list, and their answer to it by text (answer_job / stop_job).
registerItemKind('source_ask', {
  line: (it) => { const last = lastExample(it.id); return `${it.title} Reply stop or keep.${last ? ` (Latest: ${last.replace(/\.$/, '')}.)` : ''}`; },
  answer: (it, answer) => {
    const a = answer.trim().toLowerCase();
    const pick = /^(stop|block|yes|yep|yeah|no more|stop them|stop it)\b/.test(a) ? 'stop' : /^(keep|no|nope|leave|fine|keep them|keep it)\b/.test(a) ? 'keep' : null;
    if (!pick) return `Ask them in one line: "${it.title} Reply stop or keep."`;
    return `${answerSourceAsk(it.id, pick).line} Tell them in one short line.`;
  },
  // stop_job on the question itself: no block (the question goes, the source keeps filing).
  stop: (it) => `${answerSourceAsk(it.id, 'keep').line}`,
});
