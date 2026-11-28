// Items to people and to the conversations they came from. Extends the people linking (link.ts, link-pass.ts);
// nothing here creates a person, and linking never changes an item's state, so it never changes what needs the owner.
//   at create  a new item names its one real person from its origin (src/items/apply.ts setOriginCounterparty, which
//              this file registers): the people on its source entry, else on its thread
//   people     an item with no person gets one by (a) a phone or email it carries (calls, errands, emails, replies:
//              the source row, the errand's targets and calls, the title) resolving through the identity tables, or
//              (b) a full name naming exactly one person (the strict rule below; open and recent items only).
//              Never the owner, never a business, never two people: any doubt leaves it unset.
//   episodes   item_episodes (item_id, episode_id, role): the origin entry, then the entries of its thread (an email
//              thread, a text chat, a job's journal, an errand's calls), newest 20. role is 'origin', 'reply' (a text
//              or email from the owner or the assistant) or 'update' (the rest). A sync: a rerun changes nothing.
import db from '../db.js';
import { applyCommand, setOriginCounterparty } from '../items/apply.js';
import { ensureItems, OPEN_STATES, type ItemRow } from '../items/store.js';
import { isBusinessPerson } from './business.js';
import { canonicalPerson, notAPerson, ownerId, personName } from './identity.js';
import { ensureLinks, handlesFor, isOwnerPerson, newLinkCache, normHandle, originCounterparty, personForHandle, type LinkCache } from './link.js';

// A new item names its person from its origin, from the moment this file loads (the items loop and ingest load it).
setOriginCounterparty(originCounterparty);

const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const SOURCE = 'people-link';
/** Per item: the origin plus this many more. */
export const EPISODE_CAP = 20;
/** A thread's entries count from this long before the item's origin (a text chat runs for years). */
const BEFORE_MS = 14 * 86_400_000;
const AFTER_MS = 86_400_000;
const DAY = 86_400_000;
const isOpen = (s: string) => (OPEN_STATES as string[]).includes(s);

let ready = false;
export function ensureItemEpisodes(): void {
  if (ready) return;
  ensureItems(); ensureLinks();
  db.exec(`
  CREATE TABLE IF NOT EXISTS item_episodes (
    item_id TEXT NOT NULL, episode_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('origin', 'update', 'reply')),
    linked_at TEXT NOT NULL, PRIMARY KEY (item_id, episode_id)
  );
  CREATE INDEX IF NOT EXISTS item_episodes_episode ON item_episodes (episode_id);`);
  ready = true;
}

// ---------- the strict name rule ----------

/** Words that make a name an organisation's, not a person's. */
const ORG_WORDS = /\b(gas|health|fitness|soccer|league|payments?|settlement|electric|water|energy|utilit\w*|airlines?|hotel|bakery|cafe|pizza|club|academy|partners|advisors?|consulting|solutions|systems|technolog\w*|software|digital|news|media|press|insurance|benefits|credit|card|inc|llc|ltd|corp|company|co|arts|dental|clinic|factory|store|shop|school|services?|group|labs?|university|church|restaurant|farm|hospital|motors|auto|realty|pharmacy|center|centre|studio|salon|market|foundation|association|gutters|plumbing|roofing)\b/i;
const AUTOMATED = /no-?reply|noreply|notifications?|alerts?|billing|receipts?|orders?|info|support|news|updates?|service|invoice|statements?|correspondence|automation|marketing|mailer|^e\./i;
/** A business stored as a person: its email is its name squashed together, or it only writes from automated addresses and has no phone. */
function looksLikeOrg(id: number, name: string): boolean {
  let ids: Array<{ type: string; value_norm: string }> = [];
  try { ids = db.prepare('SELECT type, value_norm FROM person_identifiers WHERE person_id = ?').all(id) as typeof ids; } catch { return false; }
  const squashed = name.toLowerCase().replace(/[^a-z]/g, '');
  const mails = ids.filter((x) => x.type === 'email').map((x) => x.value_norm.toLowerCase());
  if (mails.some((m) => m.split('@')[0].replace(/[^a-z]/g, '') === squashed)) return true;
  return mails.length > 0 && !ids.some((x) => x.type === 'phone') && mails.every((m) => AUTOMATED.test(m.split('@')[0]) || /@(?:e|mail|email|em)\./.test(m));
}
let nameIndex: Map<string, number | null> | null = null;
/** Full names of people (two words or more, not a business) and the owner's own nicknames for them; a name two people share maps to null. */
function names(): Map<string, number | null> {
  if (nameIndex) return nameIndex;
  const m = new Map<string, number | null>();
  const add = (k: string, id: number) => { const n = k.toLowerCase().replace(/\s+/g, ' ').trim(); if (!n) return; m.set(n, m.has(n) && m.get(n) !== id ? null : id); };
  try {
    for (const r of db.prepare('SELECT id, name, relationship FROM people WHERE name IS NOT NULL').all() as Array<{ id: number; name: string; relationship: string | null }>) {
      if (!/^\S+\s+\S+/.test(r.name.trim()) || /@/.test(r.name) || ORG_WORDS.test(r.name) || /^(company|business|org)/i.test(r.relationship ?? '') || looksLikeOrg(r.id, r.name) || isBusinessPerson(r.id)) continue;
      add(r.name, canonicalPerson(r.id));
    }
  } catch { /* no people table */ }
  // The owner's own nicknames (the profile's people `aliases`).
  try { for (const r of db.prepare("SELECT person_id AS id, alias_norm AS a FROM person_aliases WHERE source = 'profile.people'").all() as Array<{ id: number; a: string }>) add(r.a, canonicalPerson(r.id)); } catch { /* no aliases */ }
  return (nameIndex = m);
}
export function resetNameIndex(): void { nameIndex = null; }
/** The strict name rule on any text: a full name or the owner's saved nickname naming exactly one known person, never a
 *  business, never the owner; any doubt is ambiguous. It says who an item is with, never proof of anything. */
export function matchNames(raw: string): { person: number; name: string } | { ambiguous: string[] } | null {
  const text = ` ${raw.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ')} `;
  let me: number | null = null; try { me = ownerId(); } catch { /* none */ }
  const hits = new Map<number, string>(); const ambiguous: string[] = [];
  for (const [n, id] of names()) {
    const k = ` ${n.replace(/[^a-z0-9' ]+/g, ' ')} `;
    if (!text.includes(k)) continue;
    // The origin's own doubt ("Sam Rivera (likely)") isn't a name match.
    if (text.includes(`${k}likely `)) { ambiguous.push(`${n} (likely)`); continue; }
    if (id == null) { ambiguous.push(n); continue; }
    if (id !== me && !isOwnerPerson(id)) hits.set(id, n);
  }
  if (ambiguous.length || hits.size > 1) return { ambiguous: [...ambiguous, ...hits.values()] };
  const [hit] = [...hits];
  return hit ? { person: hit[0], name: hit[1] } : null;
}
/** The strict rule on a task's own words (its title and description). Omi's to-dos are left out: many people talk there. */
export function nameMatchOf(ref: string): { person: number; name: string } | { ambiguous: string[] } | null {
  const m = /^task:(\d+)$/.exec(ref);
  if (!m || !hasTable('tasks')) return null;
  const t = db.prepare('SELECT title, description, source FROM tasks WHERE id = ?').get(Number(m[1])) as { title: string; description: string | null; source: string | null } | undefined;
  if (!t || t.source === 'omi') return null;
  return matchNames([t.title, t.description].filter(Boolean).join(' • '));
}

// ---------- items to episodes ----------

/** The record source each source_ref prefix is written under, so a lookup uses the (source, source_ref) index. */
const SOURCE_OF: Record<string, string> = {
  imessage_log: 'imessage', email_open_loops: 'email', call_log: 'call', call_notes: 'call', actions: 'actions', jobs: 'jobs', job_journal: 'job_journal', messages: 'messages', omi: 'omi',
};
interface Ep { id: string; source: string; source_ref: string; thread_ref: string | null; t_ref: string | null; trust: string }
const EP_COLS = 'id, source, source_ref, thread_ref, t_ref, trust';
function bySourceRef(ref: string): Ep[] {
  const src = SOURCE_OF[ref.split(':')[0]];
  if (!src) return [];
  return db.prepare(`SELECT ${EP_COLS} FROM episodes WHERE source = ? AND source_ref = ? AND deleted_at IS NULL`).all(src, ref) as Ep[];
}
const one = <T>(sql: string, ...a: unknown[]): T | undefined => { try { return db.prepare(sql).get(...a) as T | undefined; } catch { return undefined; } };
const all = <T>(sql: string, ...a: unknown[]): T[] => { try { return db.prepare(sql).all(...a) as T[]; } catch { return []; } };

/** What an item's ref points at: the record entries it is (direct) and the threads it lives in. */
export function refTargets(ref: string): { direct: string[]; threads: string[] } {
  const direct: string[] = []; const threads: string[] = [];
  const [pre, ...rest] = ref.split(':');
  const id = rest.join(':');
  const n = /^\d+$/.test(id) ? Number(id) : null;
  switch (pre) {
    case 'imessage_log': case 'email_open_loops': case 'call_log': case 'call_notes': case 'messages':
      direct.push(ref); break;
    case 'omi': { direct.push(ref); const c = /^([\w-]+)/.exec(id)?.[1]; if (c) threads.push(`omi:${c}`); } break;
    case 'action': case 'actions': if (n != null) { direct.push(`actions:${n}`); threads.push(`actions:${n}`); } break;
    case 'job': case 'jobs': if (n != null) {
      direct.push(`jobs:${n}`); threads.push(`jobs:${n}`);
      // A text loop ("text:<chat>:owe_reply:…"): the chat it is about.
      const t = /^text:([^:]+):/.exec(one<{ ref: string | null }>('SELECT ref FROM jobs WHERE id = ?', n)?.ref ?? '');
      if (t) threads.push(`imessage:${t[1]}`);
    } break;
    case 'errand': case 'errands': if (n != null) {
      const a = one<{ action_id: number | null }>('SELECT action_id FROM errands WHERE id = ?', n)?.action_id;
      if (a) { direct.push(`actions:${a}`); threads.push(`actions:${a}`); }
      for (const c of all<{ id: number }>('SELECT id FROM call_log WHERE errand_id = ? ORDER BY id', n)) direct.push(`call_log:${c.id}`);
    } break;
    case 'task': case 'tasks': if (n != null) {
      const s = one<{ source_ref: string | null }>('SELECT source_ref FROM tasks WHERE id = ?', n)?.source_ref ?? '';
      let m: RegExpExecArray | null;
      if ((m = /^omi:([\w-]+)/.exec(s))) threads.push(`omi:${m[1]}`);
      else if ((m = /^job:(\d+)$/.exec(s))) { direct.push(`jobs:${m[1]}`); threads.push(`jobs:${m[1]}`); }
      else if ((m = /^text:([^:]+):/.exec(s))) threads.push(`imessage:${m[1]}`);
      for (const l of all<{ id: number }>('SELECT id FROM email_open_loops WHERE task_id = ? ORDER BY id', n)) direct.push(`email_open_loops:${l.id}`);
    } break;
  }
  return { direct, threads };
}

/** Evidence that is a message in its own right. */
const MESSAGE_REF = /^(imessage_log|email_open_loops|call_log|call_notes):/;
const ms = (s: string | null | undefined) => { const t = s ? Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`) : NaN; return Number.isNaN(t) ? null : t; };
export type Role = 'origin' | 'update' | 'reply';
/** Sources that are a written conversation with someone (a text, an email). A call is one whole talk. */
const CONVERSATION = new Set(['imessage', 'email']);
type ItemLike = Pick<ItemRow, 'id' | 'legacy_ref' | 'state' | 'created_at' | 'updated_at'>;
/** The record entries an item should link to, origin first. Pure read. */
export function itemEpisodesFor(it: ItemLike, now = Date.now()): Array<{ episode_id: string; role: Role }> {
  if (!hasTable('episodes')) return [];
  const ev = all<{ ref: string; role: string }>('SELECT ref, role FROM item_evidence WHERE item_id = ? ORDER BY added_at', it.id);
  const originRefs = [...new Set([...(it.legacy_ref ? [it.legacy_ref] : []), ...ev.filter((e) => e.role === 'origin').map((e) => e.ref)])];
  // Later evidence counts only when it is a message itself (an email or text that came in on the item): a later job,
  // task or action ref may be a same-title twin, so it never brings its entries or its thread.
  const otherRefs = [...new Set(ev.map((e) => e.ref))].filter((r) => !originRefs.includes(r) && MESSAGE_REF.test(r));
  const originEps: Ep[] = []; const directEps: Ep[] = []; const threads = new Set<string>();
  for (const ref of originRefs) { const t = refTargets(ref); for (const d of t.direct) originEps.push(...bySourceRef(d)); t.threads.forEach((x) => threads.add(x)); }
  for (const ref of otherRefs) for (const d of refTargets(ref).direct) directEps.push(...bySourceRef(d));
  // The origin: the earliest entry of its origin refs (an errand's action before its calls).
  originEps.sort((a, b) => (ms(a.t_ref) ?? 0) - (ms(b.t_ref) ?? 0));
  const origin = originEps[0] ?? null;
  for (const e of originEps) if (e.thread_ref) threads.add(e.thread_ref);
  for (const e of originEps.slice(1)) directEps.push(e);
  // The owner's chat with the assistant is never a person's conversation. A phone's call history is many separate
  // calls: an errand's own calls come in through its errand_id, never through the number.
  for (const t of [...threads]) if (t.startsWith('main:') || t.startsWith('phone:')) threads.delete(t);
  const anchor = ms(origin?.t_ref) ?? ms(it.created_at) ?? now;
  const end = isOpen(it.state) ? now : Math.max(ms(it.updated_at) ?? now, anchor);
  const lo = new Date(anchor - BEFORE_MS).toISOString(), hi = new Date(end + AFTER_MS).toISOString();
  const inThread = db.prepare(`SELECT ${EP_COLS} FROM episodes WHERE thread_ref = ? AND t_ref >= ? AND t_ref <= ? AND deleted_at IS NULL ORDER BY t_ref DESC LIMIT ${EPISODE_CAP + 1}`);
  const threadEps: Ep[] = [];
  for (const t of threads) threadEps.push(...inThread.all(t, lo, hi) as Ep[]);
  const out: Array<{ episode_id: string; role: Role }> = [];
  const seen = new Set<string>();
  if (origin) { out.push({ episode_id: origin.id, role: 'origin' }); seen.add(origin.id); }
  const roleOf = (e: Ep): Role => (CONVERSATION.has(e.source) && (e.trust === 'owner' || e.trust === 'assistant') ? 'reply' : 'update');
  const newest = (a: Ep, b: Ep) => (ms(b.t_ref) ?? 0) - (ms(a.t_ref) ?? 0) || (a.id < b.id ? -1 : 1);
  for (const e of [...directEps.sort(newest), ...threadEps.sort(newest)]) {
    if (out.length - (origin ? 1 : 0) >= EPISODE_CAP) break;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push({ episode_id: e.id, role: roleOf(e) });
  }
  return out;
}

/** Make an item's rows what itemEpisodesFor says. apply false: count only. */
export function syncItemEpisodes(it: ItemLike, o: { apply: boolean; now?: number }): { added: number; removed: number; changed: number; rows: number } {
  ensureItemEpisodes();
  const want = itemEpisodesFor(it, o.now);
  const have = new Map((db.prepare('SELECT episode_id, role FROM item_episodes WHERE item_id = ?').all(it.id) as Array<{ episode_id: string; role: string }>).map((r) => [r.episode_id, r.role]));
  const wanted = new Map(want.map((w) => [w.episode_id, w.role]));
  let added = 0, removed = 0, changed = 0;
  const at = new Date(o.now ?? Date.now()).toISOString();
  for (const [e, role] of wanted) {
    const h = have.get(e);
    if (h === role) continue;
    if (h == null) { added++; if (o.apply) db.prepare('INSERT INTO item_episodes (item_id, episode_id, role, linked_at) VALUES (?, ?, ?, ?)').run(it.id, e, role, at); }
    else { changed++; if (o.apply) db.prepare('UPDATE item_episodes SET role = ? WHERE item_id = ? AND episode_id = ?').run(role, it.id, e); }
  }
  for (const e of have.keys()) if (!wanted.has(e)) { removed++; if (o.apply) db.prepare('DELETE FROM item_episodes WHERE item_id = ? AND episode_id = ?').run(it.id, e); }
  return { added, removed, changed, rows: want.length };
}

const ITEM_COLS = 'id, kind, title, state, legacy_ref, counterparty_entity_id, created_at, updated_at';
type Item = Pick<ItemRow, 'id' | 'kind' | 'title' | 'state' | 'legacy_ref' | 'counterparty_entity_id' | 'created_at' | 'updated_at'>;
/** Every item (the backfill), or only those made or moved in the last `recentDays` (the nightly pass). */
export function stepItemEpisodes(o: { apply: boolean; recentDays?: number; now?: number }) {
  ensureItemEpisodes();
  const now = o.now ?? Date.now();
  const count = () => ({ rows: (db.prepare('SELECT COUNT(*) AS n FROM item_episodes').get() as { n: number }).n, items: (db.prepare('SELECT COUNT(DISTINCT item_id) AS n FROM item_episodes').get() as { n: number }).n });
  const before = count();
  const since = o.recentDays != null ? new Date(now - o.recentDays * DAY).toISOString() : null;
  const items = (since
    ? db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE created_at >= ? OR updated_at >= ? ORDER BY created_at`).all(since, since)
    : db.prepare(`SELECT ${ITEM_COLS} FROM items ORDER BY created_at`).all()) as Item[];
  let added = 0, removed = 0, changed = 0, touched = 0;
  db.transaction(() => {
    for (const it of items) {
      const r = syncItemEpisodes(it, { apply: o.apply, now });
      added += r.added; removed += r.removed; changed += r.changed;
      if (r.added || r.removed || r.changed) touched++;
    }
  })();
  return { items_read: items.length, before, after: o.apply ? count() : before, added, removed, changed, items_touched: touched };
}

// ---------- items to people ----------

const MASS_MAIL = /no-?reply|notifications?@|alerts?@|billing@|receipts?@|orders?@|info@|support@|news@|updates?@|service@|mailer|marketing|hello@/i;
const PHONE_IN_TEXT = /(?<![\d+])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g;
const MAIL_IN_TEXT = /[\w.+-]+@[\w-]+\.[\w.]+/g;
/** The kinds that are a call or a message to someone: their contact details say who they are with. */
export const CONTACT_KINDS = new Set(['call', 'errand', 'email', 'reply_owed', 'booking', 'waiting_on']);
type Pick1 = { person: number; via?: string } | { ambiguous: number[] } | null;
const real = (p: number | null): number | null => {
  if (p == null) return null;
  const c = canonicalPerson(p);
  return isOwnerPerson(c) || notAPerson(c) || isBusinessPerson(c) ? null : c;
};
/** The one real person an item's phones and emails name: its source rows, an errand's targets and calls, its title. */
export function contactPerson(it: Pick<ItemRow, 'id' | 'title' | 'legacy_ref'>, cache: LinkCache = newLinkCache()): Pick1 {
  const refs = [...new Set([...(it.legacy_ref ? [it.legacy_ref] : []), ...all<{ ref: string }>('SELECT ref FROM item_evidence WHERE item_id = ?', it.id).map((r) => r.ref)])];
  const found = new Set<number>(); const via: string[] = [];
  const add = (type: 'phone' | 'email' | 'handle' | 'person', raw: string, where: string) => {
    if (type === 'email' && MASS_MAIL.test(raw)) return;
    const n = normHandle({ type, raw });
    const p = n ? real(personForHandle(n)) : null;
    if (p != null) { found.add(p); via.push(where); }
  };
  for (const ref of refs) {
    const t = refTargets(ref);
    for (const d of t.direct) for (const h of handlesFor({ source_ref: d, thread_ref: null }, cache).handles) add(h.type, h.raw, `${d} ${h.field}`);
    const e = /^errands?:(\d+)$/.exec(ref);
    if (e) {
      const env = one<{ envelope_json: string }>('SELECT envelope_json FROM errands WHERE id = ?', Number(e[1]))?.envelope_json;
      try { for (const tg of (JSON.parse(env ?? '{}').targets ?? []) as Array<{ phone?: string; email?: string }>) { if (tg.phone) add('phone', tg.phone, `${ref} target`); if (tg.email) add('email', tg.email, `${ref} target`); } } catch { /* bad envelope */ }
    }
  }
  for (const m of (it.title ?? '').matchAll(PHONE_IN_TEXT)) add('phone', m[0], 'title phone');
  for (const m of (it.title ?? '').matchAll(MAIL_IN_TEXT)) add('email', m[0], 'title email');
  if (found.size === 1) return { person: [...found][0], via: via[0] };
  if (found.size > 1) return { ambiguous: [...found] };
  return null;
}
/** A full name naming exactly one person, by the strict rule (a task's own words when it has one, else the title). */
export function namedPerson(it: Pick<ItemRow, 'id' | 'title' | 'legacy_ref'>): Pick1 {
  const refs = [...(it.legacy_ref ? [it.legacy_ref] : []), ...all<{ ref: string }>("SELECT ref FROM item_evidence WHERE item_id = ? AND role = 'origin'", it.id).map((r) => r.ref)];
  const task = refs.find((r) => /^task:\d+$/.test(r));
  const m = task ? nameMatchOf(task) : matchNames(it.title);
  if (!m) return null;
  if ('ambiguous' in m) return { ambiguous: [] };
  const p = real(m.person);
  return p == null ? null : { person: p };
}

export interface PeopleStep {
  before: { unset: number; open_unset: number };
  filled: { named: number; contact: number };
  ambiguous: number;
  samples: Array<{ item: string; kind: string; state: string; title: string; person: string; via: string }>;
}
/**
 * Fill the person: contact (any call, errand, email or reply) and named (open, or moved in the last `recentDays`).
 * Exact identifiers win over a name. Never overwrites a person that is there.
 */
export function stepItemPeople(o: { apply: boolean; recentDays?: number; now?: number }): PeopleStep {
  ensureItemEpisodes();
  resetNameIndex();
  const now = o.now ?? Date.now();
  const recent = new Date(now - (o.recentDays ?? 30) * DAY).toISOString();
  const items = db.prepare(`SELECT ${ITEM_COLS} FROM items WHERE counterparty_entity_id IS NULL ORDER BY created_at`).all() as Item[];
  const before = { unset: items.length, open_unset: items.filter((i) => isOpen(i.state)).length };
  const filled = { named: 0, contact: 0 };
  let ambiguous = 0;
  const samples: PeopleStep['samples'] = [];
  const cache = newLinkCache();
  db.transaction(() => {
    for (const it of items) {
      let pick: { person: number; via: keyof typeof filled; why: string } | null = null;
      if (CONTACT_KINDS.has(it.kind)) {
        const c = contactPerson(it, cache);
        if (c && 'person' in c) pick = { person: c.person, via: 'contact', why: `contact detail (${c.via ?? ''})` };
        else if (c) { ambiguous++; continue; }
      }
      if (!pick && (isOpen(it.state) || it.updated_at >= recent)) {
        const n = namedPerson(it);
        if (n && 'person' in n) pick = { person: n.person, via: 'named', why: 'name-match' };
        else if (n) { ambiguous++; continue; }
      }
      if (!pick) continue;
      const entity = `people:${pick.person}`;
      const ok = o.apply
        ? applyCommand({ type: 'set_counterparty', item: it.id, entity, by: 'rule', reason: pick.why.slice(0, 120), source: SOURCE, sourceKey: `item-person:${it.id}:${pick.person}` }).changed
        : true;
      if (!ok) continue;
      filled[pick.via]++;
      if (samples.length < 40) samples.push({ item: it.id, kind: it.kind, state: it.state, title: it.title, person: personName(pick.person), via: pick.why });
    }
  })();
  return { before, filled, ambiguous, samples };
}
