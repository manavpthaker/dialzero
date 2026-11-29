// Who the owner actually books with, from the booking texts and emails the platforms send them (theCut, Booksy,
// Square, Vagaro, Fresha, StyleSeat, Zocdoc, OpenTable, Resy). Parsing: lib/booking-evidence.ts.
//
// Every visit found is kept in provider_visits (one row per provider per day, so a reminder and a confirmation for
// the same visit count once). From that:
//   - latestProvider(kind): the one they went to most recently for this kind wins over older ones, with the booking
//     link when there is one;
//   - dueFor(kind): their usual gap (the median between visits, from 3 or more), and whether they're due.
// Texts are read straight from imessage_log: incoming only, never a privacy-scoped (family) row, a GROUP_* chat or a
// group thread, never a message from one of the owner's own contacts. Email is one search per platform through the
// configured email source (src/email), at most once a day. Plain code, no model.

import db, { getMemory, setMemory, findPersonByPhone } from './db.js';
import { PLATFORMS, PLATFORM_WORDS, parseBookingMessage, medianGapDays, type Visit } from './lib/booking-evidence.js';
import type { EmailMessage } from './email/source.js';

const DAY = 86_400_000;
const GROUP = 'provider-evidence';
/** Kinds that recur on their own (a barber, a dentist); a restaurant is a choice each time. */
const NOT_RECURRING = new Set(['restaurant']);

export interface EvidenceDeps {
  /** Mail from one platform (null: email isn't connected). */
  searchEmail: (platformName: string, domain: string) => Promise<EmailMessage[] | null>;
  now: () => number;
}
const DEFAULTS: EvidenceDeps = {
  searchEmail: async (name) => {
    const { getEmailSource } = await import('./email/source.js');
    const src = await getEmailSource();
    if (!src) return null;
    return src.search(name, { newerThan: '400d', limit: 20 });
  },
  now: () => Date.now(),
};
let deps: EvidenceDeps = { ...DEFAULTS };
export function setEvidenceDeps(d: Partial<EvidenceDeps> | null): void { deps = d ? { ...deps, ...d } : { ...DEFAULTS }; }

let ready = false;
export function ensureProviderVisits(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS provider_visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, provider TEXT NOT NULL, provider_key TEXT NOT NULL,
    place TEXT, link TEXT, kind TEXT NOT NULL, at_ms INTEGER NOT NULL, day INTEGER NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0,
    source TEXT, source_ref TEXT, seen_at TEXT DEFAULT (datetime('now')),
    UNIQUE (platform, provider_key, day))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_provider_visits_kind ON provider_visits(kind, at_ms)');
  ready = true;
}

export const providerKey = (name: string) => name.toLowerCase().replace(/^dr\.? /, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** Keep one visit (a later cancellation of the same day wins; a link fills in when a later message has it). */
export function recordVisit(v: Visit, source: string, sourceRef: string): boolean {
  ensureProviderVisits();
  if (v.atMs == null) return false;
  const r = db.prepare(`INSERT INTO provider_visits (platform, provider, provider_key, place, link, kind, at_ms, day, cancelled, source, source_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (platform, provider_key, day) DO UPDATE SET
      link = COALESCE(excluded.link, provider_visits.link), place = COALESCE(excluded.place, provider_visits.place),
      cancelled = MAX(provider_visits.cancelled, excluded.cancelled), at_ms = excluded.at_ms`)
    .run(v.platform, v.provider, providerKey(v.provider), v.place ?? null, v.link ?? null, v.kind, v.atMs, Math.floor(v.atMs / DAY), v.cancelled ? 1 : 0, source, sourceRef);
  return r.changes > 0;
}

/** The chats a booking text never comes from: the configured group chats (GROUP_*). */
function groupChats(): Set<string> {
  return new Set(Object.entries(process.env).filter(([k, v]) => k.startsWith('GROUP_') && v?.trim()).map(([, v]) => v!.trim()));
}

/** New booking texts since the last look. Read-only on imessage_log. */
export function scanMessages(): number {
  ensureProviderVisits();
  let after = Number(getMemory(GROUP, 'imsg_cursor') ?? 0);
  let n = 0;
  let rows: Array<{ id: number; text: string | null; ts: string; sender: string; chat_id: string }>;
  try {
    rows = db.prepare(`SELECT id, text, ts, sender, chat_id FROM imessage_log WHERE id > ? AND direction = 'in' AND privacy_scope IS NULL
      AND (${PLATFORM_WORDS.map(() => 'lower(text) LIKE ?').join(' OR ')}) ORDER BY id LIMIT 2000`).all(after, ...PLATFORM_WORDS.map((w) => `%${w}%`)) as typeof rows;
  } catch { return 0; } // no imessage_log here
  const groups = groupChats();
  for (const r of rows) {
    after = Math.max(after, r.id);
    if (groups.has(r.chat_id) || /^chat\d/i.test(r.chat_id)) continue;
    // From a person the owner knows ("we booked a table on OpenTable"), not the platform: not their booking.
    if (/\d{7}/.test(r.sender) && findPersonByPhone(r.sender)) continue;
    const v = parseBookingMessage(r.text, Date.parse(r.ts), r.sender);
    if (v && recordVisit(v, 'imessage', `imessage:${r.id}`)) n++;
  }
  if (rows.length) setMemory(GROUP, 'imsg_cursor', String(after));
  return n;
}

/** Booking emails from the platforms, at most once a day (one search each). */
export async function scanEmail(force = false): Promise<number> {
  ensureProviderVisits();
  const nowMs = deps.now();
  const last = Number(getMemory(GROUP, 'email_scanned_at') ?? 0);
  if (!force && nowMs - last < DAY) return 0;
  let n = 0;
  for (const p of PLATFORMS) {
    let found: EmailMessage[] | null;
    try { found = await deps.searchEmail(p.name, p.domain); } catch { return n; } // the mailbox is down: try again on the next sweep
    if (found == null) return n; // email isn't connected
    for (const m of found) {
      const from = `${m.from} ${m.fromEmail ?? ''}`.toLowerCase();
      // Sent by the platform itself (not a newsletter that mentions it, not the owner's own mail).
      if (!p.re.test(from.replace(/\s+/g, '')) && !from.includes(`.${p.domain}`) && !from.includes(`@${p.domain}`)) continue;
      const ref = Date.parse(m.date);
      const v = parseBookingMessage(`${m.subject}\n${(m.body || m.snippet).slice(0, 4000)}`, Number.isFinite(ref) ? ref : nowMs, m.from);
      if (v && recordVisit(v, 'email', `email:${m.id}`)) n++;
    }
  }
  setMemory(GROUP, 'email_scanned_at', String(nowMs));
  return n;
}

interface VisitRow { platform: string; provider: string; provider_key: string; place: string | null; link: string | null; kind: string; at_ms: number; cancelled: number }
function visits(kind: string): VisitRow[] {
  ensureProviderVisits();
  return db.prepare('SELECT platform, provider, provider_key, place, link, kind, at_ms, cancelled FROM provider_visits WHERE kind = ? AND cancelled = 0 ORDER BY at_ms').all(kind) as VisitRow[];
}

export interface Latest {
  kind: string;
  platform: string;
  /** "Sam Lee" */
  provider: string;
  place?: string;
  link?: string;
  /** The last visit that's already happened (ms), and the next one booked, if any. */
  lastMs: number | null;
  nextMs: number | null;
  /** Past visits with this provider. */
  count: number;
  /** Every past visit of this kind (any provider), oldest first. */
  pastMs: number[];
  /** Past visits with this provider, oldest first. */
  mineMs: number[];
}

/** The provider the owner went to (or booked) most recently for this kind, in the last year. */
export function latestProvider(kind: string, nowMs = deps.now()): Latest | null {
  const all = visits(kind).filter((v) => v.at_ms > nowMs - 365 * DAY);
  if (!all.length) return null;
  const top = all[all.length - 1];
  const mine = all.filter((v) => v.platform === top.platform && v.provider_key === top.provider_key);
  const past = mine.filter((v) => v.at_ms <= nowMs);
  const next = mine.find((v) => v.at_ms > nowMs);
  const link = [...mine].reverse().find((v) => v.link)?.link ?? undefined;
  const place = [...mine].reverse().find((v) => v.place)?.place ?? undefined;
  return {
    kind, platform: top.platform, provider: top.provider, ...(place ? { place } : {}), ...(link ? { link } : {}),
    lastMs: past.at(-1)?.at_ms ?? null, nextMs: next?.at_ms ?? null, count: past.length,
    pastMs: all.filter((v) => v.at_ms <= nowMs).map((v) => v.at_ms),
    mineMs: past.map((v) => v.at_ms),
  };
}

export interface Due extends Latest { lastMs: number; gapDays: number; sinceDays: number }

/**
 * Due for this kind: 3 or more past visits with the latest provider, nothing booked ahead, and it's been at least
 * the usual gap since the last one (but not so long that they've clearly stopped: 4 gaps, at least 90 days).
 */
export function dueFor(kind: string, nowMs = deps.now()): Due | null {
  if (NOT_RECURRING.has(kind)) return null;
  const l = latestProvider(kind, nowMs);
  if (!l || l.nextMs || l.lastMs == null) return null;
  // The rhythm with this provider (a switch of providers isn't a gap; two unrelated visits aren't a rhythm).
  const gap = medianGapDays(l.mineMs);
  if (gap == null || gap < 7) return null;
  const since = (nowMs - l.lastMs) / DAY;
  if (since < gap || since > Math.max(4 * gap, 90)) return null;
  return { ...l, lastMs: l.lastMs, gapDays: gap, sinceDays: since };
}

/** Kinds with any visits on file (for the rhythm check). */
export function knownKinds(): string[] {
  ensureProviderVisits();
  return (db.prepare('SELECT DISTINCT kind FROM provider_visits WHERE cancelled = 0').all() as Array<{ kind: string }>).map((r) => r.kind);
}
