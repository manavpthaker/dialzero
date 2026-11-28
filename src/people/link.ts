// People linking: record entries (episodes) to people, by exact identifiers only. The cheap half, run as rows arrive:
//   linkEpisode     an entry's sender and participants (the raw phone, email or handle it carries) to people, written
//                   into episode_people; the raw handles are kept in episode_handles so a later identifier heals them
//   relinkValue     a phone or email just saved on a person: the past entries that used it get that person
//   originPerson    the one real person an item's source entry or thread is with (never the owner, never a business)
// Never the owner: their own contact row(s) and every identifier on them, plus the handles in their env, never match.
// Nothing here calls a model or throws into a caller (the record's write hook wraps every call).
import db from '../db.js';
import { canonicalPerson, ensureIdentity, normalizeEmail, normalizeName, normalizePhone, notAPerson, ownerId, resolveIdentifier } from './identity.js';
import { isBusinessPerson } from './business.js';
import { ownerHandles, isOwnerSubject } from '../lib/memory-rules.js';
import { ownAddresses } from '../lib/owner-identity.js';

export type HandleType = 'phone' | 'email' | 'handle' | 'person';
export interface Handle { type: HandleType; raw: string; role: 'actor' | 'participant'; field: string }

let ready = false;
export function ensureLinks(): void {
  if (ready) return;
  ensureIdentity();
  db.exec(`
  CREATE TABLE IF NOT EXISTS episode_handles (
    episode_id TEXT NOT NULL, type TEXT NOT NULL, value_norm TEXT NOT NULL, role TEXT NOT NULL, field TEXT,
    PRIMARY KEY (episode_id, type, value_norm, role)
  );
  CREATE INDEX IF NOT EXISTS episode_handles_value ON episode_handles (value_norm, type);
  CREATE TABLE IF NOT EXISTS episode_people (episode_id TEXT NOT NULL, person_id INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY (episode_id, person_id, role));
  CREATE INDEX IF NOT EXISTS episode_people_person ON episode_people (person_id);`);
  ready = true;
}
const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

// ---------- the owner ----------

let owner: { at: number; ids: Set<number>; values: Set<string> } | null = null;
export function resetOwnerCache(): void { owner = null; }
/**
 * The owner's contact rows and every identifier that is theirs: their own row (ownerId), any row holding one of their
 * phones or addresses, a row named as them ("Rivera, Alex"), a "+self" row or their own address with a tag, and an
 * initials row ("A Rivera") that has no phone of anyone else.
 */
export function ownerPeople(): { ids: Set<number>; values: Set<string> } {
  if (owner && Date.now() - owner.at < 60_000) return owner;
  ensureIdentity();
  const ids = new Set<number>(); const values = new Set<string>();
  const me = ownerId();
  if (me != null) ids.add(me);
  let h: { emails: string[]; phones: string[] } = { emails: [], phones: [] };
  try { h = ownerHandles(); } catch { /* no profile */ }
  const myMails = [...h.emails, ...ownAddresses()].map((e) => normalizeEmail(e)).filter((e): e is string => !!e);
  for (const p of h.phones) { const v = normalizePhone(p); if (v) values.add(v); }
  for (const e of myMails) values.add(e);
  for (const v of values) for (const r of db.prepare('SELECT person_id FROM person_identifiers WHERE value_norm = ?').all(v) as Array<{ person_id: number }>) ids.add(canonicalPerson(r.person_id));
  // "alex+self@…": their own address with a tag.
  const base = new Set(myMails.map((e) => e.replace(/\+[^@]*@/, '@')));
  if (base.size) for (const r of db.prepare("SELECT person_id, value_norm FROM person_identifiers WHERE type = 'email' AND value_norm LIKE '%+%@%'").all() as Array<{ person_id: number; value_norm: string }>) {
    if (base.has(r.value_norm.replace(/\+[^@]*@/, '@'))) ids.add(canonicalPerson(r.person_id));
  }
  const myName = me != null ? normalizeName((db.prepare('SELECT name FROM people WHERE id = ?').get(me) as { name: string } | undefined)?.name ?? '') : '';
  const toks = myName.includes(' ') ? myName.split(' ') : [];
  // "Rivera, Alex" normalises to "rivera alex": their first initial is the first letter of whichever token isn't the surname.
  const forms = toks.length >= 2 ? [[toks[0], toks[toks.length - 1]], [toks[toks.length - 1], toks[0]]] : [];
  try {
    for (const r of db.prepare('SELECT id, name FROM people').all() as Array<{ id: number; name: string }>) {
      const n = normalizeName(r.name);
      let mine = /\+self\b/i.test(r.name) || (() => { try { return isOwnerSubject(r.name); } catch { return false; } })();
      if (!mine && forms.length && /^[a-z]{1,3} [a-z]+$/.test(n)) {
        const [ini, last] = n.split(' ');
        if (forms.some(([f, l]) => l === last && ini[0] === f[0] && ini !== f)) {
          const phones = (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'phone'").all(r.id) as Array<{ value_norm: string }>).map((x) => x.value_norm);
          mine = phones.every((p) => values.has(p));
        }
      }
      if (mine) ids.add(canonicalPerson(r.id));
    }
  } catch { /* no people table */ }
  for (const id of ids) for (const r of db.prepare('SELECT value_norm FROM person_identifiers WHERE person_id = ?').all(id) as Array<{ value_norm: string }>) values.add(r.value_norm);
  owner = { at: Date.now(), ids, values };
  return owner;
}
export const isOwnerPerson = (id: number) => ownerPeople().ids.has(canonicalPerson(id));

// ---------- the handles an entry carries ----------

const GROUP_CHAT = /^(chat\d+|[0-9a-f]{32})$/i;
const json = (s: unknown): Record<string, unknown> => { try { const v = JSON.parse(String(s ?? '')); return v && typeof v === 'object' ? v as Record<string, unknown> : {}; } catch { return {}; } };
type Row = Record<string, unknown>;
/** Per-run lookups (a chat's senders, which tables exist), so a fill over thousands of rows asks each once. */
export interface LinkCache { chats: Map<string, string[]>; tables: Map<string, boolean> }
export const newLinkCache = (): LinkCache => ({ chats: new Map(), tables: new Map() });
function one(cache: LinkCache, table: string, sql: string, ...args: unknown[]): Row | undefined {
  if (!cache.tables.has(table)) cache.tables.set(table, hasTable(table));
  if (!cache.tables.get(table)) return undefined;
  try { return db.prepare(sql).get(...args) as Row | undefined; } catch { return undefined; }
}
function chatSenders(cache: LinkCache, chat: string): string[] {
  if (!cache.chats.has(chat)) {
    let s: string[] = [];
    try { s = (db.prepare("SELECT DISTINCT sender FROM imessage_log WHERE chat_id = ? AND sender != 'me'").all(chat) as Array<{ sender: string }>).map((r) => r.sender); } catch { s = []; }
    cache.chats.set(chat, s.sort());
  }
  return cache.chats.get(chat)!;
}
function actionHandles(cache: LinkCache, id: number, role: Handle['role'] = 'participant'): Handle[] {
  const a = one(cache, 'actions', 'SELECT payload_json FROM actions WHERE id = ?', id);
  if (!a) return [];
  const d = json(a.payload_json);
  const out: Handle[] = [];
  if (typeof d.person_id === 'number') out.push({ type: 'person', raw: String(d.person_id), role, field: 'action.person_id' });
  for (const k of ['to', 'chat_id']) {
    const v = d[k];
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === 'string' && x.trim()) out.push({ type: 'handle', raw: x, role, field: `action.${k}` });
  }
  return out;
}
function textPhone(ref: unknown, field: string): Handle[] {
  const m = /^text:(\+?\d{10,15}):/.exec(String(ref ?? ''));
  return m ? [{ type: 'phone', raw: m[1], role: 'participant', field }] : [];
}
function chatHandles(cache: LinkCache, chat: string, where: string): Handle[] {
  return [{ type: 'handle', raw: chat, role: 'participant', field: `${where} chat` }, ...chatSenders(cache, chat).map((s): Handle => ({ type: 'handle', raw: s, role: 'participant', field: `${where} chat member` }))];
}

/** The exact identifiers an entry carries, read from its source row, and which way it went ('in', 'out' or null). */
export function handlesFor(ep: { source_ref: string; thread_ref: string | null }, cache: LinkCache = newLinkCache()): { handles: Handle[]; direction: 'in' | 'out' | null } {
  const [pre, ...rest] = ep.source_ref.split(':');
  const num = /^\d+$/.test(rest[0] ?? '') ? Number(rest[0]) : null;
  const out: Handle[] = [];
  let direction: 'in' | 'out' | null = null;
  if (pre === 'imessage_log' && num != null) {
    const r = one(cache, 'imessage_log', 'SELECT chat_id, sender, direction FROM imessage_log WHERE id = ?', num);
    if (r) {
      direction = r.direction === 'out' ? 'out' : 'in';
      if (r.direction !== 'out' && r.sender) out.push({ type: 'handle', raw: String(r.sender), role: 'actor', field: 'imessage sender' });
      if (r.chat_id) out.push(...chatHandles(cache, String(r.chat_id), 'imessage'));
    }
  } else if (pre === 'email_open_loops' && num != null) {
    const r = one(cache, 'email_open_loops', 'SELECT contact, metadata_json FROM email_open_loops WHERE id = ?', num);
    if (r) {
      direction = json(r.metadata_json).source_direction === 'out' ? 'out' : 'in';
      if (r.contact) {
        if (direction === 'in') out.push({ type: 'email', raw: String(r.contact), role: 'actor', field: 'email_open_loops.contact' });
        out.push({ type: 'email', raw: String(r.contact), role: 'participant', field: 'email_open_loops.contact' });
      }
    }
  } else if (pre === 'call_log' && num != null) {
    const r = one(cache, 'call_log', 'SELECT phone, action_id FROM call_log WHERE id = ?', num);
    direction = 'out';
    if (r?.phone) out.push({ type: 'phone', raw: String(r.phone), role: 'participant', field: 'call_log.phone' });
    if (r?.action_id) out.push(...actionHandles(cache, Number(r.action_id)));
  } else if (pre === 'call_notes' && num != null) {
    const r = one(cache, 'call_notes', 'SELECT phone_key, direction FROM call_notes WHERE id = ?', num);
    direction = r?.direction === 'callback' ? 'in' : 'out';
    if (r?.phone_key) out.push({ type: 'phone', raw: String(r.phone_key), role: 'participant', field: 'call_notes.phone_key' });
  } else if (pre === 'actions' && num != null) {
    const r = one(cache, 'actions', 'SELECT kind FROM actions WHERE id = ?', num);
    if (r && (r.kind === 'message' || r.kind === 'call')) direction = 'out';
    out.push(...actionHandles(cache, num));
  } else if (pre === 'jobs' || pre === 'job_journal') {
    let job = pre === 'jobs' ? num : null;
    if (pre === 'job_journal') { const m = /^jobs:(\d+)$/.exec(ep.thread_ref ?? ''); job = m ? Number(m[1]) : null; }
    const ref = job != null ? String(one(cache, 'jobs', 'SELECT ref FROM jobs WHERE id = ?', job)?.ref ?? '') : '';
    out.push(...textPhone(ref, 'job.ref text:'));
    const a = /^action:(\d+)$/.exec(ref);
    if (a) out.push(...actionHandles(cache, Number(a[1])));
  }
  return { handles: out, direction };
}

/** A handle in the form person_identifiers keeps it (E.164 phone, lowercase email, else the raw handle lowercased). */
export function normHandle(h: Pick<Handle, 'type' | 'raw'>): { type: HandleType; value: string } | null {
  const raw = (h.raw ?? '').trim();
  if (!raw || raw === 'me' || raw === 'main') return null;
  if (h.type === 'person') return /^\d+$/.test(raw) ? { type: 'person', value: raw } : null;
  if (GROUP_CHAT.test(raw)) return null; // a group chat's id is not an identifier; its members are
  const e = normalizeEmail(raw); if (e) return { type: 'email', value: e };
  if (h.type === 'email') return null;
  const p = normalizePhone(raw); if (p) return { type: 'phone', value: p };
  if (h.type === 'phone') return /^\d{3,6}$/.test(raw.replace(/\D/g, '')) ? { type: 'handle', value: raw.replace(/\D/g, '') } : null;
  return { type: 'handle', value: raw.toLowerCase() };
}
/** The live person a handle names, or null (the owner, rows that are not people, nobody). */
export function personForHandle(h: { type: HandleType; value: string }): number | null {
  const me = ownerPeople();
  if (me.values.has(h.value)) return null;
  let p: number | null = null;
  if (h.type === 'person') p = canonicalPerson(Number(h.value));
  else p = resolveIdentifier(h.type === 'handle' ? 'handle' : h.type, h.value)?.personId ?? null;
  if (p == null || me.ids.has(p) || notAPerson(p)) return null;
  return p;
}

/**
 * Link one entry by its exact handles: keep the handles, add the people. dry: count only. Returns the new
 * episode_people rows (person, role) and the handles that matched nobody.
 */
export function linkEpisode(episodeId: string, ep: { source_ref: string; thread_ref: string | null }, o: { cache?: LinkCache; dry?: boolean } = {}): { added: Array<[number, string]>; unmatched: string[]; handles: number } {
  ensureLinks();
  const { handles } = handlesFor(ep, o.cache);
  const added: Array<[number, string]> = []; const unmatched: string[] = [];
  const keep = db.prepare('INSERT OR IGNORE INTO episode_handles (episode_id, type, value_norm, role, field) VALUES (?, ?, ?, ?, ?)');
  const ins = db.prepare('INSERT OR IGNORE INTO episode_people (episode_id, person_id, role) VALUES (?, ?, ?)');
  const has = db.prepare('SELECT 1 FROM episode_people WHERE episode_id = ? AND person_id = ? AND role = ?');
  const seen = new Set<string>();
  for (const h of handles) {
    const n = normHandle(h);
    if (!n) continue;
    if (!o.dry) keep.run(episodeId, n.type, n.value, h.role, h.field);
    const p = personForHandle(n);
    if (p == null) { if (!ownerPeople().values.has(n.value)) unmatched.push(n.value); continue; }
    const k = `${p}:${h.role}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (o.dry ? !has.get(episodeId, p, h.role) : ins.run(episodeId, p, h.role).changes > 0) added.push([p, h.role]);
  }
  return { added, unmatched: [...new Set(unmatched)], handles: handles.length };
}
/** The record's write hook (writeEpisodes): never throws, never blocks on anything but a few indexed reads. */
export function linkEpisodeSafe(episodeId: string, ep: { source_ref: string; thread_ref: string | null }, cache?: LinkCache): number {
  try { return linkEpisode(episodeId, ep, { cache }).added.length; } catch (err) { console.warn('[people-link] episode', ep.source_ref, err instanceof Error ? err.message : err); return 0; }
}

/** A phone or email just saved on a person: the past entries that carried it now have that person. Never throws. */
export function relinkValue(valueNorm: string, personId: number): number {
  try {
    if (!hasTable('episode_handles')) return 0;
    ensureLinks();
    const p = canonicalPerson(personId);
    if (ownerPeople().ids.has(p) || ownerPeople().values.has(valueNorm) || notAPerson(p)) return 0;
    const ins = db.prepare('INSERT OR IGNORE INTO episode_people (episode_id, person_id, role) VALUES (?, ?, ?)');
    let n = 0;
    for (const r of db.prepare("SELECT episode_id, role FROM episode_handles WHERE value_norm = ? AND type IN ('phone', 'email', 'handle')").all(valueNorm) as Array<{ episode_id: string; role: string }>) n += ins.run(r.episode_id, p, r.role).changes;
    return n;
  } catch (err) { console.warn('[people-link] relink', err instanceof Error ? err.message : err); return 0; }
}

// ---------- items: the person an item is with ----------

const MASS_MAIL = /no-?reply|notifications?@|alerts?@|billing@|receipts?@|orders?@|info@|support@|news@|updates?@|service@|mailer|marketing|hello@/i;
const PLURAL: Record<string, string> = { task: 'tasks', job: 'jobs', action: 'actions', errand: 'errands' };
const pluralRef = (ref: string) => { const [pre, ...rest] = ref.split(':'); return PLURAL[pre] ? `${PLURAL[pre]}:${rest.join(':')}` : ref; };
/** People on a set of entries: not the owner, a person (not a business or org), canonical. */
function realPeople(rows: Array<{ person_id: number }>): Set<number> {
  const me = ownerPeople().ids;
  const out = new Set<number>();
  for (const r of rows) {
    const p = canonicalPerson(r.person_id);
    if (me.has(p) || notAPerson(p) || isBusinessPerson(p)) continue;
    out.add(p);
  }
  return out;
}
export type Who = { person: number; via: string } | { ambiguous: number[]; via: string } | null;
/**
 * The person an item is with, from its origin: (a) the people on its source entry, else (b) the people on the other
 * entries in its thread (a task's text loop or sender, a job's journal, an errand's calls). Exactly one real person,
 * or nothing. The owner's own chat with the assistant (main:*) is never a person's thread.
 */
export function originPerson(refs: string[]): Who {
  ensureLinks();
  if (!hasTable('episodes')) return null;
  const epPeople = db.prepare('SELECT p.person_id FROM episodes e JOIN episode_people p ON p.episode_id = e.id WHERE e.source_ref = ? AND e.deleted_at IS NULL');
  const epThread = db.prepare('SELECT thread_ref FROM episodes WHERE source_ref = ? AND deleted_at IS NULL LIMIT 1');
  const a = new Set<number>();
  const threads = new Set<string>();
  for (const ref of refs) {
    for (const r of new Set([ref, pluralRef(ref)])) {
      for (const p of realPeople(epPeople.all(r) as Array<{ person_id: number }>)) a.add(p);
      const e = epThread.get(r) as { thread_ref: string | null } | undefined;
      if (e?.thread_ref) threads.add(e.thread_ref);
    }
  }
  if (a.size === 1) return { person: [...a][0], via: 'source episode' };
  if (a.size > 1) return { ambiguous: [...a], via: 'source episode' };
  const b = new Set<number>();
  const add = (ps: Iterable<number>) => { for (const p of ps) b.add(p); };
  const byHandle = (type: 'phone' | 'email', raw: string) => { const n = normHandle({ type, raw }); const p = n ? personForHandle(n) : null; if (p != null && !isBusinessPerson(p)) b.add(p); };
  for (const ref of refs) {
    const [pre, n] = ref.split(':');
    if (!/^\d+$/.test(n ?? '')) continue;
    if (pre === 'task' && hasTable('tasks')) {
      const t = db.prepare('SELECT source, source_ref FROM tasks WHERE id = ?').get(Number(n)) as { source: string | null; source_ref: string | null } | undefined;
      if (t && t.source !== 'omi') {
        for (const h of textPhone(t.source_ref, '')) byHandle('phone', h.raw);
        const mail = /[\w.+-]+@[\w-]+\.[\w.]+/.exec(t.source_ref ?? '')?.[0];
        if (mail && !MASS_MAIL.test(mail)) byHandle('email', mail);
        const j = /^job:(\d+)$/.exec(t.source_ref ?? '');
        if (j) threads.add(`jobs:${j[1]}`);
      }
    }
    if (pre === 'job') threads.add(`jobs:${n}`);
    if (pre === 'errand') {
      if (hasTable('call_log')) for (const c of db.prepare('SELECT id FROM call_log WHERE errand_id = ?').all(Number(n)) as Array<{ id: number }>) add(realPeople(epPeople.all(`call_log:${c.id}`) as Array<{ person_id: number }>));
      const act = hasTable('errands') ? (db.prepare('SELECT action_id FROM errands WHERE id = ?').get(Number(n)) as { action_id: number | null } | undefined)?.action_id : null;
      if (act) threads.add(`actions:${act}`);
    }
  }
  const inThread = db.prepare('SELECT DISTINCT p.person_id FROM episodes e JOIN episode_people p ON p.episode_id = e.id WHERE e.thread_ref = ? AND e.deleted_at IS NULL LIMIT 50');
  for (const th of threads) if (!th.startsWith('main:')) add(realPeople(inThread.all(th) as Array<{ person_id: number }>));
  if (b.size === 1) return { person: [...b][0], via: 'thread' };
  if (b.size > 1) return { ambiguous: [...b], via: 'thread' };
  return null;
}
/** The at-create hook (src/items/apply.ts setOriginCounterparty): 'people:<id>' when the origin names exactly one real person. Never throws. */
export function originCounterparty(origin: string): { entity: string; via: string } | null {
  try {
    const w = originPerson([origin]);
    return w && 'person' in w ? { entity: `people:${w.person}`, via: w.via } : null;
  } catch (err) { console.warn('[people-link] origin', origin, err instanceof Error ? err.message : err); return null; }
}
