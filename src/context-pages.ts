// One page per person and per area of the owner's life: facts were thousands of loose lines, found only if a
// search happened to match the words. A page holds what is true Now (with promises both ways and what's next)
// apart from History, and every line names its source.
//
// This file is the read side: the store, finding a page by any name, rendering it, and the moments it
// appears in. It imports only db.ts and the areas so anything can use it without a cycle. The builder is
// context-pages-build.ts.
//
// WHERE PAGES MAY GO: what Omi heard is on them, so they reach only the owner's own chat with the assistant
// (context-resolver.ts#isOwnerOwnChat). The proposed profile reaches further, so it reads only `broadLines`:
// lines with nothing heard behind them. `forget` (src/memory/forget.ts) deletes a page by its title.

import db from './db.js';
import { getOwner } from './config.js';
import { areas } from './lib/context-areas.js';

/** One line on a page. `src` is where it came from: fact:12, task:4, contact:9, email:3, text:88, call:5, errand:2. */
export interface PageLine { t: string; src: string[]; d?: string; heard?: boolean; /** Written by the model (kept when only the row-driven lines refresh). */ ai?: boolean }

export interface PageNow {
  current: PageLine[];
  /** The owner owes them. */
  iOwe: PageLine[];
  /** They owe the owner. */
  theyOwe: PageLine[];
  /** A promise with no answer on whether it happened: neither open nor done. */
  unknown: PageLine[];
  next: PageLine[];
  last: PageLine[];
}

export interface Page {
  key: string;
  kind: 'person' | 'area';
  person_id: number | null;
  title: string;
  who: string | null;
  now: PageNow;
  history: PageLine[];
  inputs_hash: string | null;
  /** ok: fully built. partial: built without the model (budget ran out or the call failed); retried next night. */
  status: 'ok' | 'partial';
  built_at: string;
}

interface Row { key: string; kind: 'person' | 'area'; person_id: number | null; title: string; who: string | null; now_json: string; history_json: string; inputs_hash: string | null; status: 'ok' | 'partial'; built_at: string }

db.exec(`CREATE TABLE IF NOT EXISTS context_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  person_id INTEGER,
  title TEXT NOT NULL,
  who TEXT,
  now_json TEXT NOT NULL,
  history_json TEXT NOT NULL,
  inputs_hash TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  model TEXT,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  built_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS context_page_aliases (
  alias TEXT NOT NULL,
  page_key TEXT NOT NULL,
  weight INTEGER NOT NULL,
  PRIMARY KEY (alias, page_key)
)`);

export const emptyNow = (): PageNow => ({ current: [], iOwe: [], theyOwe: [], unknown: [], next: [], last: [] });

/** How sure a name is: a person's own id or full name, a known nickname, then a bare first name. */
export const ALIAS_WEIGHT = { id: 4, full: 3, known: 2, first: 1 } as const;

export const normName = (s: string): string => s.toLowerCase().replace(/['’]s$/, '').replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();

function fromRow(r: Row | undefined): Page | null {
  if (!r) return null;
  let now = emptyNow();
  let history: PageLine[] = [];
  try { now = { ...now, ...(JSON.parse(r.now_json) as Partial<PageNow>) }; history = JSON.parse(r.history_json) as PageLine[]; } catch { /* a bad row reads as empty */ }
  return { key: r.key, kind: r.kind, person_id: r.person_id, title: r.title, who: r.who, now, history, inputs_hash: r.inputs_hash, status: r.status, built_at: r.built_at };
}

export function getPage(key: string): Page | null {
  return fromRow(db.prepare('SELECT * FROM context_pages WHERE key = ?').get(key) as Row | undefined);
}

export function allPages(kind?: 'person' | 'area'): Page[] {
  const rows = (kind ? db.prepare('SELECT * FROM context_pages WHERE kind = ?').all(kind) : db.prepare('SELECT * FROM context_pages').all()) as Row[];
  return rows.map((r) => fromRow(r)!);
}

export function pageForPerson(personId: number): Page | null {
  const row = db.prepare('SELECT page_key FROM context_page_aliases WHERE alias = ?').get(`#${personId}`) as { page_key: string } | undefined;
  return row ? getPage(row.page_key) : null;
}

/** The one page a name means, or null when nothing fits or two people answer to it equally. */
export function findPageKey(name: string): string | null {
  const alias = normName(name);
  if (alias.length < 2) return null;
  const rows = db.prepare('SELECT page_key, weight FROM context_page_aliases WHERE alias = ?').all(alias) as Array<{ page_key: string; weight: number }>;
  if (!rows.length) return null;
  const top = Math.max(...rows.map((r) => r.weight));
  const best = rows.filter((r) => r.weight === top);
  return best.length === 1 ? best[0].page_key : null;
}

export function findPage(name: string): Page | null {
  const key = findPageKey(name);
  return key ? getPage(key) : null;
}

/** Fact ids behind the page lines, for reply_facts. */
export function lineFactIds(lines: PageLine[]): number[] {
  return lines.flatMap((l) => l.src.filter((s) => s.startsWith('fact:')).map((s) => Number(s.slice(5))));
}

const lineText = (l: PageLine) => `- ${l.d ? `${l.d.slice(0, 10)} ` : ''}${l.t} [${l.src.join(', ')}]`;

/** The page as the model reads it, cut to fit. Now comes first; History only if there is room. */
export function renderPage(p: Page, o: { maxChars?: number; history?: boolean } = {}): { text: string; factIds: number[] } {
  const max = o.maxChars ?? 1800;
  // Pages are written to the owner ("you" = the owner), so a model reading them is told who "you" is.
  let owner = 'the owner';
  try { owner = getOwner().name || owner; } catch { /* default */ }
  const parts: string[] = [`${p.title}${p.who ? `: ${p.who}` : ''}`, `(Notes written to the owner, ${owner}: "you" and "your" mean ${owner}.)`];
  const used: PageLine[] = [];
  const add = (head: string, lines: PageLine[]) => {
    const fit: string[] = [];
    for (const l of lines) {
      const s = lineText(l);
      if (parts.join('\n').length + head.length + fit.join('\n').length + s.length + 2 > max) break;
      fit.push(s);
      used.push(l);
    }
    if (fit.length) parts.push(`${head}\n${fit.join('\n')}`);
  };
  add('Now:', p.now.current);
  add('You owe:', p.now.iOwe);
  add('They owe you:', p.now.theyOwe);
  add('No answer on whether it happened (neither open nor done):', p.now.unknown);
  add('Next:', p.now.next);
  add('Last contacts:', p.now.last);
  if (o.history !== false) add('History:', p.history);
  if (used.some((l) => l.heard)) parts.push("Lines from the owner's recordings are for the owner only: let them shape what you suggest, never repeat them or say they were overheard in anything sent to anyone.");
  return { text: parts.join('\n'), factIds: lineFactIds(used) };
}

/** Lines with nothing Omi heard or marked private behind them: all that lookups and the profile may use. */
export function broadLines(lines: PageLine[]): PageLine[] {
  return lines.filter((l) => !l.heard);
}

// ── Which pages a message brings in ─────────────────────────────────────────

/** Pages the message is about: up to 2 people it names, then the area it most sounds like. */
export function pagesForMessage(o: { people: string[]; text: string }): Page[] {
  const out = new Map<string, Page>();
  for (const name of o.people) {
    const p = findPage(name);
    if (p) out.set(p.key, p);
    if (out.size === 2) break;
  }
  const area = areas()
    .map((a) => ({ a, hits: (o.text.match(new RegExp(a.match.source, 'gi')) ?? []).length }))
    .filter((x) => x.hits > 0)
    .sort((x, y) => y.hits - x.hits)[0];
  const page = area ? getPage(`area:${area.a.key}`) : null;
  if (page) out.set(page.key, page);
  return [...out.values()];
}

// ── The moment before an event ──────────────────────────────────────────────

/** How long before an event the prep appears. */
export const PREP_WINDOW_MIN = 25; // about 20 to 30 minutes before a meeting

const MEDICAL = /\b(doctors?|dr\.?\s+[a-z]+|dentist|dental|neurolog\w*|pediatric\w*|dermatolog\w*|cardiolog\w*|ophthalmolog\w*|optometr\w*|eye exam|physical therapy|clinic|hospital|urgent care|check-?up|physical exam|lab work|blood test|mri)\b/i;
export const isMedical = (title: string): boolean => MEDICAL.test(title);

export interface PersonPrep { name: string; now: PageLine[]; iOwe: PageLine[]; theyOwe: PageLine[]; unknown: PageLine[]; last: PageLine | null }
export interface EventPrep {
  title: string;
  start: string;
  inMin: number;
  people: PersonPrep[];
  /** The Health page, before a medical appointment. */
  health?: { now: PageLine[]; next: PageLine[] };
}

/** First names that are also everyday words: never matched alone in a task or a calendar title. */
export const WORD_NAMES = new Set('will mark bill rose hope grace joy faith art may june april august autumn summer dawn sky ray drew chase hunter mason'.split(' '));

const CAL_WORDS = new Set(('sync call chat meeting intro lunch coffee dinner review planning catch up prep check in hold focus block weekly daily team standup appointment visit first the and with for of on at follow').split(' '));

/** Who an event is with: the people the calendar sync filed it under, then names in its title. */
function attendeePages(title: string): Page[] {
  const pages = new Map<string, Page>();
  const filed = db.prepare(`SELECT DISTINCT person_id FROM interactions WHERE channel = 'calendar' AND (summary = ? OR summary LIKE ?) LIMIT 4`).all(title, `${title.replace(/[%_]/g, '')}%`) as Array<{ person_id: number }>;
  for (const { person_id } of filed) { const p = pageForPerson(person_id); if (p) pages.set(p.key, p); }
  const words = title.replace(/[|+/&:()\-–—,]/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length;) {
    let taken = 1;
    for (let n = Math.min(3, words.length - i); n >= 1; n--) {
      const phrase = words.slice(i, i + n).join(' ');
      // A lone word has to look like a name and not be a word calendars use.
      if (n === 1 && (!/^[A-Z][a-z'’]+$/.test(words[i]!) || CAL_WORDS.has(words[i]!.toLowerCase()) || WORD_NAMES.has(words[i]!.toLowerCase()))) continue;
      const key = findPageKey(phrase);
      if (key?.startsWith('person:')) { const p = getPage(key); if (p) pages.set(p.key, p); taken = n; break; }
    }
    i += taken;
  }
  return [...pages.values()].slice(0, 4);
}

/** One person's part of a prep: what's going on, what each side owes, the last talk. */
export function personPrep(p: Page): PersonPrep {
  return {
    name: p.title,
    now: p.now.current.slice(0, 4), iOwe: p.now.iOwe, theyOwe: p.now.theyOwe, unknown: p.now.unknown.slice(0, 3),
    last: p.now.last[0] ?? null,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Nov 20" from a page line's date (an ISO day or time); '' when there is none. */
export function shortDay(d: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d ?? '');
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : '';
}
const tidy = (t: string) => t.replace(/\s*[\u2014\u2013]\s*/g, ', ').replace(/!/g, '.').replace(/\s+/g, ' ').trim();
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** The one line for a person, sentence case: what's owed first, else the last talk, else what's going on.
 *  "You owe Jordan: send the deck", "Jordan owes you: …", "Last talked Nov 20: …". Shown as is; nothing parses it. */
export function personLine(x: PersonPrep): string {
  const first = x.name.split(/\s+/)[0] || x.name;
  if (x.iOwe[0]) return tidy(`You owe ${first}: ${x.iOwe[0].t}`);
  if (x.theyOwe[0]) return tidy(`${first} owes you: ${x.theyOwe[0].t}`);
  if (x.last) { const d = shortDay(x.last.d); return tidy(`Last talked${d ? ` ${d}` : ''}: ${x.last.t}`); }
  return x.now[0]?.t ? cap(tidy(x.now[0].t)) : '';
}

/** Prep for this event, or null when it isn't within PREP_WINDOW_MIN or there is no page to show. */
export function prepForEvent(e: { title: string; start: string; allDay?: boolean }, nowMs = Date.now()): EventPrep | null {
  if (e.allDay) return null;
  const inMin = Math.round((Date.parse(e.start) - nowMs) / 60_000);
  if (!Number.isFinite(inMin) || inMin < 0 || inMin > PREP_WINDOW_MIN) return null;
  const people = attendeePages(e.title).map(personPrep);
  const hp = isMedical(e.title) ? getPage('area:health') : null;
  const health = hp ? { now: hp.now.current.slice(0, 6), next: hp.now.next.slice(0, 3) } : undefined;
  if (!people.length && !health) return null;
  return { title: e.title, start: e.start, inMin, people, ...(health ? { health } : {}) };
}

/**
 * Prep for an event, any day, read only: for the first person on it, what the owner owes them, what they owe the
 * owner, and the last talk. [] when there's no page for anyone on it.
 */
export function eventPrepLines(title: string): string[] {
  const x = attendeePages(title).map(personPrep)[0];
  if (!x) return [];
  const first = x.name.split(/\s+/)[0] || x.name;
  const out: string[] = [];
  if (x.iOwe[0]) out.push(tidy(`You owe ${first}: ${x.iOwe[0].t}`));
  if (x.theyOwe[0]) out.push(tidy(`${first} owes you: ${x.theyOwe[0].t}`));
  if (x.last) { const d = shortDay(x.last.d); out.push(tidy(`Last time: ${x.last.t}${d ? `, ${d}` : ''}`)); }
  return out.slice(0, 3);
}

/** The one line of prep for a meeting text. */
export function prepNote(p: EventPrep): string {
  const parts: string[] = [];
  for (const x of p.people) { const line = personLine(x); if (line) parts.push(line); }
  if (p.health?.now[0]) parts.push(p.health.now[0].t);
  const out = parts.join(' · ').trim();
  return out.length > 140 ? `${out.slice(0, 139).trimEnd()}…` : out;
}
