// The record ("episodes"): one row per thing as it came in: a line in the owner's chat with the assistant, a text in the
// owner's own threads, a job step, an approval, a call, an email loop, an Omi conversation. Read-only over the tables
// that hold them; writes only `episodes` and `episode_people`. No model calls: bank and delivery texts go through parsers.
//   source + source_ref is the key (UNIQUE), so a rerun changes nothing unless the row's content changed.
//   body_text is cleaned (no quoted email history) and masked (no one-time code, password or PIN, ever).
//   trust says who wrote it: owner, person, institution (a bank, a store, a short code), assistant, unknown.
// Privacy: family-scoped texts (imessage_log.privacy_scope) and the Family chat never go in; only the owner's own
// chats with the assistant (admin, work, health) do, and only the owner's and the assistant's lines.
import { createHash, randomBytes } from 'node:crypto';
import { tagText, type Level, type Topic } from './sensitivity.js';
import db, { getMemory, setMemory } from '../db.js';
import { ensureIdentity, ownerId, resolveIdentifier } from '../people/identity.js';
import { linkEpisodeSafe, newLinkCache } from '../people/link.js';
import { maskSecrets } from '../lib/redact.js';
import { getProfileConfig } from '../config.js';
import { isModuleOn } from '../modules.js';
import { initUsers, resolveUser } from '../user-resolver.js';

export type Trust = 'owner' | 'person' | 'institution' | 'assistant' | 'unknown';
export interface EpisodeIn {
  source: string; source_ref: string; thread_ref: string | null; actor: number | null; participants: number[];
  t_ref: string; title?: string | null; body_text: string; body_json?: Record<string, unknown> | null; trust: Trust; modality?: string;
}

const SHORT_CODE = /^\d{3,6}$/;
const INSTITUTION_MAIL = /no-?reply|notifications?@|alerts?@|billing@|receipts?@|orders?@|info@|support@|news@|updates?@/i;
/** The owner's own chats with the assistant that go into the record. The Family chat never does. */
export const OWN_GROUPS = ['admin', 'work', 'health'] as const;
// Live filling: the big id-keyed tables read only rows past a cursor; the small ones are read whole (their rows
// change: a job's status, an email loop closing). Empty cursors read everything (the first fill).
let cursors: Partial<Record<CursorTable, number>> = {};
let textsSince: string | null = null;
/** What the text fill left out on its last run (the backfill's dry run reports these). */
export const textSkips = { tapbacks: 0, private: 0, assistant_chats: 0 };
const TAPBACK = /^(?:(?:Loved|Liked|Disliked|Laughed at|Emphasized|Questioned) (?:“|"|an? (?:image|photo|video|movie|attachment|audio message|sticker|GIF)\b)|Reacted [\p{Extended_Pictographic}\u{FE0F}\u{200D}\p{EMod}]{1,8} to |Removed an? \S+ from “)/u;
/** An iMessage tapback or reaction, written out as text by older phones and SMS. */
export function isTapback(text: string): boolean { return TAPBACK.test(text.trim()); }
export const CURSOR_TABLES = ['messages', 'imessage_log', 'job_journal'] as const;
export type CursorTable = typeof CURSOR_TABLES[number];
const cursor = (t: CursorTable) => cursors[t] ?? 0;
export const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const hasColumn = (t: string, c: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((x) => x.name === c);

/** Any time text to ISO UTC ("2026-11-19 16:57:08" is UTC in this database). */
export function isoTime(s: string | number | null | undefined): string {
  if (s == null || s === '') return new Date(0).toISOString();
  if (typeof s === 'number') return new Date(s).toISOString();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T12:00:00Z`) : s.includes('T') ? new Date(s) : new Date(`${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}
const isoNow = () => new Date().toISOString();
/** A time-ordered id (UUID v7 layout): sorts by when the thing happened. */
export function uuidv7(ms = Date.now()): string {
  const b = randomBytes(16);
  const t = BigInt(Math.max(0, Math.floor(ms)));
  for (let i = 0; i < 6; i++) b[i] = Number((t >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Quoted history, signatures and "Sent from my iPhone" off an email or text body. */
export function cleanBody(text: string): string {
  const out: string[] = [];
  for (const l of text.replace(/\r/g, '').split('\n')) {
    if (/^\s*>/.test(l)) continue;
    if (/^On .{4,120} wrote:\s*$/.test(l.trim()) || /^-{2,}\s*Original Message/i.test(l.trim()) || (/^From: .+/.test(l.trim()) && out.length)) break;
    if (/^(--|—)\s*$/.test(l.trim()) || /^Sent from my (iPhone|iPad|Android|Pixel)/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

// ---------- alerts: parsers, not a model ----------

export type Alert =
  | { kind: 'card_charge'; issuer: string; amount: number; merchant: string; card?: string; on?: string }
  | { kind: 'scheduled_charge'; issuer: string; amount: number; merchant: string; on?: string; account?: string }
  | { kind: 'autopay'; payee: string; amount: number; account?: string }
  | { kind: 'delivery'; status: 'delivered' | 'out_for_delivery' | 'shipped' | 'on_the_way'; carrier?: string; order?: string; tracking?: string }
  | { kind: 'verification'; brand: string };

const money = (s: string) => Number(s.replace(/,/g, ''));
/** A bank, store or delivery text read into fields. Codes are never kept: a verification alert is just its brand. */
export function parseAlert(text: string): Alert | null {
  const t = text.replace(/\s+/g, ' ').trim();
  if (/\b(verification|security|access|sign[- ]?in|login|one[- ]time)?\s*(code|passcode)\b/i.test(t) && /\b(code|passcode)\b.{0,40}(is|:)|is your .{0,40}code|enter your access code|your code/i.test(t)) {
    const brand = (t.match(/^\[?([A-Z][\w.&-]*(?: [A-Z][\w.&-]*)?)[:\]]/)?.[1] ?? t.match(/Your ([A-Z][\w.&-]*(?: [A-Z][\w.&-]*)?) (?:verification |security |sign-in |login )?code/)?.[1] ?? t.match(/is your ([A-Za-z][\w.&-]*(?: [A-Z][\w.&-]*)?) (?:account )?(?:verification |security )?code/)?.[1] ?? t.match(/\b([A-Z][\w.&-]+) (?:verification|security) code/)?.[1] ?? 'unknown').replace(/^(Your|The|A)$/, 'unknown');
    return { kind: 'verification', brand };
  }
  const cap = t.match(/^([A-Z][\w ]+?): A ch(?:a)?rge or hold for \$([\d,.]+) on ([A-Z][a-z]{2}\.? \d{1,2}, \d{4}) was placed on your (.+?) \((\d{4})\) at (.+?)\.(?: |$)/);
  if (cap) return { kind: 'card_charge', issuer: cap[1], amount: money(cap[2]), on: cap[3].replace('.', ''), card: cap[5], merchant: cap[6].trim() };
  const bnpl = t.match(/^(.+?): You'll be charged \$([\d,.]+) on ([A-Z][a-z]{2} \d{1,2}) from (.+?) for your (.+?) plan/);
  if (bnpl) return { kind: 'scheduled_charge', issuer: bnpl[1].replace(/\s*\(powered by [^)]+\)/, ''), amount: money(bnpl[2]), on: bnpl[3], account: bnpl[4].trim(), merchant: bnpl[5].trim() };
  const auto = t.match(/^([\w &.-]+?): Thanks for your auto ?payment of \$([\d,.]+)(?: from (.+?))?\./);
  if (auto) return { kind: 'autopay', payee: auto[1], amount: money(auto[2]), ...(auto[3] ? { account: auto[3] } : {}) };
  const dstatus = /\bout for delivery\b/i.test(t) ? 'out_for_delivery' : /\b(was|has been|been) delivered\b|\bdelivered[.!]|left your order at the door|parcel \S+ delivered/i.test(t) ? 'delivered' : /\b(has|have) shipped\b|\bshipped\b.*\btrack/i.test(t) ? 'shipped' : /\bon (its|the) way\b/i.test(t) && /order|package|parcel/i.test(t) ? 'on_the_way' : null;
  if (dstatus && /order|package|parcel|item|track|shipment/i.test(t)) {
    const order = t.match(/order #?\s?([A-Z0-9-]{5,})/i)?.[1];
    const tracking = t.match(/\b(?:item|parcel|tracking(?: number)?)\s+#?([A-Z0-9]{10,})/i)?.[1];
    const carrier = t.match(/\b(USPS|UPS|FedEx|DHL|Amazon|OnTrac|Instacart|Walmart|Target)\b/i)?.[1] ?? t.match(/^\[?([A-Z][\w.&-]+)[:\]]/)?.[1];
    return { kind: 'delivery', status: dstatus, ...(carrier ? { carrier } : {}), ...(order ? { order } : {}), ...(tracking ? { tracking } : {}) };
  }
  return null;
}

// ---------- who someone is ----------

/**
 * The person a phone or email handle belongs to (exact match after normalising, through the identity model, merges
 * followed), or null. The owner and rows that are not people (the assistant itself, a newsletter) are never anyone here.
 */
export function personForHandle(handle: string | null | undefined): number | null {
  const h = (handle ?? '').trim();
  if (!h || h === 'me') return null;
  try {
    const p = resolveIdentifier('handle', h)?.personId ?? null;
    return p != null && p === cachedOwner() ? null : p;
  } catch { return null; }
}
let ownerCache: { at: number; id: number | null } | null = null;
/** ownerId(), asked once a minute: a fill reads thousands of rows. */
function cachedOwner(): number | null {
  if (!ownerCache || Date.now() - ownerCache.at > 60_000) ownerCache = { at: Date.now(), id: ownerId() };
  return ownerCache.id;
}
/** Chats that are the assistant's own conversations (a user's DM, a configured group), already in `messages`. */
export function isAssistantChat(chatId: string): boolean {
  const groups = Object.entries(process.env).filter(([k, v]) => k.startsWith('GROUP_') && v?.trim()).map(([, v]) => v!.trim());
  if (groups.includes(chatId)) return true;
  try {
    if (!usersReady) { initUsers(); usersReady = true; }
    return resolveUser(chatId) != null;
  } catch { return false; }
}
let usersReady = false;
/** Messages on this Mac is the owner's own Apple ID (the text-loops module says so), so its sent texts are the owner's. */
const sentAreOwners = (): boolean => { try { return isModuleOn('text-loops'); } catch { return false; } };

// ---------- reading each source ----------

type Row = Record<string, unknown>;
const s = (v: unknown) => (v == null ? '' : String(v));
const join = (...parts: unknown[]) => parts.map(s).map((p) => p.trim()).filter(Boolean).join('\n');

/** The owner's chats with the assistant: the owner's lines and the assistant's replies. Other members' DMs stay theirs. */
function* fromMessages(): Generator<EpisodeIn> {
  if (!hasTable('messages')) return;
  let ownerId = 'owner';
  try { ownerId = getProfileConfig().owner.id; } catch { /* default */ }
  const groups = OWN_GROUPS.map(() => '?').join(',');
  for (const r of db.prepare(`SELECT id, group_id, role, sender, content, created_at FROM messages WHERE id > ? AND group_id IN (${groups}) ORDER BY id`).all(cursor('messages'), ...OWN_GROUPS) as Row[]) {
    const owner = r.role === 'user' && r.sender === ownerId;
    const assistant = r.role === 'assistant';
    if (!owner && !assistant) continue;
    const body = owner ? cleanBody(s(r.content)) || s(r.content).trim() : s(r.content).replace(/\r/g, '').trim();
    yield { source: 'messages', source_ref: `messages:${r.id}`, thread_ref: `main:${r.group_id}`, actor: null, participants: [],
      t_ref: isoTime(s(r.created_at)), body_text: body, trust: owner ? 'owner' : 'assistant' };
  }
}

/** Texts in the owner's own threads. Who wrote it comes from the handle (never a chat's label). */
function* fromTexts(): Generator<EpisodeIn> {
  if (!hasTable('imessage_log')) return;
  const mine = sentAreOwners();
  const members = new Map<string, number[]>();
  const membersOf = (chat: string) => {
    if (!members.has(chat)) {
      const ids = new Set<number>();
      for (const { sender } of db.prepare("SELECT DISTINCT sender FROM imessage_log WHERE chat_id = ? AND sender != 'me'").all(chat) as Array<{ sender: string }>) {
        const p = personForHandle(sender); if (p) ids.add(p);
      }
      const one = personForHandle(chat); if (one) ids.add(one);
      members.set(chat, [...ids].sort((a, b) => a - b));
    }
    return members.get(chat)!;
  };
  const assistantChat = new Map<string, boolean>();
  // textsSince bounds by date, never by id: older texts imported later carry higher ids.
  const since = textsSince ? ' AND ts >= ?' : '';
  const args: unknown[] = textsSince ? [cursor('imessage_log'), textsSince] : [cursor('imessage_log')];
  const privacy = hasColumn('imessage_log', 'privacy_scope');
  for (const r of db.prepare(`SELECT id, chat_id, chat_name, sender, direction, text, ts${privacy ? ', privacy_scope' : ''} FROM imessage_log WHERE id > ?${since} ORDER BY id`).all(...args) as Row[]) {
    // Family-scoped rows never enter search or retrieval.
    if (privacy && r.privacy_scope != null) { textSkips.private++; continue; }
    const chat = s(r.chat_id);
    if (!assistantChat.has(chat)) assistantChat.set(chat, isAssistantChat(chat));
    if (assistantChat.get(chat)) { textSkips.assistant_chats++; continue; }
    const raw = s(r.text).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/^Replied to a message:\s*/, '');
    if (!raw.trim() || raw.trim() === '￼') continue;
    if (isTapback(raw)) { textSkips.tapbacks++; continue; }
    const out = r.direction === 'out' || r.sender === 'me';
    const sender = out ? 'me' : s(r.sender);
    const actor = out ? null : personForHandle(sender);
    const inst = !out && !actor && (SHORT_CODE.test(sender) || INSTITUTION_MAIL.test(sender));
    const trust: Trust = out ? (mine ? 'owner' : 'assistant') : actor ? 'person' : inst ? 'institution' : 'unknown';
    const alert = trust === 'institution' || trust === 'unknown' ? parseAlert(raw) : null;
    yield { source: 'imessage', source_ref: `imessage_log:${r.id}`, thread_ref: `imessage:${chat}`, actor, participants: membersOf(chat),
      t_ref: isoTime(s(r.ts)), title: r.chat_name ? s(r.chat_name) : null, body_text: cleanBody(raw) || raw.trim(), body_json: alert ? { alert } : null, trust };
  }
}

/** Jobs and their journal: what the assistant set out to do, each step, and how it ended. Approvals too. */
function* fromJobs(): Generator<EpisodeIn> {
  const titles = new Map<number, string>();
  if (hasTable('jobs')) for (const r of db.prepare('SELECT id, title, kind, status, progress, ask, answer, outcome, created_at FROM jobs ORDER BY id').all() as Row[]) {
    titles.set(Number(r.id), s(r.title));
    yield { source: 'jobs', source_ref: `jobs:${r.id}`, thread_ref: `jobs:${r.id}`, actor: null, participants: [], t_ref: isoTime(s(r.created_at)), title: s(r.title),
      body_text: join(r.title, r.progress && `Progress: ${s(r.progress)}`, r.ask && `Asked: ${s(r.ask)}`, r.answer && `The owner said: ${s(r.answer)}`, r.outcome && `Outcome: ${s(r.outcome)}`),
      body_json: { kind: s(r.kind), status: s(r.status) }, trust: 'assistant' };
  }
  if (hasTable('job_journal')) for (const r of db.prepare("SELECT id, job_id, type, detail, at FROM job_journal WHERE type NOT IN ('options') AND id > ? ORDER BY id").all(cursor('job_journal')) as Row[]) {
    if (!s(r.detail).trim()) continue;
    const owners = r.type === 'answer' || r.type === 'owner_stop';
    const title = titles.get(Number(r.job_id));
    yield { source: 'job_journal', source_ref: `job_journal:${r.id}`, thread_ref: `jobs:${r.job_id}`, actor: null, participants: [], t_ref: isoTime(s(r.at)),
      title: title ?? null, body_text: join(title && `${title} (${s(r.type)})`, s(r.detail)),
      body_json: { type: s(r.type), job_id: Number(r.job_id) }, trust: owners ? 'owner' : 'assistant' };
  }
  if (hasTable('actions')) for (const r of db.prepare('SELECT id, kind, summary, status, proposed_at FROM actions ORDER BY id').all() as Row[]) {
    yield { source: 'actions', source_ref: `actions:${r.id}`, thread_ref: `actions:${r.id}`, actor: null, participants: [], t_ref: isoTime(s(r.proposed_at)),
      body_text: join(s(r.summary), `Status: ${s(r.status)}`), body_json: { kind: s(r.kind), status: s(r.status) }, trust: 'assistant' };
  }
}

/** Email loops the email watcher holds open: the subject, who, and what they ask. */
function* fromEmail(): Generator<EpisodeIn> {
  if (!hasTable('email_open_loops')) return;
  for (const r of db.prepare('SELECT id, subject, contact, requested_action, status, source_thread_key, latest_inbound_at, created_at FROM email_open_loops ORDER BY id').all() as Row[]) {
    const from = s(r.contact).toLowerCase();
    const p = from.includes('@') ? personForHandle(from) : null;
    yield { source: 'email', source_ref: `email_open_loops:${r.id}`, thread_ref: r.source_thread_key ? `email:${s(r.source_thread_key)}` : null, actor: p, participants: p ? [p] : [],
      t_ref: isoTime(s(r.latest_inbound_at ?? r.created_at)), title: s(r.subject), body_text: join(`Email: ${s(r.subject)}`, from && `From: ${from}`, r.requested_action && `Asks: ${s(r.requested_action)}`),
      body_json: { status: s(r.status) }, trust: p ? 'person' : INSTITUTION_MAIL.test(from) ? 'institution' : 'unknown' };
  }
}

/** Calls the assistant made: the summary, what it learned, the next step, and the transcript (capped). */
function* fromCalls(): Generator<EpisodeIn> {
  if (hasTable('call_log')) for (const r of db.prepare('SELECT id, target, phone, summary, learned, next_step, transcript, created_at FROM call_log WHERE practice = 0 ORDER BY id').all() as Row[]) {
    const p = r.phone ? personForHandle(s(r.phone)) : null;
    yield { source: 'call', source_ref: `call_log:${r.id}`, thread_ref: r.phone ? `phone:${s(r.phone)}` : null, actor: null, participants: p ? [p] : [], t_ref: isoTime(s(r.created_at)),
      title: s(r.target), modality: 'call', body_text: join(`Call to ${s(r.target)}`, r.summary, r.learned && `Learned: ${s(r.learned)}`, r.next_step && `Next: ${s(r.next_step)}`, s(r.transcript).slice(0, 4000)), trust: 'assistant' };
  }
  if (hasTable('call_notes')) for (const r of db.prepare('SELECT id, business, spoke_with, said, promised, summary, at FROM call_notes ORDER BY id').all() as Row[]) {
    yield { source: 'call', source_ref: `call_notes:${r.id}`, thread_ref: null, actor: null, participants: [], t_ref: isoTime(s(r.at)), title: s(r.business), modality: 'call',
      body_text: join(`Call note: ${s(r.business)}`, r.spoke_with && `Spoke with ${s(r.spoke_with)}`, r.summary, r.said && `Said: ${s(r.said)}`, r.promised && `Promised: ${s(r.promised)}`), trust: 'assistant' };
  }
}

/** One Omi conversation (or the new part of one) as the Omi sync read it (src/omi-sync.ts). Audio around the owner
 *  (people, a call on speaker, the TV) is mixed in, so trust is 'unknown'; media (a show, a podcast) is never kept. */
export function recordOmi(card: { id: string; title: string; when: string }, segs: Array<{ text: string; isUser: boolean; name?: string }>, upTo: number): void {
  // Only conversations the owner is part of: a line Omi marked as theirs.
  if (!segs.some((x) => x.isUser)) return;
  const lines = segs.map((x) => `${x.isUser ? 'Owner' : x.name || 'Them'}: ${x.text}`).join('\n');
  if (!lines.trim()) return;
  writeEpisodes([{ source: 'omi', source_ref: `omi:${card.id}:${Math.round(upTo)}`, thread_ref: `omi:${card.id}`, actor: null, participants: [], t_ref: isoTime(card.when),
    title: card.title, modality: 'audio', body_text: lines.slice(0, 12_000), body_json: { conversation: card.id, up_to_s: upTo }, trust: 'unknown' }]);
}

export const SOURCES = ['messages', 'imessage', 'jobs', 'email', 'call'] as const;
export type Source = typeof SOURCES[number];

// ---------- writing ----------

let ready = false;
export function ensureEpisodes(): void {
  if (ready) return;
  db.exec(`
  CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT NOT NULL, thread_ref TEXT, parent_id TEXT,
    modality TEXT NOT NULL DEFAULT 'text', actor_entity_id TEXT, participants_json TEXT, t_ref TEXT, t_end TEXT,
    ingested_at TEXT NOT NULL, title TEXT, body_text TEXT, body_json TEXT, media_uri TEXT, content_hash TEXT,
    trust TEXT NOT NULL DEFAULT 'unknown', sensitivity_level TEXT NOT NULL DEFAULT 'personal', sensitivity_topic TEXT,
    provenance_json TEXT, schema_version INTEGER NOT NULL DEFAULT 1, deleted_at TEXT,
    UNIQUE (source, source_ref)
  );
  CREATE INDEX IF NOT EXISTS episodes_thread ON episodes (thread_ref, t_ref);
  CREATE INDEX IF NOT EXISTS episodes_actor ON episodes (actor_entity_id);
  CREATE TABLE IF NOT EXISTS episode_people (episode_id TEXT NOT NULL, person_id INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY (episode_id, person_id, role));
  CREATE INDEX IF NOT EXISTS episode_people_person ON episode_people (person_id);`);
  ready = true;
}

const hashOf = (e: EpisodeIn, body: string, json: string | null) => createHash('sha256').update(JSON.stringify([e.thread_ref, e.actor, e.participants, e.t_ref, e.title ?? null, body, json, e.trust])).digest('hex');
const maskJson = (v: unknown): unknown => (typeof v === 'string' ? maskSecrets(v) : Array.isArray(v) ? v.map(maskJson) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskJson(x)])) : v);

// Sensitivity at intake: rules only (src/memory/sensitivity.ts). A plain row stays 'personal' (the column's default).
function episodeTag(title: string | null, body: string): { level: Level; topic: Topic | null } {
  const t = tagText(`${title ?? ''}\n${body}`);
  return t.topic ? { level: t.level ?? 'private', topic: t.topic } : { level: 'personal', topic: null };
}
/** Tag the episodes the tagger hasn't read yet. Returns counts per topic, and how many the rules left unsure. */
export function tagEpisodes(): { checked: number; health: number; finance: number; child: number; unsure: number } {
  ensureEpisodes();
  const from = Number(getMemory('sensitivity', 'rowid') ?? 0) || 0;
  const rows = db.prepare('SELECT rowid AS rid, title, body_text FROM episodes WHERE rowid > ? ORDER BY rowid').all(from) as Array<{ rid: number; title: string | null; body_text: string | null }>;
  const set = db.prepare('UPDATE episodes SET sensitivity_level = ?, sensitivity_topic = ? WHERE rowid = ?');
  const out = { checked: 0, health: 0, finance: 0, child: 0, unsure: 0 };
  let last = from;
  db.transaction(() => {
    for (const r of rows) {
      const raw = tagText(`${r.title ?? ''}\n${r.body_text ?? ''}`);
      const t = episodeTag(r.title, r.body_text ?? '');
      set.run(t.level, t.topic, r.rid);
      out.checked++; last = r.rid;
      if (t.topic) out[t.topic]++; else if (raw.unsure) out.unsure++;
    }
  })();
  if (last > from) setMemory('sensitivity', 'rowid', String(last));
  return out;
}

/** Write episodes. A row whose content hash is unchanged is not touched, so a rerun reports 0 changes. */
export function writeEpisodes(rows: Iterable<EpisodeIn>): { seen: number; inserted: number; updated: number } {
  ensureEpisodes();
  const up = db.prepare(`INSERT INTO episodes (id, source, source_ref, thread_ref, modality, actor_entity_id, participants_json, t_ref, ingested_at, title, body_text, body_json, content_hash, trust, provenance_json, sensitivity_level, sensitivity_topic)
    VALUES (@id, @source, @source_ref, @thread_ref, @modality, @actor, @participants, @t_ref, @now, @title, @body, @json, @hash, @trust, @prov, @level, @topic)
    ON CONFLICT (source, source_ref) DO UPDATE SET thread_ref = excluded.thread_ref, modality = excluded.modality, actor_entity_id = excluded.actor_entity_id,
      participants_json = excluded.participants_json, t_ref = excluded.t_ref, title = excluded.title, body_text = excluded.body_text, body_json = excluded.body_json,
      content_hash = excluded.content_hash, trust = excluded.trust, sensitivity_level = excluded.sensitivity_level, sensitivity_topic = excluded.sensitivity_topic
      WHERE episodes.content_hash IS NOT excluded.content_hash AND episodes.deleted_at IS NULL`);
  const exists = db.prepare('SELECT id FROM episodes WHERE source = ? AND source_ref = ?');
  const delPeople = db.prepare('DELETE FROM episode_people WHERE episode_id = ?');
  const addPerson = db.prepare('INSERT OR IGNORE INTO episode_people (episode_id, person_id, role) VALUES (?, ?, ?)');
  const dropMe = db.prepare('DELETE FROM episode_people WHERE episode_id = ? AND person_id = ?');
  ensureIdentity();
  const me = ownerId();
  const links = newLinkCache();
  let seen = 0, inserted = 0, updated = 0;
  const now = isoNow();
  const batch: EpisodeIn[] = [];
  const flush = db.transaction((b: EpisodeIn[]) => {
    for (const e of b) {
      const body = maskSecrets(e.body_text);
      const json = e.body_json ? JSON.stringify(maskJson(e.body_json)) : null;
      const hash = hashOf(e, body, json);
      const had = exists.get(e.source, e.source_ref) as { id: string } | undefined;
      const id = had?.id ?? uuidv7(Date.parse(e.t_ref) || Date.now());
      const tag = episodeTag(e.title ?? null, body);
      const n = up.run({ id, source: e.source, source_ref: e.source_ref, thread_ref: e.thread_ref, modality: e.modality ?? 'text', actor: e.actor == null ? null : String(e.actor),
        participants: JSON.stringify(e.participants), t_ref: e.t_ref, now, title: e.title ? maskSecrets(e.title) : null, body, json, hash, trust: e.trust, prov: JSON.stringify({ from: e.source_ref.split(':')[0] }),
        level: tag.level, topic: tag.topic }).changes;
      if (!n) continue;
      if (had) updated++; else inserted++;
      delPeople.run(id);
      // The assistant's own texts link to no one; an unknown sender matches no person. The owner is never a person on
      // their own record.
      if (e.source === 'imessage' && e.trust === 'assistant') continue;
      if (e.actor != null) addPerson.run(id, e.actor, 'actor');
      for (const p of e.participants) addPerson.run(id, p, 'participant');
      // People linking: the sender and participants by exact identifier, and the raw handles kept, so a number saved
      // later on a contact links these entries too (src/people/link.ts).
      linkEpisodeSafe(id, e, links);
      if (me != null) dropMe.run(id, me);
    }
  });
  for (const e of rows) {
    seen++;
    batch.push(e);
    if (batch.length >= 2000) { flush(batch); batch.length = 0; }
  }
  if (batch.length) flush(batch);
  return { seen, inserted, updated };
}

/** Fill episodes from every source on this database. Safe to rerun: unchanged rows are left alone. */
export function fillEpisodes(only?: ReadonlyArray<Source>, opts: { after?: Partial<Record<CursorTable, number>>; textsSince?: string } = {}): Record<string, { seen: number; inserted: number; updated: number }> {
  ensureEpisodes();
  cursors = opts.after ?? {};
  textsSince = opts.textsSince ?? null;
  textSkips.tapbacks = 0; textSkips.private = 0; textSkips.assistant_chats = 0;
  try {
    const gens: Record<Source, () => Iterable<EpisodeIn>> = { messages: fromMessages, imessage: fromTexts, jobs: fromJobs, email: fromEmail, call: fromCalls };
    const out: Record<string, { seen: number; inserted: number; updated: number }> = {};
    for (const k of only ?? SOURCES) out[k] = writeEpisodes(gens[k]());
    return out;
  } finally { cursors = {}; textsSince = null; }
}
/** The newest id in each cursor table now (where the next live fill starts). */
export function cursorHeads(): Record<CursorTable, number> {
  const out = {} as Record<CursorTable, number>;
  for (const t of CURSOR_TABLES) out[t] = hasTable(t) ? Number((db.prepare(`SELECT MAX(id) AS m FROM ${t}`).get() as { m: number | null }).m ?? 0) : 0;
  return out;
}

export interface EpisodeRow { id: string; source: string; source_ref: string; thread_ref: string | null; actor_entity_id: string | null; participants_json: string | null; t_ref: string; title: string | null; body_text: string | null; body_json: string | null; trust: Trust }
export function episodeByRef(ref: string): EpisodeRow | undefined {
  ensureEpisodes();
  return db.prepare('SELECT * FROM episodes WHERE source_ref = ? AND deleted_at IS NULL LIMIT 1').get(ref) as EpisodeRow | undefined;
}
