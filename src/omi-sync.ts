// Omi → the brain. Omi (phone, desktop, or the wearable) records what the
// owner says and hears. Every OMI_SYNC_INTERVAL_MIN this pulls the conversations
// Omi has finished since the last pass, reads each transcript, and keeps the
// durable parts — the same shape the iMessage reader writes:
//   promises the owner made   → commitment facts (Brain Pulse surfaces them)
//   their dated to-dos        → tasks (the morning brief surfaces them)
//   people they talked with   → people + an interaction (keeps "last contact" true)
//   decisions                 → decision facts, only when a choice was made
//   what is true now          → current facts (a diagnosis, a result, a role, a plan, a place, an arrangement)
//   the conversation itself   → the record (src/memory/episodes.ts), so recall can find it later
// What gets kept follows src/lib/memory-rules.ts: household small talk, a promise someone else made, a
// show playing, another person's to-do or a name that isn't a person never becomes a fact, task or contact.
// Everything from Omi is saved as owner-private (sensitive), so none of it can
// reach a shared or family chat. Omi's own to-do list is ignored on purpose:
// one extractor means one copy of each task. Nothing here texts the owner.
// On-demand lookups ("what did I tell Alex yesterday?") go through the Omi
// connector the agent has (mcp-servers.json → registry key "omi", read-only).

import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { saveFact, upsertPerson, addInteraction, createTask, getTaskById, getOpenTasks, getMemory, setMemory } from './db.js';
import { OmiBusyError, checkOmi, isRateLimit, noteOmi429, noteOmiOk, omiBusyUntil } from './lib/omi-limit.js';
import { callName, isGuess, isOwnerSubject, isTrivialDecision, notAPersonReason, notARealCommitment, sameThing, someoneElsesTodo, soundsLike } from './lib/memory-rules.js';
import { pushTaskToGoogle } from './sync/tasks-sync.js';
import { extractFirstJson, extractionComplete, makeLogger } from './lib/daemon.js';
import { parseBoolEnv, parseNumEnv, parseStrEnv } from './lib/env.js';
import { OPENAI_MODEL } from './lib/openai.js';
import { getOwner, getProfileConfig, ownerRef } from './config.js';
import { localYmd as localDay } from './lib/time.js';
import { similarOpenTask } from './lib/task-dedupe.js';
import dbh from './db.js';
import { withLlmContext } from './lib/llm-context.js';
import { dedupeSegments, fingerprint, overlap, parseSegments, recordingQuality, transcriptParts, wordCount, type Segment } from './lib/omi-transcript.js';
import { recordConversation, type TalkInfo } from './speech-coach.js';

const OMI_URL = 'https://api.omi.me/v1/mcp';
const MEM_GROUP = 'omi';
const SEEN_KEY = 'seen_conversations';
const SEEN_MAX = 1000;
const TRANSCRIPT_CHARS = 24_000;
// Omi keeps adding to a conversation, merges fragments and re-titles it for a while after
// it first shows up; reading at first sight lost the end of calls and spent 70% of reads on
// "Yeah." fragments that later vanished. Read only once it has been quiet this long.
const SETTLE_MIN = () => parseNumEnv('OMI_SETTLE_MIN', 45);
const MIN_WORDS = 25;
/** Under this many words, a recording is read as a voice note. */
const VOICE_NOTE_WORDS = 80;
// A short recording that is only "remind me to call the dentist tomorrow" is still read.
// "You still need to go to the eye doctor" (someone else, 24 words) and "…to remember that" were
// skipped or kept as chatter: any need/have-to, a note to oneself, or a title Omi gave as a
// reminder counts.
const TODO_CUE = /\b(remind(er)?|remember( that| to)?|don'?t (let me )?forget|(need|needs|have|has|got) to|gotta|should|i'?ll|i will|going to|gonna|wanna|to-?do|call|email|text|send|buy|order|pick up|drop off|return|book|schedule|pay|cancel|renew|follow up|appointment)\b/i;
const PRINTS_KEY = 'fingerprints';
// Omi often has no transcript yet when a conversation first looks finished (41 of 100 reads
// in one audit came back empty and were marked done). Retry those this long, then give up.
const AWAIT_KEY = 'awaiting_transcript';
const AWAIT_MAX_MS = 48 * 3_600_000;
// Bounded and spaced: a backlog of empty ones re-read every pass ate the reads.
const AWAIT_MAX_TRIES = () => parseNumEnv('OMI_AWAIT_MAX_TRIES', 8);
const retryGap = (tries: number) => Math.min(30 * 60_000 * 2 ** (tries - 1), 12 * 3_600_000);
interface Waiting { first: number; tries: number; next: number; title?: string; when?: string; start?: string; end?: string }
// Omi keeps adding to a conversation after it was read (one gained 41 minutes): re-read the new part.
const READ_KEY = 'read_ends';
const GROWN_MS = 10 * 60_000;
// A late upload carries its start time, so look back far enough to still see it.
const WINDOW_DAYS = 4;
const log = makeLogger(process.env.OMI_SYNC_LOG || join(process.cwd(), 'logs', 'omi-sync.log'), false);

export interface OmiCard { id: string; title: string; when: string; discarded: boolean; start?: string; end?: string; category?: string }
export interface OmiExtract {
  commitments?: Array<{ counterpart?: string; text: string }>;
  todos?: Array<{ title: string; due?: string | null; who?: string | null }>;
  people?: Array<{ name: string; note?: string }>;
  decisions?: Array<{ subject?: string; text: string; chose?: string; person?: string }>;
  /** What is true now, not something that happened. */
  current?: Array<{ about?: string; kind?: string; text: string; person?: string; until?: string | null }>;
  /** Someone else in the recording (a partner talking about their own work) talking about THEIR life: kept as facts about them. */
  others?: Array<{ person: string; text: string }>;
  /** Useful things the owner watched or listened to (tutorials, reviews, talks), kept to look up later. */
  watched?: Array<{ source?: string; topic: string; takeaways: string[] }>;
  /** Was the owner really talking with people, where, and with whom (feeds the speaking coach). */
  talk?: TalkInfo & { media?: boolean };
}

export interface OmiDeps {
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  extract: (prompt: string) => Promise<string>;
  now: () => number;
  pushTask: (task: NonNullable<ReturnType<typeof getTaskById>>) => Promise<void>;
  /** One conversation with its whole transcript over REST, or null to fall back to MCP. */
  rest: (id: string) => Promise<string | null>;
}

export class OmiError extends Error {}

let client: Client | null = null;
export async function omiCall(tool: string, args: Record<string, unknown>): Promise<string> {
  // Omi said "too many requests": send nothing until it's over (src/lib/omi-limit.ts).
  checkOmi();
  if (!client) {
    const key = process.env.OMI_MCP_KEY?.trim();
    if (!key) throw new Error('OMI_MCP_KEY is not set');
    const c = new Client({ name: 'assistant-omi-sync', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(OMI_URL), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    client = c;
  }
  try {
    const r = await client.callTool({ name: tool, arguments: args });
    const text = (r.content as Array<{ type: string; text?: string }>).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
    // An error reply used to be read as an empty transcript and the conversation marked done.
    if (r.isError) {
      if (isRateLimit(text)) throw new OmiBusyError(noteOmi429());
      throw new OmiError(`Omi ${tool} failed: ${text.slice(0, 200)}`);
    }
    noteOmiOk();
    return text;
  } catch (err) {
    if (err instanceof OmiError || err instanceof OmiBusyError) throw err;
    if (isRateLimit(err)) {
      try { await client?.close(); } catch { /* already gone */ }
      client = null;
      throw new OmiBusyError(noteOmi429());
    }
    // A dropped session reconnects on the next call.
    try { await client.close(); } catch { /* already gone */ }
    client = null;
    throw err;
  }
}

/**
 * One conversation with every transcript segment. MCP's get_conversation_by_id stops at 500
 * segments (about 45 minutes, since Omi sends lines twice), which cut the end off long meetings.
 * Same key. OMI_REST_TRANSCRIPTS=false uses MCP only. Null on any error.
 */
export async function omiConversationRest(id: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const key = process.env.OMI_MCP_KEY?.trim();
  if (!key || !parseBoolEnv('OMI_REST_TRANSCRIPTS', true) || omiBusyUntil()) return null;
  try {
    const r = await fetchImpl(`${OMI_URL}/conversations/${encodeURIComponent(id)}?include_transcript=true`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status === 429) {
      const until = noteOmi429(Number(r.headers.get('retry-after')) || null);
      log(`${id}: Omi is busy (429) until ${new Date(until).toISOString()}; waiting`);
      return null;
    }
    if (!r.ok) { log(`${id}: REST read failed (${r.status}); using MCP`); return null; }
    noteOmiOk();
    const text = await r.text();
    const d = JSON.parse(text) as Record<string, unknown>;
    if (!Array.isArray(d.transcript_segments)) { log(`${id}: REST reply had no transcript_segments; using MCP`); return null; }
    return text;
  } catch (err) {
    log(`${id}: REST read failed (${(err as Error).message}); using MCP`);
    return null;
  }
}

/** A conversation's reply text: REST first (the whole transcript), MCP when that fails. */
export async function readConversation(id: string): Promise<string> {
  return (await deps.rest(id)) ?? deps.call('get_conversation_by_id', { conversation_id: id, max_chars: 100_000, max_segments: 500 });
}

const defaultDeps: OmiDeps = {
  rest: (id) => omiConversationRest(id),
  call: omiCall,
  extract: (prompt) => extractionComplete({ prompt, maxTokens: 1500, openaiModel: parseStrEnv('OPENAI_MODEL', OPENAI_MODEL), log, caller: 'omi-sync' }),
  now: () => Date.now(),
  pushTask: pushTaskToGoogle,
};
let deps = defaultDeps;
export function setOmiDeps(over: Partial<OmiDeps> | null): void { deps = over ? { ...defaultDeps, ...over } : defaultDeps; }

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The owner's calendar day (their configured timezone), so "tomorrow" said at 9pm isn't a day late. */
export const localYmd = (ms: number) => localDay(new Date(ms));
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Conversation cards from get_conversations, whatever field names Omi uses. */
export function parseCards(text: string): OmiCard[] {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return []; }
  const list = (data as { conversations?: unknown[] })?.conversations;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw) => {
    const c = raw as Record<string, unknown>;
    const s = (c.structured ?? {}) as Record<string, unknown>;
    const id = str(c.id) || str(c.conversation_id);
    if (!id) return [];
    return [{
      id,
      title: str(c.title) || str(s.title) || 'a conversation',
      when: str(c.finished_at) || str(c.started_at) || str(c.created_at) || '',
      // TV/YouTube the desktop app overheard (Omi tags it "entertainment"): nothing of the owner's in it.
      discarded: c.discarded === true || str(s.category) === 'entertainment',
      start: str(c.started_at) || str(c.created_at) || undefined,
      end: str(c.finished_at) || undefined,
      category: (str(c.category) || str(s.category)).toLowerCase() || undefined,
    }];
  });
}

/** A card from one conversation's own reply. */
function cardFromReply(id: string, raw: string): OmiCard | null {
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    return parseCards(JSON.stringify({ conversations: [{ ...((d.conversation ?? d) as Record<string, unknown>), id }] }))[0] ?? null;
  } catch { return null; }
}

function seenIds(): string[] {
  try { return JSON.parse(getMemory(MEM_GROUP, SEEN_KEY) ?? '[]') as string[]; } catch { return []; }
}
function markSeen(ids: string[]): void {
  const add = new Set(ids);
  const all = [...seenIds().filter((id) => !add.has(id)), ...add];
  setMemory(MEM_GROUP, SEEN_KEY, JSON.stringify(all.slice(-SEEN_MAX)));
}

interface Household { name: string; fullName?: string; aliases: string[]; relationship?: string }

/** The people around the owner: messaging members plus the profile's inner circle, with the names Omi hears. */
export function householdPeople(): Household[] {
  try {
    const cfg = getProfileConfig();
    // Members carry messaging fields; nicknames (and often full names) live on the profile's people list.
    const all: Household[] = [
      ...(cfg.members ?? []).map((m) => ({ name: m.name, fullName: m.fullName, aliases: [] as string[], relationship: 'lives with the owner' })),
      ...(cfg.people ?? []).map((p) => ({ name: p.name, fullName: p.fullName, aliases: Array.isArray(p.aliases) ? p.aliases.map(String) : [], relationship: p.relationship })),
    ];
    const byName = new Map<string, Household>();
    for (const h of all) {
      if (!h.name) continue;
      const k = h.name.toLowerCase();
      const was = byName.get(k);
      byName.set(k, was ? { name: was.name, fullName: was.fullName || h.fullName, aliases: [...new Set([...was.aliases, ...h.aliases])], relationship: h.relationship || was.relationship } : h);
    }
    return [...byName.values()];
  } catch { return []; }
}

/** The household person a spoken name (or a mishearing of it) means. */
function householdMatch(name: string): Household | undefined {
  const n = name.trim().toLowerCase();
  return householdPeople().find((h) => [h.name, h.fullName ?? '', ...h.aliases].some((x) => x && (x.toLowerCase() === n || x.toLowerCase().split(/\s+/)[0] === n)));
}

/**
 * Who lives with the owner, and what's known about their work, so a recording where a
 * partner talks about THEIR job isn't filed as the owner's (Omi sometimes labels another
 * household voice as the user; their colleagues became the owner's contacts and their
 * follow-ups became the owner's tasks).
 */
export function householdContext(): string {
  const people = householdPeople();
  if (!people.length) return '';
  const db = dbh as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } };
  const lines = people.map((h) => {
    const name = h.fullName || h.name;
    const first = name.split(/\s+/)[0].toLowerCase();
    const known = db.prepare(`SELECT predicate, object FROM facts WHERE active = 1 AND (lower(subject) = ? OR lower(subject) LIKE ?) AND (predicate LIKE 'work%' OR predicate LIKE '%colleague%' OR predicate LIKE 'job%') ORDER BY id DESC LIMIT 4`)
      .all(name.toLowerCase(), `${first} %`) as Array<{ predicate: string; object: string }>;
    const also = h.aliases.length ? ` (also heard as ${h.aliases.join(', ')})` : '';
    const rel = h.relationship ? `, ${h.relationship}` : '';
    return `- ${name}${also}${rel}${known.length ? `: ${known.map((k) => `${k.predicate}: ${k.object}`).join('; ').slice(0, 300)}` : ''}`;
  });
  return `\nPeople close to the owner (their voices are often in these recordings, and Omi sometimes labels them as the owner):\n${lines.join('\n')}\n`;
}

/** "Alex" → the full name on their contact record ("alex rivera"), so facts stay on one person. */
function fullName(name: string): string {
  const h = householdMatch(name);
  if (h?.fullName) return h.fullName.toLowerCase();
  const n = (h?.name ?? name).trim().toLowerCase();
  if (n.includes(' ')) return n;
  const db = dbh as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => unknown } };
  const row = db.prepare(`SELECT name FROM people WHERE lower(name) LIKE ? ORDER BY id LIMIT 1`).get(`${n} %`) as { name?: string } | undefined;
  return (row?.name ?? n).toLowerCase();
}

/** Recent open tasks, so a call heard twice (or reworded) doesn't land on the owner's list twice. */
function onOwnersList(): string[] {
  try {
    const cutoff = Date.now() - 21 * 86_400_000;
    return getOpenTasks().filter((t) => Date.parse(`${t.created_at.replace(' ', 'T')}Z`) >= cutoff).slice(0, 40).map((t) => t.title);
  } catch { return []; }
}

/**
 * The contact a spoken name means. Omi only gives first names and upsertPerson matches on
 * email/phone/LinkedIn, so every recording made a new "Casey" (six in one week).
 * Full-name match, else the one person with that first name the owner has been in touch
 * with in the last 60 days (or who lives with them), else an earlier record with the bare name, else new.
 */
export function personIdFor(name: string): number {
  // A household member by any name Omi hears (full name, nickname, a mishearing) goes to
  // their one record (bare first-name and nickname records kept appearing).
  const h = householdMatch(name);
  const n = (h?.fullName || h?.name || name).trim();
  const low = n.toLowerCase();
  // A name Omi's own people list spells differently takes its spelling.
  const spelled = !h && !low.includes(' ') ? omiProfileNames().find((p) => p !== low && soundsLike(low, p)) : undefined;
  if (spelled && !omiProfileNames().includes(low)) return personIdFor(spelled);
  const q = dbh as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
  // A name already known to be a mishearing of someone.
  const known = !h ? heardAs()[low] : undefined;
  if (known && q.prepare('SELECT 1 FROM people WHERE id = ?').get(known)) return known;
  if (low.includes(' ')) {
    const exact = q.prepare(`SELECT p.id FROM people p LEFT JOIN interactions i ON i.person_id = p.id WHERE lower(p.name) = ? GROUP BY p.id ORDER BY max(i.occurred_at) DESC, p.id LIMIT 1`).get(low) as { id: number } | undefined;
    return exact?.id ?? upsertPerson({ name: n });
  }
  const household = householdPeople().map((x) => x.name.toLowerCase());
  const since = new Date(deps.now() - 60 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  // "Rivera, Sam" answers to Sam too (calendar names come last-name first).
  const full = q.prepare(`SELECT lower(p.name) AS name, p.id, max(i.occurred_at) AS last, sum(i.occurred_at >= ?) AS lately FROM people p LEFT JOIN interactions i ON i.person_id = p.id
    WHERE lower(p.name) LIKE ? OR lower(p.name) LIKE ? OR lower(p.name) LIKE ? GROUP BY p.id ORDER BY lately DESC, last DESC`).all(since, `${low} %`, `%, ${low}`, `%, ${low} %`) as Array<{ name: string; id: number; last: string | null; lately: number | null }>;
  const recent = full.filter((r) => household.includes(low) || (r.last && Date.parse(`${r.last.replace(' ', 'T')}Z`) >= deps.now() - 60 * 86_400_000));
  if (new Set(recent.map((r) => r.name)).size === 1) return recent[0].id;
  // Two recent people with that first name: the one the owner is in touch with far more often
  // (a colleague over someone met once), rather than a stray bare-name record that's someone else.
  const [top, next] = recent;
  if (top && (top.lately ?? 0) >= 3 && (top.lately ?? 0) >= 3 * (next?.lately ?? 0)) return top.id;
  // Otherwise an earlier bare-name placeholder, but never a bare record that's a real contact (its own email or phone).
  const bare = q.prepare(`SELECT p.id FROM people p LEFT JOIN interactions i ON i.person_id = p.id WHERE lower(p.name) = ?
    AND NOT EXISTS (SELECT 1 FROM person_emails e WHERE e.person_id = p.id) AND NOT EXISTS (SELECT 1 FROM person_phones f WHERE f.person_id = p.id)
    GROUP BY p.id ORDER BY max(i.occurred_at) DESC, p.id LIMIT 1`).get(low) as { id: number } | undefined;
  if (bare) return bare.id;
  const alike = soundAlike(low);
  if (alike) { rememberHeardAs(low, alike); return alike; }
  return upsertPerson({ name: n });
}

/**
 * Which known person a fact is about, for facts.person_id. Read-only, and null unless it's one
 * person for sure: a full name with one record, or a first name only one person in this
 * conversation (else only one recent contact) answers to. Two candidates means no link.
 */
export function linkPerson(name: string | null | undefined, inRoom: Set<number> = new Set()): number | null {
  const raw = (name ?? '').trim();
  const bot = (() => { try { return getProfileConfig().botName?.toLowerCase(); } catch { return undefined; } })();
  if (raw.length < 3 || /^omi$/i.test(raw) || raw.toLowerCase() === bot || isOwnerSubject(raw) || notAPersonReason({ name: raw })) return null;
  const h = householdMatch(raw);
  const low = (h?.fullName || h?.name || raw).toLowerCase();
  const q = dbh as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
  const known = !h ? heardAs()[low] : undefined;
  if (known && q.prepare('SELECT 1 FROM people WHERE id = ?').get(known)) return known;
  const parts = low.split(/\s+/);
  const full = parts.length > 1;
  const where = full ? 'lower(p.name) = ? OR lower(p.name) = ?' : 'lower(p.name) = ? OR lower(p.name) LIKE ? OR lower(p.name) LIKE ? OR lower(p.name) LIKE ?';
  const args = full ? [low, `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}`] : [low, `${low} %`, `%, ${low}`, `%, ${low} %`];
  const rows = (q.prepare(`SELECT p.id, p.name, max(i.occurred_at) AS last, p.last_contact AS contact FROM people p LEFT JOIN interactions i ON i.person_id = p.id WHERE ${where} GROUP BY p.id`).all(...args) as Array<{ id: number; name: string; last: string | null; contact: string | null }>)
    .filter((r) => !notAPersonReason({ name: r.name }) && !isOwnerSubject(r.name));
  const one = (list: typeof rows) => (list.length === 1 ? list[0].id : null);
  const here = rows.filter((r) => inRoom.has(r.id));
  if (full) return one(rows) ?? one(here);
  if (here.length) return one(here);
  const since = new Date(deps.now() - 60 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  const recent = rows.filter((r) => (r.last ?? '') >= since || (r.contact ?? '') >= since);
  if (recent.length) return one(recent);
  return rows.length === 1 && rows[0].name.toLowerCase() === low ? rows[0].id : null;
}

const HEARD_KEY = 'heard_as';
/** Spoken names known to mean someone else (a mishearing → that person's id). */
export function heardAs(): Record<string, number> { return mem<Record<string, number>>(HEARD_KEY, {}); }
function rememberHeardAs(spoken: string, personId: number): void {
  const all = heardAs();
  if (all[spoken] === personId) return;
  all[spoken] = personId;
  setMemory(MEM_GROUP, HEARD_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-500))));
}

/**
 * A name Omi misheard (three spellings of one colleague made four records in two days): the one
 * real contact (an email or phone on file) the owner has been in touch with in the last 90 days
 * whose name, or a name already heard for them, is one sound off. Never when Omi itself knows
 * someone by exactly that name, and never the household (their nicknames are in the profile) or the owner.
 */
export function soundAlike(spoken: string): number | null {
  const low = spoken.trim().toLowerCase();
  if (low.includes(' ') || low.length < 3 || omiProfileNames().includes(low)) return null;
  const q = dbh as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } };
  const since = new Date(deps.now() - 90 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  const family = new Set(householdPeople().flatMap((x) => [x.name, x.fullName ?? ''].map((y) => y.toLowerCase())));
  const pool = (q.prepare(`SELECT p.id, p.name FROM people p JOIN interactions i ON i.person_id = p.id WHERE i.occurred_at >= ?
    AND (EXISTS (SELECT 1 FROM person_emails e WHERE e.person_id = p.id) OR EXISTS (SELECT 1 FROM person_phones f WHERE f.person_id = p.id))
    GROUP BY p.id`).all(since) as Array<{ id: number; name: string }>)
    .filter((p) => !family.has(p.name.toLowerCase()) && !isOwnerSubject(p.name));
  // A spoken name that's someone's first name in the owner's contacts is that name ("Michael" isn't "Michele").
  const named = q.prepare(`SELECT p.name FROM people p WHERE EXISTS (SELECT 1 FROM person_emails e WHERE e.person_id = p.id) OR EXISTS (SELECT 1 FROM person_phones f WHERE f.person_id = p.id)`).all() as Array<{ name: string }>;
  if (named.some((p) => callName(p.name) === low)) return null;
  const ids = new Set(pool.map((p) => p.id));
  const heard = Object.entries(heardAs()).filter(([, id]) => ids.has(id));
  const hits = new Set([...pool.filter((p) => soundsLike(low, callName(p.name))).map((p) => p.id), ...heard.filter(([w]) => soundsLike(low, w)).map(([, id]) => id)]);
  return hits.size === 1 ? [...hits][0] : null;
}

const PROFILE_KEY = 'profile_people';
/** The people Omi itself has named (its speaker profiles), lowercased first names; refreshed twice a day. */
export function omiProfileNames(): string[] {
  return mem<{ names?: string[] }>(PROFILE_KEY, {}).names ?? [];
}
async function refreshOmiProfileNames(now: number): Promise<void> {
  const was = mem<{ at?: number }>(PROFILE_KEY, {});
  if (was.at && now - was.at < 12 * 3_600_000) return;
  try {
    const data = JSON.parse(await deps.call('get_people', {})) as { people?: Array<{ name?: string }> };
    const names = [...new Set((data.people ?? []).map((p) => String(p.name ?? '').trim().toLowerCase().split(/\s+/)[0]).filter((x) => x.length >= 2))];
    setMemory(MEM_GROUP, PROFILE_KEY, JSON.stringify({ at: now, names }));
  } catch (err) {
    // Tried again in 12 hours, not every pass.
    setMemory(MEM_GROUP, PROFILE_KEY, JSON.stringify({ at: now, names: omiProfileNames() }));
    log(`omi people list unavailable: ${err instanceof Error ? err.message : err}`);
  }
}

export interface PromptExtras {
  /** Omi's own summary of the whole conversation (it has heard all of it). */
  overview?: string;
  /** To-dos Omi itself noted from this conversation: hints to confirm, not to copy blindly. */
  omiTodos?: string[];
  /** Which part of a long transcript this is. */
  part?: { n: number; of: number };
  /** Only the part recorded after the assistant last read it. */
  continued?: boolean;
  /** A short recording (a voice note): what the owner says they need to do is a to-do, chores included. */
  voiceNote?: boolean;
}

function getOwnerNames(): string[] {
  try { const o = getOwner(); return [o.name, o.shortName ?? '', o.fullName ?? ''].filter(Boolean).map((n) => n.toLowerCase()); } catch { return []; }
}

function ownerName(): string {
  try { return ownerRef().fullName || 'the owner'; } catch { return 'the owner'; }
}

export function extractPrompt(card: OmiCard, transcript: string, today: string, onList: string[] = [], x: PromptExtras = {}): string {
  const owner = ownerName();
  const first = owner.split(/\s+/)[0];
  const part = x.part && x.part.of > 1 ? `\nThis is part ${x.part.n} of ${x.part.of} of a long transcript; extract only what is in this part.` : '';
  const continued = x.continued ? `\nThe start of this conversation was already read; this is only what was recorded after that.` : '';
  const note = x.voiceNote ? `\nThis is a SHORT recording, likely a note to self: anything the owner (or someone talking to them) says they need to do, should remember or will do later is a todo, even a household chore ("take out the dishes before pickup, remember that", "you still need to go to the eye doctor"). Skip only what's done on the spot ("I'll grab it now").` : '';
  const overview = x.overview?.trim() ? `\nOmi's summary of the whole conversation: ${x.overview.trim().slice(0, 1500)}` : '';
  const hints = x.omiTodos?.length ? `\nTo-dos Omi itself noted from this conversation (it heard all of it; keep the ones that are really the owner's, worded as their to-dos, and skip the rest):\n${x.omiTodos.slice(0, 15).map((t) => `  - ${t}`).join('\n')}` : '';
  return `This is one conversation Omi recorded on the owner's phone/computer ("${card.title}"${card.when ? `, ${card.when}` : ''}). The owner is ${owner}. In the transcript the owner is usually the speaker marked as the user ("You"); everyone else is someone they were talking to, or audio around them (TV, podcast, video, a call on speaker). In meetings Omi often marks no one as the owner: then work out which speaker is ${first} from context (people call them ${first}, they introduce themselves, they're the one being onboarded or asked to do things).${householdContext()}${overview}${hints}${part}${continued}${note}
Reply with JSON only, no prose.

{
  "commitments": [{"counterpart": "who they promised", "text": "what THE OWNER said they'd do"}],
  "todos": [{"title": "a concrete thing THE OWNER must do", "due": "YYYY-MM-DD or null", "who": "whose job it is: \"owner\", or the name of whoever else it belongs to"}],
  "people": [{"name": "a real person they actually talked with or about", "note": "one short line on what they discussed"}],
  "decisions": [{"subject": "topic", "text": "what was decided", "chose": "the option that was picked, in a few words", "person": "full name, when it was decided with or about one person"}],
  "current": [{"about": "the person or thing it is true of", "kind": "diagnosis | result | role | plan | place | arrangement", "text": "one plain sentence that stands on its own", "person": "full name, when it is about one person", "until": "YYYY-MM-DD when it ends on a known date, else null"}],
  "others": [{"person": "full name of the household member (or other named speaker)", "text": "what they said about THEIR own work or life worth remembering: colleagues, projects, goals, worries, events"}],
  "watched": [{"source": "what it was, e.g. 'YouTube interview on gel-supported 3D printing'", "topic": "2-5 word subject", "takeaways": ["specific point, number, name, product or how-to step worth remembering"]}],
  "talk": {"real": true, "setting": "work | family | social | other", "with": ["first names of the people the owner talked with"], "media": false}
}

Rules:
- WHO IS SPEAKING: if the main speaker is clearly someone else, even when Omi labels them as the user (e.g. a partner on a call with THEIR boss about THEIR team, goals and colleagues), it is NOT the owner's: put it under "others" with that person's name and leave commitments/todos/people/decisions/current empty for those parts. Their colleagues are not the owner's contacts; their follow-ups are not the owner's tasks.
- commitments/todos/people/decisions: only what the owner themselves said or agreed to, or was clearly asked to do, about their own life and work. Skip promises other people made to them, and anything from media, ads, or background audio.
- commitments: a promise THE OWNER made to a named person about work, money, health, the house or a real errand (text: "send Jordan the packet"). NEVER household small talk with a partner or child (meals, waffles, bedtime stories, games, holiday surprises, "I'll be there by 5", "we'll text you from the train"), anything a child or someone else promised (a child telling someone they'll be gentle), or a promise with no clear person on the other end.
- decisions: only when a choice was actually made, by the owner or with them, between real options, and "chose" says what was picked. Something that merely happened, was discussed or is being considered is NOT a decision, and neither is anything said in a video, show or podcast. And only a choice that changes their plans, money, work, health, home or family logistics beyond today (a budget, a school, a vendor, a schedule, a repair, a purchase). NEVER what to eat or order, what to watch or play, a craft, a toy, clothes, bedtime or screen-time moments, or a child's choice. Most conversations have zero decisions.
- current: what is true now and will still matter next week, as said by someone who knows, about the owner, their family or people they deal with: a diagnosis or test result and what the clinician said to do (kind diagnosis or result), someone's job or role (role), a plan with a time or place (plan), where something or someone is (place), a standing arrangement like who does pickup on which day or which vendor handles what (arrangement). Say who and what by name so it reads on its own a month from now. NEVER an event that is over and changed nothing, an opinion, small talk, or anything from media. Most conversations have none.
- media: true only when nearly the whole recording is a show, movie, video, podcast, ad or other background audio and the owner adds nothing of their own. Then nothing from it is theirs: "watched" is the only section that can have anything. A line of dialogue that sounds like an order ("lock down the yard") is the show, not a to-do.
- whose job (todos, "who"): always say. When someone else describes what THEY will do, or the owner gives advice in a call ("you should talk to your investors"), that is their to-do, not the owner's: on an advice or mentoring call, the other person's next steps are theirs.
- watched: the one exception for media. NEVER for a meeting, call, training, onboarding or all-hands the owner was part of: that's their work, not media. When the audio is something USEFUL the owner watched or listened to (a tutorial, how-to, product or film review, product demo, talk, interview, lecture, news analysis), add one item per piece with 2-6 concrete takeaways they could want to look up later. NEVER for TV shows, movies, dramas, sketches, comedy, music or ads: skip those entirely.
- todos (in a voice note, see above, the bar is lower): ONLY when the owner explicitly commits to or asks for a reminder about a real errand or piece of work ("remind me to…", "I need to call…", "I'll send the deck Friday"), or a colleague, manager or organizer assigns them something at work ("fill out the conflict-of-interest form", "upload your I-9 by Friday", "send me a recap every Friday"). In an orientation or meeting, what attendees are told to do (forms, uploads, invites to accept, trainings) is the owner's to-do too. A promise they make to deliver something ("I'll put together the phase-two plan", "I'll check the backend") is BOTH a commitment and a todo. Calendar changes they agree to ("block Thursdays at 4:30") are todos. Real household plans count too: an errand or project at home that the owner says they'll do, that their partner asks them to do, or that they agree the owner will handle ("I'll call the cleaners", "can you set up the room for my parents?", "book their flights"), dated when a day was said. Not ones the partner says they'll do themselves. NEVER from an argument or a talk about feelings or trust. NEVER household moment-to-moment instructions or chores said in passing (shower, floss, laundry, "get it over there", "put that back"), things said to or about a child, or things someone else will do. Resolve relative dates against today (${today}); no date → null. If in doubt, leave it out: most conversations have zero todos.
- people: real names only, people the owner actually knows or dealt with; in a meeting, at most the 6 who mattered most to them (who they spoke with, who assigned or owns their follow-ups). Skip ${first} themselves, names Omi clearly mangled, celebrities, athletes, characters, and anyone only heard on TV, radio, podcasts or video.
- talk: ALWAYS include it. real = the owner themselves was talking with people who were there or on a call (false for media, background audio, or a recording that is mostly someone else, like a partner's work call). setting = work (clients, colleagues, prospects, business), family (partner, kids, relatives), social (friends, neighbors), or other. with = first names; for family use the names in the household list above (Omi often mishears them).
- Omit any other empty section. If nothing durable happened (small talk, a show or movie playing), reply with only "talk".
${onList.length ? `- Already on the owner's task list (never add these again, even reworded):\n${onList.map((t) => `  - ${t}`).join('\n')}\n` : ''}
TRANSCRIPT:
${transcript.slice(0, TRANSCRIPT_CHARS + 200)}`;
}

const CURRENT_KINDS = new Set(['diagnosis', 'result', 'role', 'plan', 'place', 'arrangement']);
const PLAN_KEEP_DAYS = 60;

/**
 * Save what one conversation said. `history` (the backfill): facts only, dated when said, no tasks.
 * Returns counts.
 */
export function writeBack(extracted: OmiExtract, card: OmiCard, o: { history?: boolean } = {}): { facts: number; tasks: number; people: number } {
  // A show or a video playing: only its useful notes survive, whatever the reader pulled from it.
  const parsed: OmiExtract = extracted.talk?.media === true ? { watched: extracted.watched, talk: extracted.talk } : extracted;
  const ref = `omi:${card.id}`;
  const at = card.when || new Date(deps.now()).toISOString();
  const out = { facts: 0, tasks: 0, people: 0 };
  const q = dbh as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
  // People first, so each fact can link to who was really in this conversation.
  const inRoom = new Set<number>();
  const me = new Set([getOwnerNames()].flat());
  for (const p of (parsed.people ?? []).slice(0, 8)) {
    if (!p.name?.trim() || me.has(p.name.trim().toLowerCase()) || isOwnerSubject(p.name)) continue; // never a contact for themselves
    if (notAPersonReason({ name: p.name })) continue; // "Unknown restaurant staff", "unknown male acquaintance"
    const personId = personIdFor(p.name);
    if (!personId) continue;
    inRoom.add(personId);
    if (o.history && q.prepare('SELECT 1 FROM interactions WHERE person_id = ? AND ref = ?').get(personId, ref)) continue;
    addInteraction({ person_id: personId, channel: 'in-person', summary: (p.note || card.title).slice(0, 200), ref, occurred_at: at });
    out.people++;
  }
  for (const n of parsed.talk?.with ?? []) { const id = linkPerson(n); if (id) inRoom.add(id); }
  // A promise that's also a to-do lives on the list as the task, so it isn't kept twice; small talk and
  // other people's promises aren't the owner's.
  const heardTodos = (parsed.todos ?? []).map((t) => t.title ?? '');
  const listed = onOwnersList();
  for (const c of parsed.commitments ?? []) {
    if (!c.text?.trim()) continue;
    if (o.history && priorPromises(ref).some((h) => sameThing(h, c.text))) continue;
    if (notARealCommitment({ counterpart: c.counterpart, text: c.text }) || heardTodos.some((t) => sameThing(c.text, t, 0.6, true)) || listed.some((t) => sameThing(c.text, t))) continue;
    saveFact({ subject: (c.counterpart || 'omi').trim() || 'omi', predicate: 'promised', object: c.text.trim(), fact_type: 'commitment', source: 'omi', source_ref: ref, sensitive: true, person_id: linkPerson(c.counterpart, inRoom) });
    out.facts++;
  }
  for (const d of parsed.decisions ?? []) {
    if (!d.text?.trim() || !d.chose?.trim() || isTrivialDecision(d.subject ?? '', d.text)) continue; // a snack, a craft, things that only happened
    saveFact({ subject: (d.subject || 'omi').trim() || 'omi', predicate: 'decided', object: d.text.trim(), fact_type: 'decision', source: 'omi', source_ref: ref, sensitive: true, person_id: linkPerson(d.person || d.subject, inRoom) });
    out.facts++;
  }
  for (const c of parsed.current ?? []) {
    const kind = c.kind?.trim().toLowerCase() ?? '';
    const about = (c.about || c.person || '').trim();
    if (!about || !CURRENT_KINDS.has(kind) || (c.text?.trim().length ?? 0) < 8) continue;
    const had = q.prepare("SELECT object FROM facts WHERE active = 1 AND fact_type = 'current' AND subject = ? COLLATE NOCASE AND predicate = ?").all(about.toLowerCase(), kind) as Array<{ object: string }>;
    if (had.some((h) => sameThing(h.object, c.text))) continue;
    const until = c.until && /^\d{4}-\d{2}-\d{2}$/.test(c.until) ? c.until : kind === 'plan' ? ymd((o.history ? Date.parse(at) || deps.now() : deps.now()) + PLAN_KEEP_DAYS * 86_400_000) : undefined;
    if (until && o.history && until < ymd(deps.now())) continue; // a plan from back then that has run its course
    saveFact({ subject: about, predicate: kind, object: c.text.trim(), fact_type: 'current', source: 'omi', source_ref: ref, sensitive: true, valid_until: until, person_id: linkPerson(c.person || c.about, inRoom) });
    out.facts++;
  }
  for (const oth of parsed.others ?? []) {
    if (!oth.person?.trim() || !oth.text?.trim()) continue;
    saveFact({ subject: fullName(oth.person), predicate: 'said (recorded)', object: oth.text.trim(), fact_type: 'fact', source: 'omi', source_ref: ref, sensitive: true, person_id: linkPerson(oth.person, inRoom) });
    out.facts++;
  }
  // A real work conversation isn't media (work meetings were once saved as public "watched" notes).
  const workTalk = parsed.talk?.real === true && parsed.talk.setting === 'work';
  for (const w of workTalk ? [] : parsed.watched ?? []) {
    const points = (w.takeaways ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 6);
    if (!w.topic?.trim() || !points.length) continue;
    // Not personal, so not sensitive: "what was that 3D printing video?" should find it.
    saveFact({ subject: w.topic.trim().toLowerCase(), predicate: `watched: ${(w.source || card.title).trim().slice(0, 120)}`, object: points.join('; '), fact_type: 'reference', source: 'omi-media', source_ref: ref, sensitive: false });
    out.facts++;
  }
  // History is context, not work: old to-dos would refill a list the owner just cleaned.
  if (o.history) return out;
  for (const t of parsed.todos ?? []) {
    if (!t.title?.trim()) continue;
    if (someoneElsesTodo(t.who)) { log(`${card.id} to-do "${t.title.slice(0, 60)}": ${t.who}'s, not the owner's`); continue; }
    if (similarOpenTask(t.title)) continue; // heard again in another recording: already on the list
    const due = t.due && /^\d{4}-\d{2}-\d{2}$/.test(t.due) ? t.due : undefined;
    const id = createTask({ title: t.title.trim(), group_id: 'admin', assignee: 'owner', due_date: due, source: 'omi', source_ref: ref, sync_to_google: true, notes: `From a conversation Omi recorded: ${card.title}` });
    const task = getTaskById(id);
    if (task) deps.pushTask(task).catch((err) => log(`google task push failed: ${err}`));
    out.tasks++;
  }
  return out;
}

interface Print { id: string; at: number; fp: string[]; start?: number; end?: number; words?: number }
function recentPrints(now: number): Print[] {
  try { return (JSON.parse(getMemory(MEM_GROUP, PRINTS_KEY) ?? '[]') as Print[]).filter((p) => now - p.at < 3 * 86_400_000); } catch { return []; }
}

const mem = <T>(key: string, fallback: T): T => { try { return JSON.parse(getMemory(MEM_GROUP, key) ?? '') as T; } catch { return fallback; } };
const ms = (iso?: string) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : undefined; };

/**
 * The same audio recorded twice: most of the words match AND the recordings overlap in
 * time. Words alone matched a bedtime story to the next night's (the same story) and a
 * 53-minute meeting to a fragment of itself, and both real conversations were dropped.
 */
export function sameRecording(a: Print, b: Print): boolean {
  if (overlap(a.fp, b.fp) < 0.5) return false;
  if (a.start != null && a.end != null && b.start != null && b.end != null) {
    const slack = 10 * 60_000;
    if (a.start > b.end + slack || b.start > a.end + slack) return false;
  }
  // A much fuller copy (the whole meeting, not the first fragment of it) is read anyway.
  if (a.words && b.words && a.words > b.words * 1.5) return false;
  return true;
}

/** Omi's own to-do list, by conversation, as hints for the one extractor. */
async function omiTodosByConversation(now: number): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    const since = new Date(now - (WINDOW_DAYS + 1) * 86_400_000).toISOString().replace('Z', '+00:00');
    const text = await deps.call('get_action_items', { updated_since: since, limit: 500 });
    const data = JSON.parse(text) as { action_items?: unknown[] } | unknown[];
    const items = (Array.isArray(data) ? data : data.action_items ?? []) as Array<Record<string, unknown>>;
    for (const it of items) {
      const id = str(it.conversation_id);
      const d = str(it.description).trim();
      if (!id || !d) continue;
      out.set(id, [...(out.get(id) ?? []), d]);
    }
  } catch (err) { log(`omi to-do hints unavailable: ${err instanceof Error ? err.message : err}`); }
  return out;
}

function overviewOf(raw: string): string {
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    const o = (d.conversation ?? d) as Record<string, unknown>;
    return str((o.structured as Record<string, unknown> | undefined)?.overview) || str(o.overview);
  } catch { return ''; }
}

/** Results of several transcript parts as one, without repeating the same item. */
function mergeExtracts(list: OmiExtract[]): OmiExtract {
  const out: OmiExtract = {};
  const keyed = <T>(items: T[], key: (t: T) => string) => { const seen = new Set<string>(); return items.filter((t) => { const k = key(t).toLowerCase().replace(/\W+/g, ' ').trim(); if (!k || seen.has(k)) return false; seen.add(k); return true; }); };
  const all = <K extends keyof OmiExtract>(k: K) => list.flatMap((e) => (e[k] ?? []) as never[]);
  out.commitments = keyed(all('commitments') as NonNullable<OmiExtract['commitments']>, (c) => c.text ?? '');
  out.todos = keyed(all('todos') as NonNullable<OmiExtract['todos']>, (t) => t.title ?? '');
  out.people = keyed(all('people') as NonNullable<OmiExtract['people']>, (p) => p.name ?? '');
  out.decisions = keyed(all('decisions') as NonNullable<OmiExtract['decisions']>, (d) => d.text ?? '');
  out.current = keyed(all('current') as NonNullable<OmiExtract['current']>, (c) => c.text ?? '');
  out.others = keyed(all('others') as NonNullable<OmiExtract['others']>, (o) => `${o.person} ${o.text}`);
  out.watched = keyed(all('watched') as NonNullable<OmiExtract['watched']>, (w) => w.topic ?? '');
  const talks = list.map((e) => e.talk).filter(Boolean) as NonNullable<OmiExtract['talk']>[];
  if (talks.length) out.talk = { ...(talks.find((t) => t.real) ?? talks[0]), with: [...new Set(talks.flatMap((t) => t.with ?? []))], media: talks.length === list.length && talks.every((t) => t.media === true) };
  return out;
}

/**
 * Read one conversation's transcript (in parts when it's long) and merge what the model
 * found. Writes nothing. Null when the model's reply couldn't be read (retry later).
 */
export async function extractSegments(card: OmiCard, segs: Segment[], raw: string, o: { today: string; onList: string[]; omiTodos?: string[]; continued?: boolean; voiceNote?: boolean }): Promise<{ parsed: OmiExtract; parts: number } | null> {
  const parts = transcriptParts(segs, TRANSCRIPT_CHARS);
  const extras = { overview: overviewOf(raw), omiTodos: o.omiTodos ?? [], continued: o.continued, voiceNote: o.voiceNote ?? segs.reduce((n, x) => n + wordCount(x.text), 0) < VOICE_NOTE_WORDS };
  const results: OmiExtract[] = [];
  for (let i = 0; i < parts.length; i++) {
    const reply = await deps.extract(extractPrompt(card, parts[i], o.today, o.onList, { ...extras, part: { n: i + 1, of: parts.length } }));
    const json = extractFirstJson(reply, '{', '}');
    if (!json) { log(`${card.id}: no JSON from the extractor; will retry next pass`); return null; }
    try { results.push(JSON.parse(json) as OmiExtract); } catch { log(`${card.id}: unreadable JSON; will retry next pass`); return null; }
  }
  return { parsed: mergeExtracts(results), parts: parts.length };
}

const priorPromises = (ref: string): string[] => ((dbh as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } }).prepare("SELECT object FROM facts WHERE fact_type = 'commitment' AND source = 'omi' AND source_ref = ?").all(ref) as Array<{ object: string }>).map((r) => r.object);

export interface BackfillReport { cards: number; toRead: number; read: number; skipped: number; facts: number; people: number; replaced: number; failed: number; spentUsd: number; stopped: string | null }
const BACKFILL_DONE = 'backfill_done';
const BACKFILL_OLD = 'backfill_replaced';
const BACKFILL_CARDS = 'backfill_list';

/**
 * One pass over Omi's history with today's rules. Facts dated when they were said, no tasks. What
 * an older reader kept from a conversation it re-reads (guesses only, never promises) is switched
 * off, with the ids kept in memory omi/backfill_replaced to undo. Listed a week at a time and saved
 * as it goes (the listing alone can hit Omi's rate limit), so a rerun picks up where it stopped.
 * `since` (YYYY-MM-DD) is the first week to list.
 */
export async function backfillHistory(o: { dryRun?: boolean; limit?: number; maxUsd?: number; since?: string } = {}): Promise<BackfillReport> {
  const q = dbh as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => unknown } };
  const now = deps.now();
  const saved = mem<{ next?: number; cards?: OmiCard[] }>(BACKFILL_CARDS, {});
  const cards = new Map<string, OmiCard>((saved.cards ?? []).map((c) => [c.id, c]));
  const firstWeek = Date.parse(`${o.since ?? ymd(now - 90 * 86_400_000)}T12:00:00Z`);
  const lastListed = Number(saved.next ?? firstWeek);
  for (let from = lastListed; from < now; from += 7 * 86_400_000) {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const text = await deps.call('get_conversations', { start_date: ymd(from), end_date: ymd(Math.min(from + 6 * 86_400_000, now)), limit: 50, ...(cursor ? { cursor } : {}) });
      for (const c of parseCards(text)) if (!c.discarded) cards.set(c.id, c);
      try { cursor = (JSON.parse(text) as { next_cursor?: string }).next_cursor || undefined; } catch { cursor = undefined; }
      if (!cursor) break;
    }
    setMemory(MEM_GROUP, BACKFILL_CARDS, JSON.stringify({ next: from + 7 * 86_400_000, cards: [...cards.values()] }));
  }
  const done = new Set(mem<string[]>(BACKFILL_DONE, []));
  const todo = [...cards.values()].filter((c) => !done.has(c.id) && Date.parse(c.when) < now - 86_400_000).sort((a, b) => a.when.localeCompare(b.when));
  const report: BackfillReport = { cards: cards.size, toRead: todo.length, read: 0, skipped: 0, facts: 0, people: 0, replaced: 0, failed: 0, spentUsd: 0, stopped: null };
  if (o.dryRun) return report;
  const startedAt = new Date(now).toISOString().slice(0, 19).replace('T', ' ');
  const spent = () => Number((q.prepare("SELECT coalesce(sum(cost_micros), 0) AS c FROM llm_usage WHERE caller = 'omi-backfill' AND created_at >= ?").get(startedAt) as { c: number }).c) / 1_000_000;
  const replaced = mem<number[]>(BACKFILL_OLD, []);
  const onList = onOwnersList();
  const finish = (id: string) => { done.add(id); setMemory(MEM_GROUP, BACKFILL_DONE, JSON.stringify([...done])); };
  for (const card of todo.slice(0, o.limit ?? todo.length)) {
    report.spentUsd = spent();
    if (report.spentUsd >= (o.maxUsd ?? 5)) { report.stopped = 'budget'; break; }
    try {
      const raw = await readConversation(card.id);
      const segs = dedupeSegments(parseSegments(raw));
      if (segs.reduce((n, x) => n + wordCount(x.text), 0) < MIN_WORDS) { report.skipped++; finish(card.id); continue; }
      const got = await extractSegments(card, segs, raw, { today: localYmd(Date.parse(card.when) || now), onList });
      if (!got) { report.failed++; continue; }
      const ref = `omi:${card.id}`;
      const old = (q.prepare("SELECT id, source FROM facts WHERE active = 1 AND source = 'omi' AND source_ref = ? AND fact_type <> 'commitment'").all(ref) as Array<{ id: number; source: string }>).filter((f) => isGuess(f)).map((f) => f.id);
      const off = q.prepare("UPDATE facts SET active = 0, superseded_at = datetime('now') WHERE id = ?");
      for (const id of old) off.run(id);
      const before = (q.prepare('SELECT coalesce(max(id), 0) AS m FROM facts').get() as { m: number }).m;
      let wrote;
      try { wrote = writeBack(got.parsed, card, { history: true }); }
      catch (err) { const on = q.prepare('UPDATE facts SET active = 1, superseded_at = NULL WHERE id = ?'); for (const id of old) on.run(id); throw err; }
      const when = new Date(Date.parse(card.when) || now).toISOString().slice(0, 19).replace('T', ' ');
      q.prepare('UPDATE facts SET created_at = ?, updated_at = ? WHERE id > ? AND source_ref = ?').run(when, when, before, ref);
      if (got.parsed.talk?.media !== true) { try { (await import('./memory/episodes.js')).recordOmi(card, segs, segs.reduce((m, x) => Math.max(m, x.end), 0)); } catch { /* the record is best effort */ } }
      replaced.push(...old);
      setMemory(MEM_GROUP, BACKFILL_OLD, JSON.stringify(replaced));
      report.read++; report.facts += wrote.facts; report.people += wrote.people; report.replaced += old.length;
      finish(card.id);
      await new Promise((r) => setTimeout(r, Number(process.env.OMI_BACKFILL_PACE_MS ?? 2000)));
    } catch (err) {
      if (err instanceof OmiBusyError || isRateLimit(err)) { report.stopped = 'omi_busy'; break; }
      report.failed++;
      log(`backfill ${card.id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  report.spentUsd = spent();
  return report;
}

/** What the assistant would keep from these conversations, re-read with today's rules; `apply` writes it. */
export async function rereadConversations(ids: string[], apply: boolean): Promise<Array<{ id: string; title: string; when: string; card?: OmiCard; upTo?: number; parsed?: OmiExtract; note?: string; wrote?: { facts: number; tasks: number; people: number } }>> {
  const now = deps.now();
  const cards = new Map<string, OmiCard>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const text = await deps.call('get_conversations', { start_date: ymd(now - 10 * 86_400_000), end_date: ymd(now + 86_400_000), limit: 50, ...(cursor ? { cursor } : {}) });
    for (const c of parseCards(text)) cards.set(c.id, c);
    try { cursor = (JSON.parse(text) as { next_cursor?: string }).next_cursor || undefined; } catch { cursor = undefined; }
    if (!cursor) break;
  }
  const hints = await omiTodosByConversation(now);
  const onList = onOwnersList();
  const readEnds = mem<Record<string, { end: string; upTo: number }>>(READ_KEY, {});
  const out: Awaited<ReturnType<typeof rereadConversations>> = [];
  for (const id of ids) {
    const card = cards.get(id) ?? [...cards.values()].find((c) => c.id.startsWith(id));
    if (!card) { out.push({ id, title: '?', when: '', note: 'not in Omi any more' }); continue; }
    const raw = await readConversation(card.id);
    const segs = dedupeSegments(parseSegments(raw));
    if (!segs.length) { out.push({ id: card.id, title: card.title, when: card.when, note: 'still no transcript' }); continue; }
    const got = await extractSegments(card, segs, raw, { today: localYmd(Date.parse(card.when) || now), onList, omiTodos: hints.get(card.id) ?? [] });
    if (!got) { out.push({ id: card.id, title: card.title, when: card.when, note: 'the model reply was unreadable' }); continue; }
    const row: (typeof out)[number] = { id: card.id, title: card.title, when: card.when, card, upTo: segs.reduce((m, x) => Math.max(m, x.end), 0), parsed: got.parsed };
    if (apply) {
      row.wrote = writeBack(got.parsed, card);
      markSeen([card.id]);
      readEnds[card.id] = { end: card.end ?? card.when, upTo: segs.reduce((m, x) => Math.max(m, x.end), 0) };
    }
    out.push(row);
  }
  if (apply) setMemory(MEM_GROUP, READ_KEY, JSON.stringify(Object.fromEntries(Object.entries(readEnds).slice(-300))));
  return out;
}

/** Write a reviewed re-read (from rereadConversations, possibly trimmed) exactly as approved. */
export function applyReread(rows: Array<{ card: OmiCard; parsed: OmiExtract; upTo?: number }>): Array<{ id: string; wrote: { facts: number; tasks: number; people: number } }> {
  const readEnds = mem<Record<string, { end: string; upTo: number }>>(READ_KEY, {});
  const out = rows.map((r) => {
    const wrote = writeBack(r.parsed, r.card);
    markSeen([r.card.id]);
    readEnds[r.card.id] = { end: r.card.end ?? r.card.when, upTo: r.upTo ?? 0 };
    return { id: r.card.id, wrote };
  });
  setMemory(MEM_GROUP, READ_KEY, JSON.stringify(Object.fromEntries(Object.entries(readEnds).slice(-300))));
  return out;
}

/** One pass. Returns how many conversations were read. */
export async function omiSyncTick(): Promise<number> {
  // Attributed so its cost shows as omi-sync, not "unknown".
  return withLlmContext({ caller: 'omi-sync', lane: 'ambient' }, () => syncPass());
}

async function syncPass(): Promise<number> {
  const now = deps.now();
  const cards: OmiCard[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const text = await deps.call('get_conversations', { start_date: ymd(now - WINDOW_DAYS * 86_400_000), end_date: ymd(now + 86_400_000), limit: 50, ...(cursor ? { cursor } : {}) });
    cards.push(...parseCards(text));
    try { cursor = (JSON.parse(text) as { next_cursor?: string }).next_cursor || undefined; } catch { cursor = undefined; }
    if (!cursor) break;
  }
  const seen = new Set(seenIds());
  const readEnds = mem<Record<string, { end: string; upTo: number }>>(READ_KEY, {});
  // Read before and recorded more since (Omi merged in the rest): read the new part.
  const grown = (c: OmiCard) => {
    const was = readEnds[c.id];
    const end = ms(c.end);
    const before = ms(was?.end);
    return !!was && end != null && before != null && end - before > GROWN_MS && now - end < 86_400_000;
  };
  const fresh = cards.filter((c) => !seen.has(c.id) || grown(c));
  const awaiting = Object.fromEntries(Object.entries(mem<Record<string, number | Waiting>>(AWAIT_KEY, {})).map(([id, v]) => [id, typeof v === 'number' ? { first: v, tries: 0, next: 0 } : v])) as Record<string, Waiting>;
  // Past the listing window a stuck one is still known by id, so it gets its tries instead of vanishing.
  const inView = new Set(cards.map((c) => c.id));
  const outOfView: OmiCard[] = Object.entries(awaiting).filter(([id]) => !inView.has(id) && !seen.has(id)).map(([id, w]) => ({ id, title: w.title ?? 'a conversation', when: w.when ?? '', discarded: false, start: w.start, end: w.end }));
  const saveAwaiting = () => setMemory(MEM_GROUP, AWAIT_KEY, JSON.stringify(Object.fromEntries(Object.entries(awaiting).filter(([id]) => !seen.has(id)).slice(-300))));
  if (!fresh.length && !outOfView.length) return 0;
  const skip = fresh.filter((c) => c.discarded).map((c) => c.id);
  if (skip.length) markSeen(skip);
  const settleMs = SETTLE_MIN() * 60_000;
  const settled = (c: OmiCard) => {
    const t = Date.parse(c.end || c.start || '');
    return !Number.isFinite(t) || now - t >= settleMs;
  };
  // Real conversations first, newest first. Ones still waiting on a transcript get what's left, when their retry is due.
  const newest = (a: OmiCard, b: OmiCard) => (ms(b.start) ?? ms(b.when) ?? 0) - (ms(a.start) ?? ms(a.when) ?? 0);
  const ready = [...fresh.filter((c) => !c.discarded && settled(c)), ...outOfView].filter((c) => (awaiting[c.id]?.next ?? 0) <= now);
  const queue = [...ready.filter((c) => !awaiting[c.id]).sort(newest), ...ready.filter((c) => awaiting[c.id]).sort((a, b) => awaiting[a.id].next - awaiting[b.id].next)];
  if (!queue.length) return 0;
  const hints = await omiTodosByConversation(now);
  await refreshOmiProfileNames(now);

  // Read them all first: tiny fragments are dropped, and the same audio recorded twice
  // (phone + desktop) is read once, from the cleaner copy.
  const got: Array<{ card: OmiCard; raw: string; segs: Segment[]; rawSegs: Segment[]; fp: string[]; q: number; words: number; upTo: number }> = [];
  // At most OMI_MAX_READS_PER_PASS (12) reads a pass, and a busy Omi ends the reading, not the pass:
  // a pass that read everything before saving anything lost it all to one 429, and the backlog only grew.
  const maxReads = parseNumEnv('OMI_MAX_READS_PER_PASS', 12);
  let reads = 0;
  for (const listed of queue) {
    if (reads >= maxReads) { log(`read ${reads} this pass; ${queue.length - reads} wait for the next`); break; }
    let card = listed;
    let raw = '';
    try {
      reads++;
      raw = await readConversation(card.id);
    } catch (err) {
      if (err instanceof OmiError) log(`${card.id}: ${err.message}`); // gone from Omi: a failed try, not a failed pass
      else if (err instanceof OmiBusyError && got.length) {
        log(`Omi is busy until ${new Date(err.until).toISOString()}; keeping the ${got.length} already read`);
        break;
      } else { saveAwaiting(); throw err; }
    }
    const rawSegs = parseSegments(raw);
    const all = dedupeSegments(rawSegs);
    if (!all.length) {
      // No transcript yet: Omi is still processing it. Never mark it read on an empty reply.
      const was = awaiting[card.id];
      const first = was?.first ?? now;
      const tries = (was?.tries ?? 0) + 1;
      if (tries >= AWAIT_MAX_TRIES() || now - first >= AWAIT_MAX_MS) {
        markSeen([card.id]);
        delete awaiting[card.id];
        log(`${card.id} "${card.title}": gave up, no transcript after ${tries} tries`);
      } else {
        if (!was) log(`${card.id} "${card.title}": no transcript yet; will retry`);
        awaiting[card.id] = { first, tries, next: now + retryGap(tries), title: card.title, when: card.when, start: card.start, end: card.end };
      }
      continue;
    }
    delete awaiting[card.id];
    // A stuck one from before kept only its id: its own reply has the details.
    if (!card.when) card = { ...(cardFromReply(card.id, raw) ?? card), discarded: false };
    const was = seen.has(card.id) ? readEnds[card.id] : undefined;
    const segs = was ? all.filter((x) => x.start >= was.upTo - 30) : all;
    const upTo = all.reduce((m, x) => Math.max(m, x.end), 0);
    const words = segs.reduce((n, x) => n + wordCount(x.text), 0);
    if (!was && words < MIN_WORDS && !TODO_CUE.test(`${card.title} ${segs.map((x) => x.text).join(' ')}`)) {
      markSeen([card.id]);
      log(`${card.id} "${card.title}": skipped, only ${words} words`);
      continue;
    }
    if (was && words < MIN_WORDS) {
      readEnds[card.id] = { end: card.end ?? was.end, upTo };
      continue;
    }
    got.push({ card, raw, segs, rawSegs, fp: fingerprint(rawSegs), q: recordingQuality(rawSegs), words: all.reduce((n, x) => n + wordCount(x.text), 0), upTo });
  }
  saveAwaiting();
  got.sort((a, b) => b.q - a.q);
  const prints = recentPrints(now);
  const onList = onOwnersList();
  let read = 0;
  for (const g of got) {
    const continued = seen.has(g.card.id);
    const mine: Print = { id: g.card.id, at: now, fp: g.fp, start: ms(g.card.start), end: ms(g.card.end), words: g.words };
    const dup = continued ? undefined : prints.find((p) => p.id !== g.card.id && sameRecording(mine, p));
    if (dup) {
      markSeen([g.card.id]);
      log(`${g.card.id} "${g.card.title}": skipped, same recording as ${dup.id}`);
      continue;
    }
    const today = localYmd(Math.min(now, ms(g.card.when) ?? now));
    const out = await extractSegments(g.card, g.segs, g.raw, { today, onList, omiTodos: continued ? [] : hints.get(g.card.id) ?? [], continued, voiceNote: !continued && g.words < VOICE_NOTE_WORDS });
    if (!out) continue;
    const { parsed, parts } = out;
    const counts = writeBack(parsed, g.card);
    // The conversation goes into the record too, so recall can find it (never a show or a video).
    if (parsed.talk?.media !== true) { try { (await import('./memory/episodes.js')).recordOmi(g.card, g.segs, g.upTo); } catch (err) { log(`${g.card.id}: record failed: ${err instanceof Error ? err.message : err}`); } }
    markSeen([g.card.id]);
    readEnds[g.card.id] = { end: g.card.end ?? g.card.when, upTo: g.upTo };
    if (g.fp.length && !continued) prints.push(mine);
    read++;
    log(`${g.card.id} "${g.card.title}": ${JSON.stringify(counts)}${parsed.talk?.real ? ` talk:${parsed.talk.setting ?? '?'}` : ''}${parts > 1 ? ` (${parts} parts)` : ''}${continued ? ' (the new part)' : ''}`);
    if (!continued) {
      // The speaking coach counts what was really said, repeats and all.
      try { await recordConversation(g.card, g.rawSegs, parsed.talk); } catch (err) { log(`${g.card.id}: speaking review failed: ${err instanceof Error ? err.message : err}`); }
    }
  }
  setMemory(MEM_GROUP, READ_KEY, JSON.stringify(Object.fromEntries(Object.entries(readEnds).slice(-300))));
  setMemory(MEM_GROUP, PRINTS_KEY, JSON.stringify(prints.slice(-150)));
  setMemory(MEM_GROUP, 'omi-sync_last_tick', new Date(now).toISOString());
  return read;
}

let running = false;
export function startOmiSync(): void {
  if (!parseBoolEnv('OMI_SYNC_ENABLED', true) || !process.env.OMI_MCP_KEY?.trim()) {
    console.log('[omi-sync] off (set OMI_MCP_KEY to enable)');
    return;
  }
  const everyMs = parseNumEnv('OMI_SYNC_INTERVAL_MIN', 15) * 60_000;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await omiSyncTick(); } catch (err) {
      // Busy: one line per busy period, not one per pass; the next pass after it picks up where this one stopped.
      if (err instanceof OmiBusyError) {
        if (getMemory(MEM_GROUP, 'busy_logged') !== String(err.until)) { log(`Omi is busy (rate limit) until ${new Date(err.until).toISOString()}; reading again then`); setMemory(MEM_GROUP, 'busy_logged', String(err.until)); }
      } else log(`tick failed: ${err instanceof Error ? err.message : err}`);
    } finally { running = false; }
  };
  setTimeout(tick, 60_000);
  setInterval(tick, everyMs);
  console.log(`[omi-sync] reading new Omi conversations every ${everyMs / 60_000} min`);
}
