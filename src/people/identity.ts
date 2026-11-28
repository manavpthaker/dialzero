// People and relationships: one identity per person. New tables only; the contact tables (people, person_phones,
// person_emails) and the things index (entities, entity_aliases, entity_links) are read, never changed. No model calls.
//   person_identifiers  phone (E.164), email (lowercase), handle, bank payer name, Zelle payee, mail domain: each one
//                       points at exactly one person (or one company)
//   person_aliases      names and nicknames a person goes by (lookups, never proof on their own)
//   person_edges        relationships: "to_person is from_person's <rel>" (owner -mother-> their mom)
//   person_nodes        people and companies this file adds (ids from 1,000,000 so they never collide with people.id)
//   person_attributes   small facts the rules or the owner set on a person (a business mark, "not at that company")
//   person_status       contact rows that are not people (the assistant itself, a newsletter, "Sam's parents")
//   merge_events        every merge, with a snapshot so undo puts identifiers, aliases and edges back
//   identity_asks       one plain question per thing the assistant is not sure about; nothing merges until answered
// A merge never deletes a contact row: it is a logged event, and canonicalPerson() follows it. undoMerge() reverses it.
// A phone or email that only the contact tables know (added after the last seed) still resolves: lookups fall back to
// person_phones / person_emails.
import { randomUUID } from 'node:crypto';
import db, { findPersonByEmail, findPersonByPhone } from '../db.js';
import { getBotName, getOwner, getProfileConfig } from '../config.js';
import { relinkValue } from './link.js';

/** 'domain': a company's mail domain (example.com), on its org node (src/companies.ts). */
export type IdType = 'phone' | 'email' | 'handle' | 'bank_payer_name' | 'zelle_payee' | 'domain';
export type SetBy = 'owner' | 'rule' | 'seed';
export const NODE_BASE = 1_000_000;

let ready = false;
export function ensureIdentity(): void {
  if (ready) return;
  db.exec(`
  CREATE TABLE IF NOT EXISTS person_identifiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL, type TEXT NOT NULL, value_norm TEXT NOT NULL,
    raw TEXT NOT NULL, source TEXT NOT NULL, confidence TEXT NOT NULL DEFAULT 'high', preferred INTEGER NOT NULL DEFAULT 0,
    flag TEXT, created_at TEXT NOT NULL, UNIQUE (type, value_norm)
  );
  CREATE INDEX IF NOT EXISTS person_identifiers_person ON person_identifiers (person_id);
  CREATE TABLE IF NOT EXISTS person_aliases (
    person_id INTEGER NOT NULL, alias_norm TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (alias_norm, person_id)
  );
  CREATE INDEX IF NOT EXISTS person_aliases_person ON person_aliases (person_id);
  CREATE TABLE IF NOT EXISTS person_edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_person INTEGER NOT NULL, rel TEXT NOT NULL, to_person INTEGER NOT NULL,
    source TEXT NOT NULL, set_by TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (from_person, rel, to_person)
  );
  CREATE INDEX IF NOT EXISTS person_edges_to ON person_edges (to_person);
  CREATE TABLE IF NOT EXISTS person_nodes (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, note TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (kind, name)
  );
  CREATE TABLE IF NOT EXISTS person_attributes (
    person_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL, set_by TEXT NOT NULL, set_at TEXT NOT NULL,
    PRIMARY KEY (person_id, key)
  );
  CREATE TABLE IF NOT EXISTS person_status (
    person_id INTEGER PRIMARY KEY, status TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, set_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS merge_events (
    id TEXT PRIMARY KEY, kept INTEGER NOT NULL, merged INTEGER NOT NULL, snapshot_json TEXT NOT NULL, by TEXT NOT NULL,
    reason TEXT NOT NULL, at TEXT NOT NULL, undone_at TEXT
  );
  CREATE INDEX IF NOT EXISTS merge_events_merged ON merge_events (merged, undone_at);
  CREATE TABLE IF NOT EXISTS identity_asks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, question TEXT NOT NULL,
    proposal_json TEXT, refs TEXT, created_at TEXT NOT NULL, answered_at TEXT, answer TEXT
  );`);
  ready = true;
}
export const isoNow = (): string => new Date().toISOString();

// ---------- normalising ----------

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '');
/** Names: accents off, lowercase, punctuation to spaces, one space between words. */
export function normalizeName(raw: string): string {
  return fold(raw).toLowerCase().replace(/[’']s\b/g, 's').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
/** Bank payer names: lowercase with whitespace collapsed (' Alex  Rivera ' -> 'alex rivera'). */
export const normalizePayer = (raw: string) => raw.toLowerCase().replace(/\s+/g, ' ').trim();
/** Zelle payees: lowercase, '&' and dots to spaces ('A&B PAINTING L.L.C.' and 'A B PAINTING LLC' meet in orgKey). */
export const normalizePayee = (raw: string) => raw.toLowerCase().replace(/[&.,']/g, ' ').replace(/\s+/g, ' ').replace(/\s+\?$/, '').trim();
const orgKey = (raw: string) => normalizePayee(raw).replace(/\bl l c\b|\bllc\b|\binc\b|\bcorp\b|\bco\b/g, '').replace(/[^a-z0-9]+/g, '');

/** E.164. Ten digits are North American (+1); a number written with + keeps its own country code. */
export function normalizePhone(raw: string): string | null {
  const s = (raw || '').trim();
  if (!s || s.includes('@')) return null;
  const digits = s.replace(/[^0-9]/g, '');
  if (s.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 12 && digits.length <= 15) return `+${digits}`;
  return null; // short codes (12345) and fragments are not phones
}
export function normalizeEmail(raw: string): string | null {
  const s = (raw || '').trim().replace(/^mailto:/i, '').toLowerCase();
  return /^[^@\s<>]+@[^@\s<>]+\.[a-z]{2,}$/.test(s) ? s : null;
}
function normFor(type: IdType, raw: string): string | null {
  switch (type) {
    case 'phone': return normalizePhone(raw);
    case 'email': return normalizeEmail(raw);
    case 'handle': return normalizeEmail(raw) ?? normalizePhone(raw) ?? (raw.trim().toLowerCase() || null);
    case 'bank_payer_name': return normalizePayer(raw) || null;
    case 'zelle_payee': return normalizePayee(raw) || null;
    case 'domain': { const d = raw.trim().toLowerCase().replace(/^.*@/, '').replace(/^www\./, '').replace(/\.$/, ''); return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null; }
  }
}

// ---------- who is who ----------

/** Follow merges to the person a row now lives in. */
export function canonicalPerson(id: number): number {
  ensureIdentity();
  let cur = id;
  for (let i = 0; i < 10; i++) {
    const m = db.prepare('SELECT kept FROM merge_events WHERE merged = ? AND undone_at IS NULL ORDER BY at DESC LIMIT 1').get(cur) as { kept: number } | undefined;
    if (!m) return cur;
    cur = m.kept;
  }
  return cur;
}
export function notAPerson(id: number): string | null {
  ensureIdentity();
  const s = db.prepare('SELECT kind FROM person_status WHERE person_id = ?').get(id) as { kind: string } | undefined;
  return s?.kind ?? null;
}
export function personName(id: number): string {
  if (id >= NODE_BASE) return (db.prepare('SELECT name FROM person_nodes WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  return (db.prepare('SELECT name FROM people WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? `#${id}`;
}
export function nodeKind(id: number): 'person' | 'org' | 'project' {
  if (id < NODE_BASE) return 'person';
  return ((db.prepare('SELECT kind FROM person_nodes WHERE id = ?').get(id) as { kind: string } | undefined)?.kind ?? 'person') as 'person' | 'org' | 'project';
}
/** The owner's phone and email, from the env the rest of the assistant reads (the profile names the keys). */
export function ownerEnvHandles(env: NodeJS.ProcessEnv = process.env): { phone: string | null; email: string | null } {
  let o: { id?: string; phoneEnv?: string; emailEnv?: string } = {};
  try { o = getOwner(); } catch { /* no profile */ }
  const id = String(o.id ?? 'owner').toUpperCase();
  return {
    phone: normalizePhone(env[o.phoneEnv || `USER_${id}`] ?? env.USER_OWNER ?? ''),
    email: normalizeEmail(env[o.emailEnv || `USER_${id}_EMAIL`] ?? env.USER_OWNER_EMAIL ?? ''),
  };
}
/**
 * The owner's own contact row. First by their own phone or email, then by their name in either order ("Alex Rivera" or
 * "Rivera, Alex", as contact books write it). Null when there is no such row.
 */
export function ownerId(): number | null {
  ensureIdentity();
  const h = ownerEnvHandles();
  for (const [type, v] of [['phone', h.phone], ['email', h.email]] as const) {
    if (!v) continue;
    const r = db.prepare('SELECT person_id FROM person_identifiers WHERE type = ? AND value_norm = ? LIMIT 1').get(type, v) as { person_id: number } | undefined;
    if (r) return canonicalPerson(r.person_id);
    try { const legacy = type === 'phone' ? findPersonByPhone(v) : findPersonByEmail(v); if (legacy) return canonicalPerson(legacy.id); } catch { /* no contacts */ }
  }
  let full = '';
  try { const o = getOwner(); full = (o.fullName || o.name || '').trim().toLowerCase().replace(/\s+/g, ' '); } catch { /* no profile */ }
  if (!full) return null;
  const parts = full.split(' ');
  const first = parts[0], last = parts[parts.length - 1];
  const forms = [...new Set([full, `${first} ${last}`, `${last}, ${first}`, `${last} ${first}`])];
  if (parts.length < 2) forms.splice(1);
  const r = db.prepare(`SELECT p.id FROM people p WHERE lower(trim(replace(p.name, '  ', ' '))) IN (${forms.map(() => '?').join(',')})
    ORDER BY (SELECT COUNT(*) FROM person_phones x WHERE x.person_id = p.id) DESC, p.id LIMIT 1`).get(...forms) as { id: number } | undefined;
  return r ? canonicalPerson(r.id) : null;
}
const idsOf = (pid: number) => (db.prepare('SELECT COUNT(*) AS n FROM person_identifiers WHERE person_id = ?').get(pid) as { n: number }).n;
const phonesOf = (pid: number) => (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'phone'").all(pid) as Array<{ value_norm: string }>).map((r) => r.value_norm);

// ---------- writing ----------

export function createNode(name: string, kind: 'person' | 'org' | 'project', source: string, note?: string): number {
  ensureIdentity();
  const had = db.prepare('SELECT id FROM person_nodes WHERE kind = ? AND name = ?').get(kind, name) as { id: number } | undefined;
  if (had) return had.id;
  const next = Math.max(NODE_BASE, ((db.prepare('SELECT MAX(id) AS m FROM person_nodes').get() as { m: number | null }).m ?? NODE_BASE - 1) + 1);
  db.prepare('INSERT INTO person_nodes (id, name, kind, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(next, name, kind, note ?? null, source, isoNow());
  addAlias(next, name, source);
  return next;
}
export function addAlias(personId: number, alias: string, source: string): boolean {
  ensureIdentity();
  const a = normalizeName(alias);
  if (!a) return false;
  return db.prepare('INSERT OR IGNORE INTO person_aliases (person_id, alias_norm, source) VALUES (?, ?, ?)').run(canonicalPerson(personId), a, source).changes > 0;
}
/** Attach an identifier. Never moves one that already belongs to someone else: that is logged as a question instead. */
export function addIdentifier(personId: number, type: IdType, raw: string, source: string, o: { confidence?: 'high' | 'guess'; flag?: string; norm?: string } = {}): 'added' | 'same' | 'conflict' | 'invalid' {
  ensureIdentity();
  personId = canonicalPerson(personId);
  const v = o.norm ?? normFor(type, raw);
  if (!v) return 'invalid';
  const had = db.prepare('SELECT person_id FROM person_identifiers WHERE type = ? AND value_norm = ?').get(type, v) as { person_id: number } | undefined;
  if (had) {
    if (canonicalPerson(had.person_id) === canonicalPerson(personId)) return 'same';
    ask('identifier_conflict', `conflict:${type}:${v}:${personId}`, `${raw} is ${personName(had.person_id)}'s ${type.replace(/_/g, ' ')}; something also tied it to ${personName(personId)}. I kept it on ${personName(had.person_id)}.`, { type, value: v, owner: had.person_id, claimed_by: personId }, source);
    return 'conflict';
  }
  db.prepare('INSERT INTO person_identifiers (person_id, type, value_norm, raw, source, confidence, flag, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(personId, type, v, raw, source, o.confidence ?? 'high', o.flag ?? null, isoNow());
  // People linking: past record entries that carried this phone or email now have this person. Never throws.
  if (type === 'phone' || type === 'email' || type === 'handle') relinkValue(v, personId);
  return 'added';
}
const SYMMETRIC = new Set(['spouse', 'sibling', 'neighbor', 'friend', 'colleague', 'partner']);
const INVERSE: Record<string, string> = { mother: 'child', father: 'child', parent: 'child', child: 'parent', works_at: 'employs', pediatrician: 'patient' };
export function addEdge(from: number, rel: string, to: number, source: string, setBy: SetBy): number {
  ensureIdentity();
  from = canonicalPerson(from); to = canonicalPerson(to);
  if (from === to) return 0;
  const ins = db.prepare('INSERT OR IGNORE INTO person_edges (from_person, rel, to_person, source, set_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  let n = ins.run(from, rel, to, source, setBy, isoNow()).changes;
  const back = SYMMETRIC.has(rel) ? rel : INVERSE[rel];
  if (back) n += ins.run(to, back, from, source, setBy, isoNow()).changes;
  return n;
}
export function setNotAPerson(personId: number, kind: string, reason: string): void {
  ensureIdentity();
  db.prepare('INSERT OR IGNORE INTO person_status (person_id, status, kind, reason, set_at) VALUES (?, ?, ?, ?, ?)').run(personId, 'not_person', kind, reason, isoNow());
}
export function ask(kind: string, key: string, question: string, proposal: unknown, refs?: string): boolean {
  ensureIdentity();
  // The same question already waiting: this proposal rides on it, so the owner is asked once.
  const same = db.prepare('SELECT id, proposal_json, refs FROM identity_asks WHERE question = ? AND answered_at IS NULL AND key != ?').get(question, key) as { id: number; proposal_json: string | null; refs: string | null } | undefined;
  if (same) {
    let ps: unknown[] = [];
    try { const v = JSON.parse(same.proposal_json ?? 'null'); ps = Array.isArray(v) ? v : v == null ? [] : [v]; } catch { ps = []; }
    if (!ps.some((x) => JSON.stringify(x) === JSON.stringify(proposal))) ps.push(proposal);
    db.prepare('UPDATE identity_asks SET proposal_json = ?, refs = ? WHERE id = ?').run(JSON.stringify(ps), [same.refs, refs].filter(Boolean).join(',') || null, same.id);
    return false;
  }
  return db.prepare('INSERT OR IGNORE INTO identity_asks (kind, key, question, proposal_json, refs, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(kind, key, question, JSON.stringify(proposal ?? null), refs ?? null, isoNow()).changes > 0;
}

// ---------- resolving (no model) ----------

/** A phone or email only the contact tables know yet (added after the last seed). */
function legacyLookup(type: 'phone' | 'email', v: string): number | null {
  try { const p = type === 'phone' ? findPersonByPhone(v) : findPersonByEmail(v); return p ? canonicalPerson(p.id) : null; } catch { return null; }
}
/** One identifier to one person, exact match after normalising. Rows that are not people (the assistant, newsletters) never come back. */
export function resolveIdentifier(type: IdType, raw: string): { personId: number; via: string } | null {
  ensureIdentity();
  const tries: Array<[IdType, string | null]> = type === 'handle'
    ? [['phone', normalizePhone(raw)], ['email', normalizeEmail(raw)], ['handle', normFor('handle', raw)]]
    : [[type, normFor(type, raw)]];
  for (const [t, v] of tries) {
    if (!v) continue;
    const r = db.prepare('SELECT person_id FROM person_identifiers WHERE type = ? AND value_norm = ?').get(t, v) as { person_id: number } | undefined;
    if (r) {
      const p = canonicalPerson(r.person_id);
      // A mail domain names a company, never a person.
      if (t === 'domain' && nodeKind(p) !== 'org') return null;
      return notAPerson(p) ? null : { personId: p, via: 'identifier_exact' };
    }
  }
  for (const [t, v] of tries) {
    if (!v || (t !== 'phone' && t !== 'email')) continue;
    const p = legacyLookup(t, v);
    if (p != null) return notAPerson(p) ? null : { personId: p, via: 'contact_exact' };
  }
  if (type === 'zelle_payee') {
    const k = orgKey(raw);
    for (const o of db.prepare("SELECT id, name FROM person_nodes WHERE kind = 'org'").all() as Array<{ id: number; name: string }>) if (k && orgKey(o.name) === k) return { personId: o.id, via: 'org_name' };
  }
  return null;
}

const KIN: Record<string, string> = {
  mom: 'mother', mommy: 'mother', mum: 'mother', mother: 'mother', ma: 'mother', mama: 'mother', mummy: 'mother', moms: 'mother',
  dad: 'father', daddy: 'father', father: 'father', papa: 'father', pops: 'father', dads: 'father',
  wife: 'spouse', husband: 'spouse', hubby: 'spouse', spouse: 'spouse', partner: 'spouse',
  son: 'child', daughter: 'child', kid: 'child', brother: 'sibling', sister: 'sibling', bro: 'sibling',
};
const KIN_WORD: Record<string, string> = { mother: 'mom', father: 'dad', spouse: 'spouse', child: 'kid', sibling: 'sibling' };
const edgeTargets = (from: number, rel: string) => [...new Set((db.prepare('SELECT to_person FROM person_edges WHERE from_person = ? AND rel = ?').all(from, rel) as Array<{ to_person: number }>).map((r) => canonicalPerson(r.to_person)))];
function possessive(id: number, owner: number | null) { return id === owner ? 'your' : `${personName(id).split(' ')[0]}'s`; }

function kinOf(speaker: number, rel: string, word: string): { personId: number | null; via: string; ask?: string } {
  const owner = ownerId();
  const direct = edgeTargets(speaker, rel);
  if (direct.length === 1) return { personId: direct[0], via: `edge ${rel}` };
  if (direct.length > 1) return { personId: null, via: 'edge_ambiguous', ask: `Which of ${possessive(speaker, owner)} ${word}s: ${direct.map(personName).join(' or ')}?` };
  if (rel === 'mother' || rel === 'father') {
    // A sibling's mom is the same mom: a brother's "Mom" goes through brother -sibling-> owner -mother-> their mom.
    const via = new Set<number>();
    for (const sib of edgeTargets(speaker, 'sibling')) for (const t of edgeTargets(sib, rel)) via.add(t);
    if (via.size === 1) return { personId: [...via][0], via: `edge sibling+${rel}` };
  }
  return { personId: null, via: 'no_edge', ask: `Who is ${possessive(speaker, owner)} ${word}?` };
}

/** Live people a name points to (aliases and full names), after merges, without rows that are not people. */
export function candidatesForName(name: string): number[] {
  ensureIdentity();
  const a = normalizeName(name);
  if (!a) return [];
  const ids = (db.prepare('SELECT person_id FROM person_aliases WHERE alias_norm = ?').all(a) as Array<{ person_id: number }>).map((r) => canonicalPerson(r.person_id));
  return [...new Set(ids)].filter((id) => !notAPerson(id));
}

/** "my mom", "Mom", "Sam's mom", "Alex Rivera" said by a speaker. Relationship words go through that speaker's edges only. */
export function resolveMention(mention: string, speakerPersonId: number): { personId: number | null; via: string; ask?: string } {
  ensureIdentity();
  const speaker = canonicalPerson(speakerPersonId);
  const m = normalizeName(mention).replace(/^(my|our)\s+/, '');
  if (!m) return { personId: null, via: 'empty' };
  if (KIN[m]) return kinOf(speaker, KIN[m], KIN_WORD[KIN[m]]);
  const pos = m.match(/^(.+) (mom|mother|dad|father|wife|husband|son|daughter|brother|sister)$/);
  if (pos) {
    const who = pos[1].endsWith('s') && !candidatesForName(pos[1]).length ? pos[1].slice(0, -1) : pos[1];
    const base = resolveMention(who, speaker);
    if (base.personId == null) return { personId: null, via: base.via, ask: base.ask ?? `Who is ${mention}?` };
    return kinOf(base.personId, KIN[pos[2]], KIN_WORD[KIN[pos[2]]]);
  }
  if (m === 'me' || m === 'i') return { personId: speaker, via: 'speaker' };
  const c = candidatesForName(mention);
  if (c.length === 1) return { personId: c[0], via: 'name_exact' };
  // A first name alone: the one person by that name in the speaker's own circle, if there is exactly one.
  const circle = [...new Set((db.prepare('SELECT to_person FROM person_edges WHERE from_person = ?').all(speaker) as Array<{ to_person: number }>).map((r) => canonicalPerson(r.to_person)))];
  const near = (c.length ? c.filter((id) => circle.includes(id)) : !m.includes(' ') ? circle.filter((id) => normalizeName(personName(id)).split(' ')[0] === m) : []);
  if (near.length === 1) return { personId: near[0], via: 'name_in_circle' };
  if (c.length > 1) return { personId: null, via: 'name_ambiguous', ask: `Which ${mention.trim()}: ${c.slice(0, 4).map(personName).join(', ')}${c.length > 4 ? ', or someone else' : ''}?` };
  return { personId: null, via: 'unknown', ask: `Who is ${mention.trim()}?` };
}

/**
 * Who wrote an iMessage row. 'me' is the owner when Messages on this Mac is the owner's own Apple ID (sentAreOwners),
 * except in the owner's own number's chat, where the assistant is the one writing; otherwise 'me' is the assistant.
 */
export function whoSent(chatId: string, sender: string, o: { sentAreOwners?: boolean } = {}): { personId: number | null; role: 'owner' | 'assistant' | 'person' | 'unknown' } {
  const owner = ownerId();
  if (sender === 'me') {
    const ownerPhones = new Set([...(owner ? phonesOf(owner) : []), ownerEnvHandles().phone].filter((p): p is string => !!p));
    if (!o.sentAreOwners || ownerPhones.has(normalizePhone(chatId) ?? '')) return { personId: null, role: 'assistant' };
    return { personId: owner, role: 'owner' };
  }
  const r = resolveIdentifier('handle', sender);
  if (!r) return { personId: null, role: 'unknown' };
  return { personId: r.personId, role: r.personId === owner ? 'owner' : 'person' };
}
/** Everyone in a chat, by sender handle (never by the chat's name). The owner is left out. */
export function chatMembers(chatId: string): { members: number[]; unknown: string[] } {
  const owner = ownerId();
  const members = new Set<number>(); const unknown: string[] = [];
  for (const { sender } of db.prepare("SELECT DISTINCT sender FROM imessage_log WHERE chat_id = ? AND sender != 'me'").all(chatId) as Array<{ sender: string }>) {
    const r = resolveIdentifier('handle', sender);
    if (r && r.personId !== owner) members.add(r.personId); else if (!r) unknown.push(sender);
  }
  return { members: [...members].sort((a, b) => a - b), unknown };
}
/** The other person in a one-to-one thread: the phone's owner, whatever a label says. */
export function chatCounterpart(chatId: string): number | null {
  const r = resolveIdentifier('handle', chatId);
  return r && r.personId !== ownerId() ? r.personId : null;
}
export function preferredPhone(personId: number): string | null {
  const p = canonicalPerson(personId);
  const r = db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'phone' ORDER BY preferred DESC, id LIMIT 1").get(p) as { value_norm: string } | undefined;
  return r?.value_norm ?? null;
}

/** A bank's Zelle text: who, how much, which way. */
export function payerFromAlert(text: string): { bank: string; name: string; amount: number; direction: 'in' | 'out' } | null {
  const amt = (s: string) => Number(s.replace(/,/g, ''));
  const inn = text.match(/Zelle message from ([A-Z][\w&]*(?: [A-Z][\w&]*)*?) Bank\b.*?\.\s+(.+?)\s+sent you \$([\d,]+(?:\.\d{2})?)/s);
  if (inn) return { bank: inn[1], name: inn[2].replace(/\s+/g, ' ').trim(), amount: amt(inn[3]), direction: 'in' };
  const out = text.match(/Send \$([\d,]+(?:\.\d{2})?) Zelle pmt to (.+?)\s*\.?\?/s);
  if (out) return { bank: text.match(/\b([A-Z][a-z]+) Bank\b/)?.[1] ?? 'unknown', name: out[2].replace(/\s+/g, ' ').trim(), amount: amt(out[1]), direction: 'out' };
  return null;
}

// ---------- merging ----------

interface Snapshot { identifiers: Array<Record<string, unknown>>; aliases: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; added_aliases: string[]; }
/** Merge rows into one person. A logged event; the contact rows stay as they are. Returns the merge id (one per merged row, joined by ','). */
export function mergePeople(keep: number, from: number[], o: { by: 'owner' | 'rule'; reason: string }): string {
  ensureIdentity();
  const k = canonicalPerson(keep);
  const ids: string[] = [];
  db.transaction(() => {
    for (const raw of from) {
      const f = canonicalPerson(raw);
      if (f === k) continue;
      if (o.by === 'rule') {
        const a = phonesOf(k), b = phonesOf(f);
        if (a.length && b.length && !a.some((x) => b.includes(x))) throw new Error(`not merged: ${personName(f)} and ${personName(k)} have different phones`);
      }
      const snap: Snapshot = {
        identifiers: db.prepare('SELECT * FROM person_identifiers WHERE person_id = ?').all(f) as Array<Record<string, unknown>>,
        aliases: db.prepare('SELECT * FROM person_aliases WHERE person_id = ?').all(f) as Array<Record<string, unknown>>,
        edges: db.prepare('SELECT * FROM person_edges WHERE from_person = ? OR to_person = ?').all(f, f) as Array<Record<string, unknown>>,
        added_aliases: [],
      };
      db.prepare('UPDATE person_identifiers SET person_id = ? WHERE person_id = ?').run(k, f);
      for (const a of snap.aliases) if (db.prepare('INSERT OR IGNORE INTO person_aliases (person_id, alias_norm, source) VALUES (?, ?, ?)').run(k, a.alias_norm, `merge:${f}`).changes) snap.added_aliases.push(String(a.alias_norm));
      db.prepare('DELETE FROM person_aliases WHERE person_id = ?').run(f);
      for (const e of snap.edges) {
        db.prepare('DELETE FROM person_edges WHERE id = ?').run(e.id);
        const fp = e.from_person === f ? k : Number(e.from_person), tp = e.to_person === f ? k : Number(e.to_person);
        if (fp !== tp) db.prepare('INSERT OR IGNORE INTO person_edges (from_person, rel, to_person, source, set_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(fp, e.rel, tp, e.source, e.set_by, e.created_at);
      }
      const id = randomUUID();
      db.prepare('INSERT INTO merge_events (id, kept, merged, snapshot_json, by, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, k, f, JSON.stringify(snap), o.by, o.reason, isoNow());
      ids.push(id);
    }
  })();
  return ids.join(',');
}
/** Undo a merge: the merged row gets its identifiers, aliases and edges back. */
export function undoMerge(id: string): void {
  ensureIdentity();
  for (const one of id.split(',').filter(Boolean)) {
    const ev = db.prepare('SELECT * FROM merge_events WHERE id = ?').get(one) as { kept: number; merged: number; snapshot_json: string; undone_at: string | null } | undefined;
    if (!ev) throw new Error(`no merge ${one}`);
    if (ev.undone_at) continue;
    const s = JSON.parse(ev.snapshot_json) as Snapshot;
    db.transaction(() => {
      for (const i of s.identifiers) db.prepare('UPDATE person_identifiers SET person_id = ? WHERE id = ?').run(ev.merged, i.id);
      for (const a of s.added_aliases) db.prepare('DELETE FROM person_aliases WHERE person_id = ? AND alias_norm = ?').run(ev.kept, a);
      for (const a of s.aliases) db.prepare('INSERT OR IGNORE INTO person_aliases (person_id, alias_norm, source) VALUES (?, ?, ?)').run(ev.merged, a.alias_norm, a.source);
      for (const e of s.edges) {
        const fp = e.from_person === ev.merged ? ev.kept : Number(e.from_person), tp = e.to_person === ev.merged ? ev.kept : Number(e.to_person);
        db.prepare('DELETE FROM person_edges WHERE from_person = ? AND rel = ? AND to_person = ? AND created_at = ?').run(fp, e.rel, tp, e.created_at);
        db.prepare('INSERT OR IGNORE INTO person_edges (id, from_person, rel, to_person, source, set_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(e.id, e.from_person, e.rel, e.to_person, e.source, e.set_by, e.created_at);
      }
      db.prepare('UPDATE merge_events SET undone_at = ? WHERE id = ?').run(isoNow(), one);
    })();
  }
}
/** Merges still in force, newest first (for the owner's "what did you merge?"). */
export function listMerges(limit = 20): Array<{ id: string; kept: string; merged: string; by: string; reason: string; at: string }> {
  ensureIdentity();
  return (db.prepare('SELECT id, kept, merged, by, reason, at FROM merge_events WHERE undone_at IS NULL ORDER BY at DESC LIMIT ?').all(limit) as Array<{ id: string; kept: number; merged: number; by: string; reason: string; at: string }>)
    .map((m) => ({ ...m, kept: personName(m.kept), merged: personName(m.merged) }));
}

// ---------- seeding ----------

const NEWSLETTER = /(beehiiv\.com|substack\.com|mailchimp|list-manage|convertkit|ghost\.io|^news(letter)?@|^newsletter|@news\.|@email\.|@mail\.)/i;
const BUSINESS = /^(the|n)\b|\b(store|palace|cafe|hotel|restaurant|construction|roof\w*|center|centre|apartments?|systems|line|division|works|realtors|nurser\w*|listing|rental|services?|llc|inc)\b/i;
const CATEGORY = /^(home cleaners|cleaners|barber|contractor|plumber|electrician|landscaper|babysitter|nanny|tutor)$/i;
const GREET_STOP = new Set(['for', 'you', 'man', 'guys', 'all', 'again', 'much', 'bro', 'dude', 'there', 'buddy', 'everyone', 'both', 'team', 'sir', 'the', 'and', 'love', 'babe', 'dear', 'brother', 'boss', 'mate', 'folks', 'friend', 'girl', 'girls', 'boys', 'everybody', 'yall', 'that', 'this', 'very', 'sooo', 'mom', 'dad', 'mama', 'papa']);
/** Family nicknames ("Nana"): a bare row by one of these is never proposed as a same-name merge. */
const KIN_NICK = new Set(['nana', 'nani', 'nonna', 'nonno', 'abuela', 'abuelo', 'abuelita', 'abuelito', 'grandma', 'grandpa', 'granny', 'gramps', 'auntie', 'uncle']);
const REL_PHRASE = /^\p{L}+['’]s (parents|mom|dad|mother|father|wife|husband|kids|family|sister|brother|in-laws)$/iu;
/** A profile person's relationship to the owner, as an edge from the owner ("mother" = this person is the owner's mother). */
const PROFILE_REL: Array<[RegExp, string]> = [
  [/\b(mother|mom|mum)\b/i, 'mother'], [/\b(father|dad)\b/i, 'father'], [/\b(wife|husband|spouse|partner)\b/i, 'spouse'],
  [/\b(son|daughter|child|kid)\b/i, 'child'], [/\b(brother|sister|sibling)\b/i, 'sibling'], [/\bfriend\b/i, 'friend'],
  [/\bneighbou?r\b/i, 'neighbor'], [/\b(colleague|coworker|co-worker)\b/i, 'colleague'],
];

function legacyPeople(): Array<{ id: number; name: string; company: string | null; notes: string | null; created_at: string | null }> {
  return db.prepare('SELECT id, name, company, notes, created_at FROM people').all() as Array<{ id: number; name: string; company: string | null; notes: string | null; created_at: string | null }>;
}
const byPhone = (p: string) => resolveIdentifier('phone', p)?.personId ?? null;
const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
const forgotten = (...names: Array<string | null | undefined>): boolean => {
  if (!hasTable('forgotten')) return false;
  const q = db.prepare('SELECT 1 FROM forgotten WHERE name = ?');
  return names.some((n) => !!n && !!q.get(n.trim().toLowerCase()));
};

/**
 * Fill the identity tables from what is stored: contacts first, then names and aliases (the profile's too), bank payer
 * names from Zelle texts, and edges (the profile's people, the things index). Never changes a contact row. Safe to
 * rerun: a second run adds nothing.
 */
export function seedIdentity(): { identifiers: number; edges: number } {
  ensureIdentity();
  const before = { i: count('person_identifiers'), e: count('person_edges') };
  db.transaction(() => {
    const people = legacyPeople();
    const ents = hasTable('entities');
    const businesses = new Set(!ents ? [] : (db.prepare("SELECT name FROM entities WHERE kind IN ('business', 'project')").all() as Array<{ name: string }>).map((r) => normalizeName(r.name).replace(/ /g, '')));
    let bot = '';
    try { bot = normalizeName(getBotName()); } catch { /* no profile */ }
    // Rows that are not people.
    for (const p of people) {
      const n = normalizeName(p.name);
      const emails = (db.prepare('SELECT email FROM person_emails WHERE person_id = ?').all(p.id) as Array<{ email: string }>).map((r) => r.email);
      const phones = (db.prepare('SELECT COUNT(*) AS n FROM person_phones WHERE person_id = ?').get(p.id) as { n: number }).n;
      if (bot && n === bot) setNotAPerson(p.id, 'assistant', 'the assistant itself, not a person');
      else if (emails.length && !phones && emails.every((e) => NEWSLETTER.test(e))) setNotAPerson(p.id, 'newsletter', `newsletter sender (${emails[0]})`);
      else if (REL_PHRASE.test(p.name.trim())) {
        setNotAPerson(p.id, 'relationship_phrase', 'a relationship phrase, not one person');
        ask('split', `split:${p.id}`, `"${p.name}" is more than one person. Who are they, by name?`, { person: p.id }, `people:${p.id}`);
      } else if (!n.includes(' ') && businesses.has(n.replace(/ /g, ''))) setNotAPerson(p.id, 'brand', 'one of the owner\'s own businesses or projects, not a person');
    }
    // Contacts: phones and emails.
    for (const p of people) {
      for (const { phone } of db.prepare('SELECT phone FROM person_phones WHERE person_id = ?').all(p.id) as Array<{ phone: string }>) addIdentifier(p.id, 'phone', phone, 'person_phones');
      for (const { email } of db.prepare('SELECT email FROM person_emails WHERE person_id = ?').all(p.id) as Array<{ email: string }>) addIdentifier(p.id, 'email', email, 'person_emails');
    }
    // Phones written only at the start of the notes ("Phone 555-555-0100."), never a second number further on.
    for (const p of people) {
      const m = (p.notes ?? '').match(/^(?:current\s+)?phone:?\s*(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})\b/i);
      if (m) addIdentifier(p.id, 'phone', m[1], `people.notes:${p.id}`);
    }
    // Names and aliases: every contact's full name, the part before a parenthesis, "calls him 'Al'" in the notes.
    for (const p of people) {
      if (notAPerson(p.id) || forgotten(p.name)) continue;
      addAlias(p.id, p.name, 'people.name');
      const base = p.name.replace(/\s*\(.*\)\s*$/, '');
      if (base !== p.name) addAlias(p.id, base, 'people.name');
      for (const m of (p.notes ?? '').matchAll(/calls (?:him|her|them) ["“]([^"”]+)["”]/gi)) addAlias(p.id, m[1], `people.notes:${p.id}`);
    }
    const ownerRow = ownerId();
    if (ents && hasTable('entity_aliases')) for (const r of db.prepare(`SELECT a.alias, e.kind, e.key FROM entity_aliases a JOIN entities e ON e.id = a.entity_id WHERE e.kind IN ('person', 'me')`).all() as Array<{ alias: string; kind: string; key: string }>) {
      const pid = r.kind === 'me' ? ownerRow : Number(r.key.replace(/^person:/, ''));
      if (pid && Number.isFinite(pid) && !notAPerson(pid) && !forgotten(r.alias)) addAlias(pid, r.alias, 'entity_aliases');
    }
    // The profile's people: their nicknames are aliases of their contact row.
    const profilePeople = (() => { try { return getProfileConfig().people ?? []; } catch { return []; } })();
    const rowFor = (pp: { name: string; fullName?: string }) => {
      for (const n of [pp.fullName, pp.name]) { if (!n) continue; const c = candidatesForName(n).filter((id) => nodeKind(id) === 'person'); if (c.length === 1) return c[0]; }
      return null;
    };
    for (const pp of profilePeople) {
      const pid = rowFor(pp);
      if (pid != null) for (const a of pp.aliases ?? []) if (!forgotten(a)) addAlias(pid, a, 'profile.people');
    }
    // A full name stated in a fact ("full name Alex Jordan Rivera") is an alias of that person.
    if (hasTable('facts')) for (const f of db.prepare("SELECT person_id, object FROM facts WHERE person_id IS NOT NULL AND object LIKE '%full name%'").all() as Array<{ person_id: number; object: string }>) {
      const m = f.object.match(/full name(?: is)?:?\s+((?:\p{Lu}\p{L}+)(?:\s+\p{Lu}\p{L}+)+)/u);
      if (m) addAlias(f.person_id, m[1], 'facts:full_name');
    }
    // "Hi Jon!" in the owner's own thread with that number: a spelling the owner uses for that person (one letter off).
    if (hasTable('imessage_log')) for (const r of db.prepare("SELECT chat_id, text FROM imessage_log WHERE direction = 'out' AND chat_id LIKE '+%' AND (text LIKE 'Hi %' OR text LIKE 'Hey %')").all() as Array<{ chat_id: string; text: string }>) {
      const pid = byPhone(r.chat_id);
      const g = r.text.match(/^(?:Hi|Hey)\s+(\p{L}+)[!,. ]/u);
      if (!pid || !g) continue;
      const first = normalizeName(personName(pid)).split(' ')[0], said = normalizeName(g[1]);
      if (said !== first && first.length >= 4 && lev(said, first) === 1) addAlias(pid, said, 'imessage_log:greeting');
    }
    // People the assistant called or texted by name ("Pat Lee, Example Realty"): a person, and where they work.
    if (hasTable('actions')) for (const a of db.prepare("SELECT id, json_extract(payload_json, '$.to') AS too, json_extract(payload_json, '$.name') AS name FROM actions WHERE json_valid(payload_json) AND json_extract(payload_json, '$.to') IS NOT NULL AND json_extract(payload_json, '$.name') IS NOT NULL").all() as Array<{ id: number; too: unknown; name: unknown }>) {
      if (typeof a.too !== 'string' || typeof a.name !== 'string') continue;
      if (byPhone(a.too) || BUSINESS.test(a.name)) continue;
      const m = a.name.match(/^((?:Dr\.\s+)?(?:\p{Lu}[\p{L}.]*\s+){1,3}\p{Lu}[\p{L}-]+),\s*([^(]+?)\s*(?:\(|$)/u);
      if (!m || !normalizePhone(a.too) || forgotten(m[1].trim(), m[2].trim())) continue;
      const pid = createNode(m[1].trim(), 'person', `actions:${a.id}`);
      addIdentifier(pid, 'phone', a.too, `actions:${a.id}`);
      if (/^\p{Lu}/u.test(m[2])) addEdge(pid, 'works_at', createNode(m[2].trim(), 'org', `actions:${a.id}`), `actions:${a.id}`, 'rule');
    }
    // Bank payer names from Zelle texts, matched to exactly one person by full name; otherwise a question.
    if (hasTable('imessage_log')) for (const r of db.prepare("SELECT id, text FROM imessage_log WHERE text LIKE '%sent you $%' OR text LIKE '%Zelle pmt to%'").all() as Array<{ id: number; text: string }>) {
      const z = payerFromAlert(r.text);
      if (!z) continue;
      if (z.direction === 'in') {
        const c = candidatesForName(z.name).filter((id) => nodeKind(id) === 'person');
        if (c.length === 1) addIdentifier(c[0], 'bank_payer_name', z.name, `imessage_log:${r.id} (${z.bank})`);
        else ask('payer', `payer:${normalizePayer(z.name)}`, `Who is ${z.name}, who sent you $${z.amount} by Zelle?`, { name: z.name, candidates: c }, `imessage_log:${r.id}`);
      } else {
        // A payee is usually a business: the company one or more contacts work at.
        const k = orgKey(z.name);
        const staff = people.filter((p) => p.company && orgKey(p.company) === k);
        if (!staff.length) { ask('payee', `payee:${normalizePayee(z.name)}`, `Who is ${z.name}, who you sent $${z.amount} by Zelle?`, { name: z.name }, `imessage_log:${r.id}`); continue; }
        const org = createNode(staff[0].company!, 'org', `people.company (${staff.map((s) => `people:${s.id}`).join(', ')})`);
        addIdentifier(org, 'zelle_payee', z.name, `imessage_log:${r.id} (${z.bank})`);
        for (const s of staff) addEdge(s.id, 'works_at', org, 'people.company', 'rule');
      }
    }
    seedEdges(ownerRow, profilePeople, rowFor);
    // Labels that disagree with the phone's owner (a text loop calls a number "Ms. Lee", but it is someone else's):
    // logged as a question, never attached.
    if (hasTable('jobs')) for (const j of db.prepare("SELECT id, json_extract(check_spec, '$.chat_id') AS chat, json_extract(check_spec, '$.who') AS who FROM jobs WHERE kind = 'text_loop' AND check_spec IS NOT NULL AND json_valid(check_spec)").all() as Array<{ id: number; chat: string | null; who: string | null }>) {
      if (!j.chat || !j.who) continue;
      const owner = chatCounterpart(j.chat);
      if (!owner) continue;
      const names = new Set((db.prepare('SELECT alias_norm FROM person_aliases WHERE person_id = ?').all(owner) as Array<{ alias_norm: string }>).map((r) => r.alias_norm));
      const w = normalizeName(j.who);
      if (names.has(w) || [...names].some((n) => n.split(' ')[0] === w.split(' ')[0])) continue;
      ask('label_conflict', `label:${j.chat}:${w}`, `A text loop calls ${j.chat} "${j.who}", but that number is ${personName(owner)}'s. I kept it as ${personName(owner)}.`, { chat: j.chat, label: j.who, phone_owner: owner }, `jobs:${j.id}`);
    }
    // Email handles in group texts that no contact has: ask once when the handle looks like someone in that group.
    if (hasTable('imessage_log')) for (const { sender } of db.prepare("SELECT DISTINCT sender FROM imessage_log WHERE sender LIKE '%@%'").all() as Array<{ sender: string }>) {
      if (resolveIdentifier('handle', sender)) continue;
      const local = normalizeEmail(sender)?.split('@')[0].replace(/[^a-z]/g, '') ?? '';
      if (local.length < 5) continue;
      const chats = (db.prepare('SELECT DISTINCT chat_id FROM imessage_log WHERE sender = ?').all(sender) as Array<{ chat_id: string }>).map((r) => r.chat_id);
      const near = new Set<number>();
      for (const c of chats) for (const id of chatMembers(c).members) {
        const [first, ...rest] = normalizeName(personName(id)).split(' ');
        const last = rest.pop() ?? '';
        if (first.length >= 4 && local.startsWith(first) && (local === first || (last && last.startsWith(local.slice(first.length))))) near.add(id);
      }
      if (near.size === 1) { const id = [...near][0]; ask('handle', `handle:${normalizeEmail(sender)}`, `Is ${sender} ${personName(id)}? It writes in the same group as their number.`, { handle: sender, person: id }, chats.slice(0, 3).join(',')); }
    }
  })();
  return { identifiers: count('person_identifiers') - before.i, edges: count('person_edges') - before.e };
}

/** Edges the owner set themselves (the profile's people and how they relate), and the things index's links. */
function seedEdges(owner: number | null, profilePeople: Array<{ name: string; fullName?: string; relationship?: string }>, rowFor: (pp: { name: string; fullName?: string }) => number | null): void {
  if (owner != null) for (const pp of profilePeople) {
    const rel = PROFILE_REL.find(([re]) => re.test(pp.relationship ?? ''))?.[1];
    const pid = rel ? rowFor(pp) : null;
    if (rel && pid != null && pid !== owner) addEdge(owner, rel, pid, 'profile.people', 'owner');
  }
  if (!hasTable('entity_links') || !hasTable('entities')) return;
  // The things index's links become edges. "works at <neighbor>" is a neighbor, not a job; a "dad" thing is nobody's employer.
  const ent = (id: number): number | null => {
    const e = db.prepare('SELECT kind, key, name FROM entities WHERE id = ?').get(id) as { kind: string; key: string; name: string } | undefined;
    if (!e || forgotten(e.name, e.key)) return null;
    if (e.kind === 'me') return owner;
    if (e.kind === 'person') { const n = Number(e.key.replace(/^person:/, '')); return Number.isFinite(n) && n > 0 ? n : null; }
    return createNode(e.name, e.kind === 'org' || e.kind === 'business' ? 'org' : 'project', `entities:${id}`);
  };
  for (const l of db.prepare('SELECT a, b, rel FROM entity_links').all() as Array<{ a: number; b: number; rel: string }>) {
    const bName = (db.prepare('SELECT name FROM entities WHERE id = ?').get(l.b) as { name: string } | undefined)?.name ?? '';
    const a = ent(l.a);
    if (!a) continue;
    const rel = l.rel.replace(/ /g, '_');
    if (rel === 'works_at' && /neighbou?r/i.test(bName)) { if (owner) addEdge(a, 'neighbor', owner, `entity_links:${l.a}->${l.b}`, 'rule'); continue; }
    if (rel === 'works_at' && /\b(dad|mom|mother|father)\b/i.test(bName)) continue;
    // "Pat works at Home Cleaners" is a kind of help the owner uses, not an employer.
    if (rel === 'works_at' && CATEGORY.test(bName)) { if (owner) addEdge(owner, 'provider', a, `entity_links:${l.a}->${l.b} (${bName.toLowerCase()})`, 'rule'); continue; }
    if (rel === 'works_at' && normalizeName(bName) === normalizeName(personName(a))) continue;
    const b = ent(l.b);
    if (b) addEdge(a, rel, b, `entity_links:${l.a}->${l.b}`, 'seed');
  }
}

// ---------- merge proposals ----------

export interface Proposal { keep: number; from: number[]; auto: boolean; why: string; ask?: string }
function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}
function soundex(s: string): string {
  const w = fold(s).toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  const code: Record<string, string> = { b: '1', f: '1', p: '1', v: '1', c: '2', g: '2', j: '2', k: '2', q: '2', s: '2', x: '2', z: '2', d: '3', t: '3', l: '4', m: '5', n: '5', r: '6' };
  let out = w[0], last = code[w[0]] ?? '';
  for (const ch of w.slice(1)) { const c = code[ch] ?? ''; if (c && c !== last) out += c; if (!'hw'.includes(ch)) last = c; }
  return (out + '000').slice(0, 4);
}
const words = (s: string | null) => new Set(normalizeName(s ?? '').split(' ').filter((w) => w.length > 1));
/** Share of the shorter note's words found in the longer one. */
function overlap(a: Set<string>, b: Set<string>) { let n = 0; for (const x of a) if (b.has(x)) n++; return n / (Math.min(a.size, b.size) || 1); }
const MONTH_DAY = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}\b/gi;

interface P { id: number; name: string; n: string; tokens: string[]; base: string; paren: string | null; notes: string | null; company: string | null; created: string | null; ids: number }
function livePersons(): P[] {
  const out: P[] = [];
  const seen = new Set<number>();
  const rows = [...legacyPeople(), ...(db.prepare("SELECT id, name, NULL AS company, note AS notes, created_at FROM person_nodes WHERE kind = 'person'").all() as ReturnType<typeof legacyPeople>)];
  for (const p of rows) {
    if (notAPerson(p.id) || canonicalPerson(p.id) !== p.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const base = normalizeName(p.name.replace(/\s*\(.*\)\s*$/, ''));
    out.push({ id: p.id, name: p.name, n: normalizeName(p.name), tokens: base.split(' ').filter(Boolean), base, paren: p.name.match(/\(([^)]+)\)\s*$/)?.[1] ?? null, notes: p.notes, company: p.company, created: p.created_at, ids: idsOf(p.id) });
  }
  return out;
}
const TITLE = /^(ms|miss|mrs|mr|dr)$/;
function factsAbout(ids: number[], phrase: string): Array<{ subject: string; object: string }> {
  if (!hasTable('facts')) return [];
  const byId = ids.length ? db.prepare(`SELECT subject, object FROM facts WHERE person_id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ subject: string; object: string }> : [];
  const byName = phrase ? db.prepare('SELECT subject, object FROM facts WHERE subject LIKE ? OR object LIKE ?').all(`%${phrase}%`, `%${phrase}%`) as Array<{ subject: string; object: string }> : [];
  return [...byId, ...byName];
}

const BUSINESS_NAME = /\b(inc|llc|ltd|corp|corporation|co|company|\.com|financial|bank|soccer|school|schools|clinic|dental|insurance|services?|group|store|club|church|center|centre|hospital|pharmacy|restaurant|cuisine|mechanical|realty|team|support|billing)\b|\.(com|net|org|io)\b/i;
/** A contact that's a business, not a person: its name says so, its company field is its name, or it's a slug. */
export function isBusiness(id: number): boolean {
  // The company in brackets is where a person works ("Pat (Example Painting)"), not what they are.
  const name = personName(id).replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (BUSINESS_NAME.test(name) || /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(name)) return true;
  try { const r = db.prepare('SELECT company FROM people WHERE id = ?').get(id) as { company: string | null } | undefined; return !!r?.company && r.company.trim().toLowerCase() === name.trim().toLowerCase(); } catch { return false; }
}

/** Who might be the same person. auto only when a strong signal agrees and nothing conflicts; everything else is one question. */
export function proposeMerges(): Proposal[] {
  ensureIdentity();
  const ps = livePersons();
  const byId = new Map(ps.map((p) => [p.id, p]));
  const byFirst = new Map<string, P[]>();
  for (const p of ps) if (p.tokens[0]) byFirst.set(p.tokens[0], [...(byFirst.get(p.tokens[0]) ?? []), p]);
  const out: Proposal[] = [];
  const taken = new Set<number>();
  const add = (x: Proposal) => { if (x.from.some((f) => taken.has(f)) || x.from.includes(x.keep)) return; x.from.forEach((f) => taken.add(f)); out.push(x); };
  const keepOf = (a: P, b: P) => (b.ids > a.ids || (b.ids === a.ids && b.id < a.id) ? [b, a] : [a, b]);
  const phoneConflict = (a: P, b: P) => { const x = phonesOf(a.id), y = phonesOf(b.id); return x.length > 0 && y.length > 0 && !x.some((v) => y.includes(v)); };
  const owner = ownerId();

  // 1. A full name stated in a fact on one row, and another row whose name is part of it ("Alex Rivera" in "Alex Jordan Rivera").
  for (const f of db.prepare("SELECT p.person_id, p.alias_norm FROM person_aliases p WHERE p.source = 'facts:full_name'").all() as Array<{ person_id: number; alias_norm: string }>) {
    const who = canonicalPerson(f.person_id), full = f.alias_norm.split(' ');
    for (const p of byFirst.get(full[0]) ?? []) {
      if (p.id === who || p.tokens.length < 2 || p.tokens[p.tokens.length - 1] !== full[full.length - 1] || !p.tokens.every((t) => full.includes(t))) continue;
      if (byId.get(who) && phoneConflict(p, byId.get(who)!)) continue;
      add({ keep: who, from: [p.id], auto: true, why: `"${p.name}" is part of the full name in a fact on ${personName(who)} (${f.alias_norm})` });
    }
  }
  // 2. "Sammy (Sam)": the name in brackets is someone's known alias, and so is the name before it.
  for (const p of ps) {
    if (!p.paren || p.ids) continue;
    const c = candidatesForName(p.paren).filter((id) => id !== p.id);
    if (c.length === 1 && candidatesForName(p.base).includes(c[0])) add({ keep: c[0], from: [p.id], auto: true, why: `"${p.name}": both names are aliases of ${personName(c[0])}` });
  }
  // 2b. A bare row named with a nickname the notes say the owner uses for one person ("calls him 'Al'").
  const nick = db.prepare("SELECT person_id FROM person_aliases WHERE alias_norm = ? AND source LIKE 'people.notes:%'");
  for (const p of ps) {
    if (p.ids || p.tokens.length !== 1 || taken.has(p.id)) continue;
    const who = [...new Set((nick.all(p.base) as Array<{ person_id: number }>).map((r) => canonicalPerson(r.person_id)))].filter((id) => id !== p.id);
    if (who.length === 1) add({ keep: who[0], from: [p.id], auto: true, why: `the notes say the owner calls ${personName(who[0])} "${p.name}"` });
  }
  for (const [, group] of byFirst) {
    if (group.length < 2 || group.length > 40) continue;
    for (const a of group) for (const b of group) {
      if (a.id >= b.id) continue;
      const [k, f] = keepOf(a, b);
      if (TITLE.test(k.tokens[0])) continue;
      // 3. The same full name, one row with nothing on it, and only two rows by that name.
      if (k.tokens.length >= 2 && k.base === f.base && group.filter((g) => g.base === k.base).length === 2) {
        if (!f.ids && !phoneConflict(k, f)) add({ keep: k.id, from: [f.id], auto: true, why: `same full name "${k.name}", and ${f.id} has no phone or email` });
        else add({ keep: k.id, from: [f.id], auto: false, why: `same full name "${k.name}", both have their own phone or email`, ask: `Are the two ${k.name} contacts the same person?` });
        continue;
      }
      // 4. The same notes nearly word for word, the same first name, a surname that is missing or one letter off.
      const ks = k.tokens.slice(1).join(' '), fs = f.tokens.slice(1).join(' ');
      const surnameOk = !ks || !fs || (lev(ks, fs) <= 1 && Math.min(ks.length, fs.length) >= 5);
      const wa = words(k.notes), wb = words(f.notes);
      if (!f.ids && surnameOk && wa.size >= 6 && wb.size >= 6 && overlap(wa, wb) >= 0.7 && !phoneConflict(k, f)) {
        add({ keep: k.id, from: [f.id], auto: true, why: `same first name${fs && ks ? ', surname one letter off' : ''}, and nearly the same notes ("${(f.notes ?? '').slice(0, 40)}…")` });
      }
    }
  }
  // 5. Same first name, a different surname, one row bare, and the same date in both rows' facts.
  for (const [, group] of byFirst) {
    if (group.length < 2 || group.length > 8) continue;
    for (const f of group) {
      if (f.ids || f.tokens.length < 2 || taken.has(f.id)) continue;
      const dates = (q: P) => new Set(factsAbout([q.id, ...mergedInto(q.id)], q.name).flatMap((x) => (`${x.subject} ${x.object}`.match(MONTH_DAY) ?? []).map((d) => `${d[0].toUpperCase()}${d.slice(1, 3).toLowerCase()} ${d.replace(/^\D+/, '')}`)));
      const fd = dates(f);
      if (!fd.size) continue;
      for (const k of group) {
        if (k.id === f.id || !k.ids) continue;
        const shared = [...dates(k)].filter((d) => fd.has(d));
        if (shared.length) { add({ keep: k.id, from: [f.id], auto: false, why: `same first name and both have something on ${shared[0]}`, ask: `Is ${f.name} the same person as ${k.name}? Both have something on ${shared[0]}.` }); break; }
      }
    }
  }
  // 6. Two bare first-name rows made the same second that match two people at the same company.
  const bareSingles = ps.filter((p) => p.tokens.length === 1 && !p.ids && !p.paren && p.created);
  for (const a of bareSingles) for (const b of bareSingles) {
    if (a.id >= b.id || a.created !== b.created || taken.has(a.id) || taken.has(b.id)) continue;
    const ca = ps.filter((p) => p.id !== a.id && p.company && p.tokens[0] === a.tokens[0]);
    for (const x of ca) {
      const y = ps.find((p) => p.id !== b.id && p.company === x.company && p.tokens[0] === b.tokens[0]);
      if (!y) continue;
      const q = `Are the ${a.name} and ${b.name} added on ${a.created!.slice(0, 10)} the ${x.company!.replace(/\s*L\.?L\.?C\.?$/i, '')} people (${x.name}, ${y.name})?`;
      add({ keep: x.id, from: [a.id], auto: false, why: `made the same second as ${b.name}; ${x.name} and ${y.name} work together`, ask: q });
      add({ keep: y.id, from: [b.id], auto: false, why: `made the same second as ${a.name}; ${x.name} and ${y.name} work together`, ask: q });
    }
  }
  // 7. An email whose name part spells a bare row's name, near enough ("alexrivra" and "Alex Rivera").
  const bareMulti = ps.filter((p) => !p.ids && p.tokens.length >= 2);
  const emails = db.prepare("SELECT person_id, value_norm FROM person_identifiers WHERE type = 'email'").all() as Array<{ person_id: number; value_norm: string }>;
  for (const f of bareMulti) {
    if (taken.has(f.id)) continue;
    const want = f.tokens.join('');
    if (want.length < 8) continue;
    const hit = emails.filter((e) => { const l = e.value_norm.split('@')[0].replace(/[^a-z]/g, ''); return l.slice(0, 2) === want.slice(0, 2) && l !== want && lev(l, want) <= 2; });
    const who = [...new Set(hit.map((h) => canonicalPerson(h.person_id)))].filter((id) => id !== f.id && !notAPerson(id));
    if (who.length === 1) add({ keep: who[0], from: [f.id], auto: false, why: `${hit[0].value_norm} spells "${f.name}" nearly`, ask: `Is ${f.name} the same person as ${personName(who[0])} (${hit[0].value_norm})?` });
  }
  // 8. A bare first-name row and exactly one full-name contact with that first name ("Sam" and "Sam Lee").
  for (const f of ps) {
    if (f.tokens.length !== 1 || f.ids || f.paren || taken.has(f.id) || TITLE.test(f.tokens[0]) || KIN_NICK.has(f.tokens[0])) continue;
    const c = (byFirst.get(f.tokens[0]) ?? []).filter((p) => p.id !== f.id && p.tokens.length >= 2);
    if (c.length !== 1) continue;
    // Some sign this name is about a real tie: a text loop's label, a fact, or notes on the full-name contact.
    const loops = hasTable('jobs') ? (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE json_valid(check_spec) AND json_extract(check_spec, '$.who') IN (?, ?)").get(f.name, c[0].name) as { n: number }).n : 0;
    if (!(loops + factsAbout([f.id], '').length + (c[0].notes ? 1 : 0))) continue;
    add({ keep: c[0].id, from: [f.id], auto: false, why: `"${f.name}" has nothing on it and ${c[0].name} is the only ${f.name} in contacts`, ask: `Is ${f.name} the same person as ${c[0].name}?` });
  }
  // 8b. A bare first-name row and the one thread where the owner greets or thanks someone by that name ("thanks Al!").
  // Only the name used most in that one thread counts, so "thanks Sam" in a text to someone else never makes them Sam.
  const perChat = new Map<number, Map<string, number>>();
  if (hasTable('imessage_log')) for (const r of db.prepare("SELECT chat_id, text FROM imessage_log WHERE direction = 'out' AND chat_id LIKE '+%' AND text IS NOT NULL").all() as Array<{ chat_id: string; text: string }>) {
    for (const g of r.text.matchAll(/\b(?:hi|hey|thanks|thank you|thx)\s+(\p{L}{3,})\b/giu)) {
      const k = normalizeName(g[1]);
      if (GREET_STOP.has(k)) continue;
      const pid = byPhone(r.chat_id);
      if (!pid) continue;
      const m = perChat.get(pid) ?? new Map<string, number>();
      m.set(k, (m.get(k) ?? 0) + 1); perChat.set(pid, m);
    }
  }
  const greeted = new Map<string, Set<number>>();
  for (const [pid, m] of perChat) {
    const top = [...m].sort((a, b) => b[1] - a[1])[0];
    if (top) greeted.set(top[0], new Set([...(greeted.get(top[0]) ?? []), canonicalPerson(pid)]));
  }
  const known = (id: number) => ((hasTable('facts') ? (db.prepare('SELECT COUNT(*) AS n FROM facts WHERE person_id = ?').get(id) as { n: number }).n : 0)
    + (db.prepare('SELECT COUNT(*) AS n FROM person_edges WHERE from_person = ? OR to_person = ?').get(id, id) as { n: number }).n) > 0;
  for (const f of ps) {
    if (f.tokens.length !== 1 || f.ids || f.paren || taken.has(f.id) || TITLE.test(f.tokens[0]) || KIN_NICK.has(f.tokens[0]) || KIN[f.tokens[0]] || known(f.id)) continue;
    const who = [...(greeted.get(f.tokens[0]) ?? [])].filter((id) => id !== f.id && id !== owner && !notAPerson(id));
    if (who.length !== 1 || normalizeName(personName(who[0])).split(' ')[0] === f.tokens[0]) continue;
    add({ keep: who[0], from: [f.id], auto: false, why: `the owner calls ${personName(who[0])} "${f.name}" in their texts`, ask: `Is ${f.name} the same person as ${personName(who[0])}? That's what you call them in your texts.` });
  }
  // 9. Title and surname only ("Ms. Lee", "Miss Lee"): never a merge on the name; ask about the one candidate the context points to.
  const titled = ps.filter((p) => p.tokens.length === 2 && TITLE.test(p.tokens[0]) && !p.ids);
  const groups = new Map<string, P[]>();
  for (const t of titled) { const key = `${t.tokens[0] === 'dr' ? 'dr' : 'ms'}:${t.tokens[1]}`; groups.set(key, [...(groups.get(key) ?? []), t]); }
  for (const [key, rows] of groups) {
    const [kind, surname] = key.split(':');
    const label = (rows.find((r) => r.tokens[0] === 'ms') ?? rows[0]).name;
    if (kind === 'dr') {
      // A doctor's name heard two ways (by voice, then typed): same sound, different spelling.
      const others = ps.filter((p) => !rows.includes(p) && TITLE.test(p.tokens[0]) && p.tokens[0] === 'dr' && p.tokens[p.tokens.length - 1] !== surname && soundex(p.tokens[p.tokens.length - 1]) === soundex(surname));
      if (others.length === 1) add({ keep: others[0].id, from: rows.map((r) => r.id), auto: false, why: `"${surname}" and "${others[0].tokens[others[0].tokens.length - 1]}" sound the same`, ask: `Is ${label} the same doctor as ${others[0].name}?` });
      continue;
    }
    const cands = ps.filter((p) => p.tokens.length >= 2 && !TITLE.test(p.tokens[0]) && p.tokens[p.tokens.length - 1] === surname);
    const ctx = factsAbout([], ` ${surname[0].toUpperCase()}${surname.slice(1)}`).filter((f) => /\b(ms|miss|mrs|mr)\.? /i.test(`${f.subject} ${f.object}`));
    const ctxWords = new Set(ctx.flatMap((f) => normalizeName(`${f.subject} ${f.object}`).split(' ')).filter((w) => w.length >= 5));
    const scored = cands.filter((c) => (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'email'").all(c.id) as Array<{ value_norm: string }>).some((e) => [...ctxWords].some((w) => e.value_norm.split('@')[1]?.includes(w))));
    const where = ctx.map((f) => f.subject).find((s) => /school|office|clinic|class/i.test(s));
    const at = where ? ` at ${where.replace(/^\w/, (c) => c.toUpperCase())}` : '';
    if (scored.length === 1) {
      const em = (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'email' LIMIT 1").get(scored[0].id) as { value_norm: string }).value_norm;
      add({ keep: scored[0].id, from: rows.map((r) => r.id), auto: false, why: `title and surname only; ${scored[0].name}'s email (${em}) fits what the facts say about ${label}`, ask: `Is ${label}${at} ${scored[0].name} (${em})?` });
      // "Ms. Lee" spoken in a voice note can come out as one word ("Slee").
      for (const s of ps.filter((p) => p.tokens.length === 1 && !p.ids && p.tokens[0] === `s${surname}`)) add({ keep: scored[0].id, from: [s.id], auto: false, why: `"${s.name}" reads like "Ms. ${surname}" heard as one word`, ask: `Is "${s.name}" ${label}${at}?` });
    } else if (rows.length > 1) add({ keep: rows[0].id, from: rows.slice(1).map((r) => r.id), auto: false, why: 'same title and surname', ask: `Are ${rows.map((r) => r.name).join(' and ')} the same person? Which ${surname} is it?` });
  }
  // A row proposed into a row that is itself proposed into a third: one question about all of them.
  for (const x of out) {
    const up = out.find((y) => y !== x && y.from.includes(x.keep));
    if (up && !x.auto && !up.auto) {
      up.from.push(...x.from.filter((f) => !up.from.includes(f))); x.from = [];
      up.ask = `Are ${up.from.map(personName).join(' and ')} the same person as ${personName(up.keep)}? (${up.why})`;
    }
  }
  // Never ask whether two business contacts are one person, and ask each question once.
  return out.filter((x) => {
    if (!x.from.length) return false;
    if (x.auto) return true;
    return ![x.keep, ...x.from].some((id) => isBusiness(id));
  });
}
function mergedInto(id: number): number[] {
  return (db.prepare('SELECT merged FROM merge_events WHERE kept = ? AND undone_at IS NULL').all(id) as Array<{ merged: number }>).map((r) => r.merged);
}

/** Merge what is certain, ask about the rest. Repeats while merges open up new certain ones. Every merge is undoable. */
export function applyProposals(): { merged: number; asked: number } {
  ensureIdentity();
  let merged = 0, asked = 0;
  for (let round = 0; round < 4; round++) {
    const ps = proposeMerges();
    const autos = ps.filter((p) => p.auto);
    for (const p of autos) { try { mergePeople(p.keep, p.from, { by: 'rule', reason: p.why }); merged += p.from.length; } catch { /* a phone conflict: left for a question */ } }
    if (!autos.length) {
      // One question can cover two proposals: it is asked once.
      const byQ = new Map<string, Proposal[]>();
      for (const p of ps) { const q = p.ask ?? `Is ${p.from.map(personName).join(' and ')} the same as ${personName(p.keep)}?`; byQ.set(q, [...(byQ.get(q) ?? []), p]); }
      for (const [q, list] of byQ) if (ask('merge', `merge:${list.map((p) => `${p.keep}<${[...p.from].sort((a, b) => a - b).join(',')}`).join(';')}`, q, list)) asked++;
      break;
    }
  }
  return { merged, asked };
}

// ---------- the owner's answers ----------

export interface IdentityAsk { id: number; kind: string; question: string; created_at: string }
/** Questions still waiting on the owner, oldest first. */
export function openAsks(limit = 10): IdentityAsk[] {
  ensureIdentity();
  return db.prepare('SELECT id, kind, question, created_at FROM identity_asks WHERE answered_at IS NULL ORDER BY id LIMIT ?').all(limit) as IdentityAsk[];
}
/**
 * The owner's answer to one question. yes on a merge question merges (undoable, by the owner); yes on a handle question
 * saves that handle on that person; anything else is recorded and changes nothing. Returns what happened, in words.
 */
export function answerAsk(id: number, yes: boolean, note = ''): string {
  ensureIdentity();
  const q = db.prepare('SELECT * FROM identity_asks WHERE id = ?').get(id) as { id: number; kind: string; question: string; proposal_json: string | null; answered_at: string | null } | undefined;
  if (!q) return `No question #${id}.`;
  if (q.answered_at) return `Question #${id} was already answered.`;
  let done = 'Noted; nothing changed.';
  let p: unknown = null;
  try { p = JSON.parse(q.proposal_json ?? 'null'); } catch { p = null; }
  if (yes && q.kind === 'merge') {
    const list = (Array.isArray(p) ? p : [p]) as Proposal[];
    const ids: string[] = [];
    for (const one of list) if (one && Array.isArray(one.from)) ids.push(mergePeople(one.keep, one.from, { by: 'owner', reason: `the owner said yes to: ${q.question}` }));
    done = `Merged (undo id ${ids.filter(Boolean).join(',')}).`;
  } else if (yes && q.kind === 'handle') {
    for (const one of (Array.isArray(p) ? p : [p]) as Array<{ handle: string; person: number }>) if (one?.handle) addIdentifier(one.person, one.handle.includes('@') ? 'email' : 'handle', one.handle, 'owner:answer');
    done = 'Saved.';
  }
  db.prepare('UPDATE identity_asks SET answered_at = ?, answer = ? WHERE id = ?').run(isoNow(), `${yes ? 'yes' : 'no'}${note ? `: ${note}` : ''}`, id);
  return done;
}
