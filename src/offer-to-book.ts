// Offer to book. An open task of the owner's that is an appointment ("Get a haircut", "Schedule a teeth cleaning")
// gets one text offer instead of sitting on the list:
//   1. who to book with: a place from the owner's own history (calls the assistant made before, the provider their
//      booking texts and emails name, a place they said is their regular one, contacts whose name or company says what
//      they are: "Sam Lee, Example Barber Shop"), else the owner is asked;
//   2. when: 1-2 open windows in the next few days from their calendar (lib/book-windows.ts), inside the hours that
//      kind of place sees people and outside their work hours (DAY_PLAN_WORK_HOURS);
//   3. how: a call errand, or the booking site when the provider books online (theCut, Booksy, OpenTable...).
// The offer is a job waiting on the owner ("Book a haircut with Example Barber Shop? ... Reply book it, another time,
// someone else, or I'll do it"), so it reaches them in the check-in and in "what are you working on?", never as a
// text of its own. "Book it" stages the real proposal (an errand or an online booking, through propose_action) and the
// owner's own "go" runs it, exactly like any other proposal (src/tools/actions.ts, src/lib/go-policy.ts): the spend
// guard, the caps, the calling hours and the do-not-call list all apply. Nothing is called or booked on "book it".
//
// Asked once per task. "I'll do it" (or stop) means never again for that task; left unanswered for
// OFFER_TO_BOOK_PARK_DAYS the offer is dropped quietly, never re-asked. Nothing new is asked in quiet hours, and at
// most 2 offers wait at once. When the owner is due by their own rhythm with a provider (the median gap between 3+
// past visits), the same single offer is made with a task for it ("It's been 4 weeks since your last cut with Sam.").
//
// Proactive offers run only with OFFER_TO_BOOK=on (off by default). The owner can ask any time ("book my haircut"):
// the book_appointment tool uses the same core on their own words. Plain code, no model. A web search is made only
// when the owner answers "find their number".

import db, { createTask, getAction, getJob, getTaskById, getErrand, getErrandEvents, updateTaskStatus, findPersonByPhone, getMemory, setMemory, saveFact, patchJob, type Task } from './db.js';
import { openJob, waitOnOwner, journal, finishJob, registerJobKind } from './jobs.js';
import { detectBookable, bookKind, type Bookable } from './lib/bookable.js';
import { openSlots, pickSlots, slotLabel, visitWindow, toBookEvents, monthDayOf, type BookEvent, type Slot } from './lib/book-windows.js';
import { normalizePhone } from './lib/phone.js';
import { isQuietHours } from './lib/time.js';
import { getOwner, getBotName } from './config.js';
import { toDialable, isFictionalNumber } from './phone.js';
import { isBusinessContact, isDoNotCall } from './errands.js';
import { parseProviderWords, keyTokens, matchScore, nearHome, stateOf, type ProviderWords } from './lib/provider-words.js';
import { PLATFORMS, sinceWords } from './lib/booking-evidence.js';
import { latestProvider, dueFor, knownKinds, scanMessages, scanEmail, providerKey } from './provider-evidence.js';
import type { ToolContext } from './tools/index.js';

export const OFFER_KIND = 'offer_book';
const DAY = 86_400_000;
/** Days of open time to look through. */
const HORIZON_DAYS = 6;
/** Offers waiting on the owner at once: more than this and the rest wait their turn. */
const MAX_OPEN = 2;
const parkDays = () => Math.max(1, Number(process.env.OFFER_TO_BOOK_PARK_DAYS) || 3);
const REPLY_HINT = 'Reply book it, another time, someone else, or I\'ll do it.';

export function offerMode(env: NodeJS.ProcessEnv = process.env): 'off' | 'on' {
  return (env.OFFER_TO_BOOK ?? 'off').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

// ── Dependencies (tests swap them) ─────────────────────────────────────────

type Events = (from: Date, until: Date) => Promise<{ events: BookEvent[]; ok: boolean }>;
/** Stage a proposal through propose_action; returns its text for the owner (with the action id for the model). */
type Proposer = (input: { kind: string; tool_name: string; summary: string; payload: Record<string, unknown> }) => Promise<string>;
/** A business's phone number from a web lookup, or null. */
type NumberFinder = (name: string, town?: string) => Promise<string | null>;
interface Deps { now: () => number; events: Events; propose: Proposer; findNumber: NumberFinder }

const defaultEvents: Events = async (from, until) => {
  try {
    const { listRawEvents } = await import('./tools/calendar.js');
    return { events: toBookEvents(await listRawEvents(from.toISOString(), until.toISOString())), ok: true };
  } catch { return { events: [], ok: false }; }
};
const defaultProposer: Proposer = async (input) => {
  const { actionTools } = await import('./tools/actions.js');
  const tool = actionTools.find((t) => t.definition.name === 'propose_action');
  if (!tool) return 'Not proposed: approvals are off.';
  // No context: never the owner's turn, so nothing auto-runs and a spend waits for its code.
  return String(await tool.handler(input, { groupKey: 'admin', systemAuthored: true } as ToolContext));
};
const defaultFinder: NumberFinder = async (name, town) => {
  const { webTools } = await import('./tools/web.js');
  const search = webTools.find((t) => t.definition.name === 'web_search');
  if (!search) return null;
  // The result is page text (data): only phone-number shapes are taken from it.
  const text = String(await search.handler({ query: `${name}${town ? ` ${town}` : ''} phone number` }));
  for (const m of text.matchAll(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g)) {
    const dial = callableNumber(m[0]);
    if (dial && nearHome(dial, { homeState: homeState() })) return dial;
  }
  return null;
};
const DEFAULTS: Deps = { now: () => Date.now(), events: defaultEvents, propose: defaultProposer, findNumber: defaultFinder };
let deps: Deps = { ...DEFAULTS };
export function setOfferDeps(d: Partial<Deps> | null): void { deps = d ? { ...deps, ...d } : { ...DEFAULTS }; }

// ── Kept state: one row per task ───────────────────────────────────────────

/** skip · offered (asking) · proposed (waiting on the go) · calling · online · booked · ended · declined · parked · closed */
type State = 'skip' | 'offered' | 'proposed' | 'calling' | 'online' | 'booked' | 'ended' | 'declined' | 'parked' | 'closed';
type Step = 'offer' | 'time' | 'who';
interface Row { task_id: number; state: State; kind: string | null; job_id: number | null; errand_id: number | null; action_id: number | null; step: Step | null; provider_json: string | null; slots_json: string | null; offered_at: number | null; source: string | null }

let ready = false;
export function ensureBookOffers(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS book_offers (
    task_id INTEGER PRIMARY KEY, state TEXT NOT NULL, kind TEXT, job_id INTEGER, errand_id INTEGER, action_id INTEGER, step TEXT,
    provider_json TEXT, slots_json TEXT, offered_at INTEGER, source TEXT,
    updated_at TEXT DEFAULT (datetime('now')))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_book_offers_job ON book_offers(job_id)');
  ready = true;
}
export function offerRow(taskId: number): Row | undefined {
  ensureBookOffers();
  return db.prepare('SELECT * FROM book_offers WHERE task_id = ?').get(taskId) as Row | undefined;
}
function rowForJob(jobId: number): Row | undefined {
  ensureBookOffers();
  return db.prepare('SELECT * FROM book_offers WHERE job_id = ?').get(jobId) as Row | undefined;
}
const COLS = new Set(['state', 'kind', 'job_id', 'errand_id', 'action_id', 'step', 'provider_json', 'slots_json', 'offered_at', 'source']);
function put(taskId: number, set: Partial<Omit<Row, 'task_id'>>): void {
  ensureBookOffers();
  db.prepare('INSERT OR IGNORE INTO book_offers (task_id, state) VALUES (?, ?)').run(taskId, set.state ?? 'skip');
  for (const [col, v] of Object.entries(set)) {
    if (!COLS.has(col)) continue;
    db.prepare(`UPDATE book_offers SET ${col} = ?, updated_at = datetime('now') WHERE task_id = ?`).run(v as never, taskId);
  }
}
const MEM = 'offer-book';
const remember = (key: string, v: unknown) => setMemory(MEM, key, JSON.stringify(v));
function recall<T>(key: string, fallback: T): T { try { return (JSON.parse(getMemory(MEM, key) ?? 'null') as T) ?? fallback; } catch { return fallback; } }

// ── Who to book with ───────────────────────────────────────────────────────

export interface Provider {
  /** How the owner would say it: "Sam at Example Barber Shop". */
  display: string;
  /** Who the call goes to, and the number. */
  callName: string;
  callPhone: string;
  /** The person to ask for at the place ("Sam"). */
  person?: string;
  /** The number is a person's own phone (not a business line): the call needs the owner's word they're fine with it. */
  personal: boolean;
  score: number;
  /** Why this one: "in your contacts", "called them for this before". */
  why: string;
  town?: string;
  /** Books online: the page to book on and the platform. No call then. */
  bookUrl?: string;
  platform?: string;
  /** The last visit with them (ms), from their texts or emails. */
  lastMs?: number;
}

/** Books online (a booking page), not by a call. */
export const isOnline = (p: Pick<Provider, 'bookUrl'> | null | undefined): boolean => !!p?.bookUrl;
const keyOf = (p: Pick<Provider, 'bookUrl' | 'callPhone'>) => (p.bookUrl ? `url:${p.bookUrl.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '')}` : normalizePhone(p.callPhone));
/** "Sam" for a person, the place's name otherwise. */
const firstName = (p: Provider) => (p.person && /^[A-Z][a-z'’-]+( [A-Z][a-z'’-]+){0,2}$/.test(p.person) ? p.person.split(' ')[0] : p.display);

function ownerPhones(): string[] {
  const o = getOwner();
  return [process.env[o.phoneEnv || `USER_${o.id.toUpperCase()}`], ...(process.env.PHONE_OWNER_NUMBERS ?? '').split(',')].map((p) => normalizePhone(p ?? '')).filter(Boolean);
}

/** A US number a call can go to: dialable, real (no 555-01xx, no unassigned area code), not the owner's own, not on the do-not-call list. */
export function callableNumber(raw: string): string | null {
  const dial = toDialable(raw);
  if (!dial || isFictionalNumber(dial)) return null;
  const ten = normalizePhone(dial);
  // NANP: area code and exchange start 2-9; an area code with 9 in the middle is reserved, never assigned.
  if (!/^[2-9][0-8]\d[2-9]\d{6}$/.test(ten)) return null;
  if (isDoNotCall(dial)) return null;
  return ownerPhones().includes(ten) ? null : dial;
}

const fmtPhone = (e164: string) => { const d = normalizePhone(e164); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : e164; };
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
/** "Example Barber" and "Example Barbershop" are the same place: the first word that isn't a kind word. */
function placeKey(name: string, kind: RegExp): string {
  return words(name).find((w) => w.length >= 3 && !kind.test(w) && !/^(the|and|of|inc|llc|co)$/.test(w)) ?? '';
}

interface Contact { id: number; name: string; company: string | null; relationship: string | null; last_contact: string | null; phone: string }

function contactsWithPhones(): Contact[] {
  try {
    return db.prepare('SELECT p.id, p.name, p.company, p.relationship, p.last_contact, pp.phone FROM people p JOIN person_phones pp ON pp.person_id = p.id ORDER BY pp.rowid').all() as Contact[];
  } catch { return []; }
}

/** How strongly a contact reads as this kind of place. 0: not one. */
function contactScore(c: Contact, kind: RegExp): number {
  const company = (c.company ?? '').trim();
  const name = c.name.trim();
  if (company && kind.test(company)) {
    // "Example Barber": a place. A bare "Barber" is as likely a last name.
    return words(company).length > 1 ? 3 : 1;
  }
  if (kind.test(name)) {
    const w = name.split(/\s+/);
    // "Pat Barber" is a person called Barber; "Example Barbershop" is a shop.
    if (w.length === 2 && kind.test(w[1]) && !kind.test(w[0]) && /^[A-Z][a-z]+$/.test(w[0]) && !isBusinessContact(c)) return 0;
    return isBusinessContact(c) ? 2 : 1;
  }
  return 0;
}

/** Places the assistant called before for this kind of thing (errands, call notes): the strongest sign. */
function fromHistory(b: Bookable): Array<{ name: string; phone: string; why: string }> {
  const out: Array<{ name: string; phone: string; why: string }> = [];
  const about = new RegExp(`${b.provider.source}|\\b${b.kind}\\b`, 'i');
  try {
    const errands = db.prepare('SELECT goal, envelope_json FROM errands ORDER BY id DESC LIMIT 300').all() as Array<{ goal: string; envelope_json: string }>;
    for (const e of errands) {
      if (!about.test(e.goal)) continue;
      try {
        const env = JSON.parse(e.envelope_json) as { silent?: boolean; targets?: Array<{ name: string; phone: string }> };
        if (env.silent) continue;
        for (const t of env.targets ?? []) out.push({ name: t.name, phone: t.phone, why: 'called them for this before' });
      } catch { /* skip */ }
    }
  } catch { /* no errands table yet */ }
  try {
    const notes = db.prepare('SELECT business, phone_key, summary FROM call_notes ORDER BY id DESC LIMIT 300').all() as Array<{ business: string; phone_key: string | null; summary: string }>;
    for (const n of notes) if (n.phone_key && (b.provider.test(n.business) || about.test(n.summary))) out.push({ name: n.business, phone: n.phone_key, why: 'from an earlier call' });
  } catch { /* no call notes yet */ }
  return out;
}

// ── The owner's regular place (an owner fact, so every surface knows it) ───

const regularPredicate = (b: Pick<Bookable, 'kind'>) => `${b.kind}_place`;
function ownerSubjects(): string[] {
  const o = getOwner();
  return [...new Set([o.name, o.id, o.fullName, 'owner'].filter((x): x is string => !!x).map((x) => x.toLowerCase()))];
}
function ownerFact(predicate: string): { object: string; created_at: string | null } | undefined {
  try {
    const subs = ownerSubjects();
    return db.prepare(`SELECT object, created_at FROM facts WHERE active = 1 AND lower(predicate) = ? AND lower(subject) IN (${subs.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(predicate, ...subs) as { object: string; created_at: string | null } | undefined;
  } catch { return undefined; }
}

/** The home state: HOME_STATE, else the state in the owner's home_address fact, else unknown. */
export function homeState(): string | null {
  const set = process.env.HOME_STATE?.trim();
  if (set) return set.toUpperCase();
  const home = ownerFact('home_address')?.object;
  return home ? stateOf(home) : null;
}

/** The place the owner said they always go for this, as a provider. */
export function regularProvider(b: Pick<Bookable, 'kind'>): (Provider & { savedMs: number }) | null {
  const row = ownerFact(regularPredicate(b));
  if (!row) return null;
  const savedMs = sqlMs(row.created_at) || 0;
  // "Sam Lee on theCut (book.thecut.co/SamLee). Regular place for a haircut.": books online.
  for (const pf of PLATFORMS) {
    const link = pf.link ? row.object.match(pf.link)?.[0] : undefined;
    const name = row.object.match(new RegExp(`^(.+?) on ${pf.name}\\b`, 'i'))?.[1]?.trim();
    if (!link || !name) continue;
    const bookUrl = link.startsWith('http') ? link : `https://${link}`;
    return { display: name, callName: name, callPhone: '', person: name, personal: false, score: 10, why: 'your usual place', bookUrl, platform: pf.name, savedMs };
  }
  const phone = row.object.match(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/)?.[0];
  const dial = phone ? callableNumber(phone) : null;
  if (!dial) return null;
  const name = row.object.split(/\s+in\s+|\s+\(|\.\s/)[0].trim();
  const town = row.object.match(/\s+in\s+([A-Z][A-Za-z .'-]+?)\s+\(/)?.[1];
  const person = row.object.match(/\bask for ([A-Z][a-z]+)/)?.[1];
  return { display: person ? `${person} at ${name}` : name, callName: name, callPhone: dial, ...(person ? { person } : {}), personal: false, score: 10, why: 'your usual place', ...(town ? { town } : {}), savedMs };
}

/** The most recent provider for this kind from their booking texts and emails, when they book online. */
export function evidenceProvider(b: Pick<Bookable, 'kind'>, nowMs = deps.now()): Provider | null {
  const l = latestProvider(b.kind, nowMs);
  if (!l?.link) return null;
  const display = l.place ? `${l.provider} at ${l.place}` : l.provider;
  return { display, callName: display, callPhone: '', person: l.provider, personal: false, score: 12, why: 'your last visits', bookUrl: l.link, platform: l.platform, ...(l.lastMs ? { lastMs: l.lastMs } : {}) };
}

/** Save "this is where I always go" as an owner fact (supersedes the last one for this kind). */
export function rememberRegular(b: Bookable, p: Provider, w: ProviderWords | null, taskId: number): void {
  const town = p.town ?? w?.town;
  const object = p.bookUrl
    ? `${p.callName} on ${p.platform} (${p.bookUrl.replace(/^https?:\/\//, '')}). Regular place for ${b.what}.`
    : `${p.callName}${town ? ` in ${town}` : ''} (${fmtPhone(p.callPhone)}). Regular place for ${b.what}.${p.person ? ` Ask for ${p.person}.` : ''}`;
  try {
    saveFact({ subject: getOwner().name, predicate: regularPredicate(b), object, fact_type: 'preference', source: 'owner-confirmed', source_ref: `task:${taskId}`, mode: 'supersede', sensitive: true });
  } catch (err) { console.warn('[offer-to-book] could not save the regular place:', err instanceof Error ? err.message : err); }
}

/** An address seen for a place (a booking email: "@ 12 Main St, Springfield, IL 62701"). */
function addressOf(name: string, kind: RegExp): string | null {
  const key = placeKey(name, kind);
  if (!key) return null;
  try {
    const rows = db.prepare(`SELECT object FROM facts WHERE active = 1 AND (subject LIKE ? OR object LIKE ?) AND object LIKE '%, %' ORDER BY id DESC LIMIT 20`).all(`%${key}%`, `%${key}%@%`) as Array<{ object: string }>;
    for (const r of rows) {
      const at = r.object.match(/\d+ [A-Z][\w .'-]+,\s*[A-Z][\w .'-]+,\s*[A-Za-z ]+\d{0,5}/)?.[0];
      if (at && stateOf(at)) return at;
    }
  } catch { /* no facts table yet */ }
  return null;
}

function isLocal(p: Pick<Provider, 'callName' | 'callPhone'>, kind: RegExp): boolean {
  return nearHome(p.callPhone, { address: addressOf(p.callName, kind), homeState: homeState() });
}

/** Who the owner would book this with, best first. Read-only. Places far from home are left out. */
export function findProviders(b: Bookable): Provider[] {
  const byKey = new Map<string, Provider>();
  const add = (p: Provider) => {
    const k = keyOf(p);
    const had = byKey.get(k);
    if (!had || p.score > had.score) byKey.set(k, had ? { ...p, score: Math.max(p.score, had.score), person: p.person ?? had.person } : p);
  };
  for (const h of fromHistory(b)) {
    const dial = callableNumber(h.phone);
    if (!dial) continue;
    const person = findPersonByPhone(dial);
    add({ display: h.name, callName: h.name, callPhone: dial, personal: !!person && !isBusinessContact(person), score: 5, why: h.why });
  }
  const scored = contactsWithPhones().map((c) => ({ c, s: contactScore(c, b.provider) })).filter((x) => x.s > 0);
  // Business lines, so a person at a place is reached through the shop's own number.
  const shops = scored.filter((x) => isBusinessContact(x.c) && callableNumber(x.c.phone));
  const recent = (c: Contact) => (c.last_contact && Date.parse(c.last_contact.replace(' ', 'T')) > deps.now() - 2 * 365 * DAY ? 0.5 : 0);
  for (const { c, s } of scored) {
    const dial = callableNumber(c.phone);
    if (!dial) continue;
    if (isBusinessContact(c)) {
      add({ display: c.name, callName: c.name, callPhone: dial, personal: false, score: s + recent(c), why: 'in your contacts' });
      continue;
    }
    const place = (c.company ?? '').trim();
    const key = place ? placeKey(place, b.provider) : '';
    const shop = key ? shops.find((x) => placeKey(x.c.name, b.provider) === key) : undefined;
    const display = place && s >= 3 ? `${c.name} at ${place}` : c.name;
    if (shop) {
      // A person's own cell is a person's phone: call the shop's line and ask for them.
      add({ display, callName: shop.c.name, callPhone: callableNumber(shop.c.phone)!, person: c.name, personal: false, score: s + recent(c) + 0.25, why: `your contact (${place})` });
    } else {
      add({ display, callName: display, callPhone: dial, person: c.name, personal: true, score: s + recent(c), why: place ? `your contact (${place})` : 'your contact' });
    }
  }
  const { savedMs, ...regular } = regularProvider(b) ?? { savedMs: 0 };
  const latest = evidenceProvider(b);
  // What the owner said themselves wins, as they said it.
  if ('display' in regular) byKey.set(keyOf(regular as Provider), regular as Provider);
  // The most recent provider wins over an older one, unless the owner named their place after that last visit.
  if (latest) {
    const k = keyOf(latest);
    const had = byKey.get(k);
    const saidSince = 'display' in regular && keyOf(regular as Provider) !== k && savedMs > (latest.lastMs ?? 0);
    byKey.set(k, had ? { ...had, score: Math.max(had.score, latest.score), lastMs: latest.lastMs } : { ...latest, score: saidSince ? 9 : latest.score });
  }
  return [...byKey.values()].filter((p) => p.why === 'your usual place' || isOnline(p) || isLocal(p, b.provider)).sort((a, c) => c.score - a.score);
}

// ── When ───────────────────────────────────────────────────────────────────

/** A time the owner typed ("next Tuesday after 5"): passed on as they said it. */
export interface SaidTime { text: string }
type When = Slot | SaidTime;
const isSlot = (w: When): w is Slot => 'startMs' in w;
const whenLabel = (w: When) => (isSlot(w) ? slotLabel(w) : w.text);
const whenWindow = (b: Bookable, w: When) => (isSlot(w) ? visitWindow(b, w) : w.text);

// ── The ask ────────────────────────────────────────────────────────────────

/** The offer's title, one line: "Book a haircut with Example Barber Shop?" */
export function offerTitle(b: Bookable, p: Provider | null): string {
  if (p && isOnline(p)) return `Book ${b.what} with ${firstName(p)} on ${p.platform}?`;
  return `Book ${b.what}${p ? ` with ${p.display}` : ''}?`;
}

/** "It's been 3½ weeks since your last cut with Sam.": the line a due-by-rhythm offer starts with. */
export function dueLine(b: Pick<Bookable, 'kind' | 'what'>, p: Provider | null, sinceDays: number): string {
  const what = b.kind === 'haircut' ? 'cut' : b.what.replace(/^an? /, '').replace(/ appointment$/, ' visit');
  return `It's been ${sinceWords(sinceDays)} since your last ${what}${p ? ` with ${firstName(p)}` : ''}.`;
}

/** The ask under the title: the times, who gets called or which site, the limits, and the replies. */
export function offerText(b: Bookable, p: Provider | null, when: When[], lead = ''): string {
  const times = when.map(whenLabel).join(' or ');
  const head = [lead, times ? `${times}.` : ''].filter(Boolean).join(' ');
  const pre = head ? `${head} ` : '';
  if (p && isOnline(p)) return `${pre}I'd book it on ${p.platform} in ${when.length > 1 ? 'those windows' : 'that window'}, nothing paid. ${REPLY_HINT}`;
  if (!p) return `${pre}Who should I book it with? Send a name from your contacts or a number, or say you'll do it.`;
  const how = p.person && p.callName !== p.display && p.callName !== p.person
    ? `I'd call ${p.callName} (${fmtPhone(p.callPhone)}) and ask for ${p.person}`
    : `I'd call ${p.callName} (${fmtPhone(p.callPhone)})`;
  const consent = p.personal ? ` That's ${p.person ?? 'their'}'s own phone, so only if they're OK getting a call from ${getBotName()}: reply "book it, they're OK with a call".` : '';
  return `${pre}${how} for a time in ${when.length > 1 ? 'those windows' : 'that window'}, nothing paid.${consent} ${REPLY_HINT}`;
}

const providerOf = (r: Row): Provider | null => { try { return r.provider_json ? JSON.parse(r.provider_json) as Provider : null; } catch { return null; } };
const whenOf = (r: Row): When[] => { try { return r.slots_json ? JSON.parse(r.slots_json) as When[] : []; } catch { return []; } };
const kindOf = (t: Task, r?: Row): Bookable | null => detectBookable(t.title, t.description) ?? (r?.kind ? bookKind(r.kind) : null);

function askOffer(jobId: number, taskId: number, b: Bookable, p: Provider | null, when: When[]): void {
  patchJob(jobId, { title: offerTitle(b, p) });
  const lead = p ? leadFor(taskId, p) : '';
  waitOnOwner(jobId, 'decision', offerText(b, p, when, lead));
  put(taskId, { step: 'offer' });
}

const leadFor = (taskId: number, p: Provider): string => {
  const l = recall<{ key: string; line: string } | null>(`lead:${taskId}`, null);
  return l && l.key === keyOf(p) ? l.line : '';
};

const calendarWindow = async (): Promise<BookEvent[] | null> => {
  const nowMs = deps.now();
  const r = await deps.events(new Date(nowMs), new Date(nowMs + (HORIZON_DAYS + 2) * DAY)).catch(() => ({ events: [] as BookEvent[], ok: false }));
  return r.ok ? r.events : null;
};

/** Make the offer for one task now: who, when, and the ask. Null when there's no open time to offer. */
async function makeOffer(t: Task, b: Bookable, events: BookEvent[], source: 'offer' | 'asked', p: Provider | null = findProviders(b)[0] ?? null, when?: When[]): Promise<number | null> {
  const w = when ?? pickSlots(openSlots(b, events, deps.now(), HORIZON_DAYS));
  if (!w.length) return null;
  const jobId = openJob(OFFER_KIND, offerTitle(b, p), `offer-book:${t.id}`, { status: 'working' });
  put(t.id, { state: 'offered', kind: b.kind, job_id: jobId, step: 'offer', provider_json: p ? JSON.stringify(p) : null, slots_json: JSON.stringify(w), offered_at: deps.now(), source });
  askOffer(jobId, t.id, b, p, w);
  return jobId;
}

// ── The booking itself: a real proposal the owner's go runs ────────────────

function forWhom(): string { const o = getOwner(); return o.fullName || o.name; }

/** The call errand "book it" stages: the windows and the owner's name, nothing else to give out. */
export function bookingPayload(t: Task, b: Bookable, p: Provider, when: When[], consent: boolean): Record<string, unknown> {
  const at = p.person && p.callName !== p.person ? `${p.person} at ${p.callName}` : p.callName;
  return {
    goal: `Book ${b.what} for ${forWhom()} with ${at}`,
    targets: [{ name: p.callName, phone: p.callPhone }],
    share: `Name for the booking: ${forWhom()}.`,
    window: when.map((w) => whenWindow(b, w)).join(', or '),
    max_calls: 3,
    notes: [
      `For the task "${t.title}". These times are open on the calendar; about ${b.minutes} minutes there.`,
      `Fine without asking: any start inside those windows${p.person ? `; another ${b.staff} there if ${p.person} isn't in` : ''}. Needs the owner: a time outside them, a deposit, prepaying or anything that costs extra.`,
    ],
    ...(consent ? { personal_ok: true } : {}),
  };
}

/** The online booking "book it" stages: one of the windows on the provider's own page, the owner's name only. */
export function onlinePayload(t: Task, b: Bookable, p: Provider, when: When[]): Record<string, unknown> {
  return {
    what: `${b.what.replace(/^an? /, '')} with ${p.callName}`,
    where: p.bookUrl,
    when: when.map((w) => whenWindow(b, w)).join('; or '),
    share: `Name: ${forWhom()}`,
    notes: `For the task "${t.title}". Book the usual service there (the owner's last bookings), the earliest open start inside the first window that has one. Nothing outside those windows; no card, deposit or prepayment.`,
  };
}

/** Stage the proposal; returns the line for the assistant (the proposal text, for the owner, and its id). */
async function stage(jobId: number, t: Task, b: Bookable, p: Provider, when: When[], consent: boolean): Promise<string> {
  const online = isOnline(p);
  const input = online
    ? { kind: 'booking', tool_name: 'web_booking', summary: `Book ${b.what} with ${p.callName} on ${p.platform}`, payload: onlinePayload(t, b, p, when) }
    : { kind: 'call', tool_name: 'errand', summary: `Book ${b.what} with ${p.callName}`, payload: bookingPayload(t, b, p, when, consent) };
  const said = await deps.propose(input);
  const id = Number(said.match(/action id (\d+)/)?.[1]);
  if (!Number.isFinite(id) || id <= 0) {
    // A person's own phone without the owner's OK, a number that can't be called: back to them, plainly.
    waitOnOwner(jobId, 'info', `I can't book it that way: ${said.replace(/^Not proposed:\s*/, '').replace(/\s*Errands call businesses;.*$/, '')} Send another name or number, or say you'll do it.`);
    put(t.id, { step: 'who' });
    return `Not staged. Tell the owner in one line: ${said.slice(0, 200)}`;
  }
  put(t.id, { state: 'proposed', action_id: id, step: null });
  finishJob(jobId, 'done', 'Handed to a proposal; waiting on the owner\'s go.');
  return said;
}

// ── The owner's answer ─────────────────────────────────────────────────────

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => norm(a) === norm(b);
const DECLINE = /^(i'?ll do it|i will do it|i'?ll book it|no( thanks?)?|nope|don'?t|leave it|not now|skip( it)?|never ?mind)\b/;
const YES = /^(book it|yes|yeah|yep|go|ok|okay|sure|do it|please do|sounds good)\b/;
const OTHER_TIME = /^(another|a different|other|different) (time|day)|^pick another time|^not (then|those times)/;
const SOMEONE_ELSE = /^(someone|somebody|somewhere) else|^(a )?different (place|person|barber|dentist|doctor)|^call someone else/;
const FIND = /^(find|look ?up|search)( (their|the|a))? (number|phone)/;

/**
 * A name or number the owner typed for "someone else", read for its parts first (the place, the town, a person, a
 * number, "it's my regular place"), then matched to their contacts with typos allowed. A shop's own line wins over a
 * person's cell.
 */
export function resolveWords(text: string, b: Bookable): { p: Provider | null; words: ProviderWords | null } {
  const w = parseProviderWords(text);
  if (!w) return { p: null, words: null };
  if (w.digits && w.digits.length >= 10) {
    const dial = callableNumber(w.digits);
    if (!dial) return { p: null, words: w };
    const person = findPersonByPhone(dial);
    const who = person?.name ?? (w.name || fmtPhone(dial));
    return { p: { display: who, callName: who, callPhone: dial, personal: !!person && !isBusinessContact(person), score: 0, why: 'you said', ...(w.town ? { town: w.town } : {}) }, words: w };
  }
  const want = keyTokens(w.name, b.provider);
  const town = w.town ? { town: w.town } : {};
  if (!want.length) {
    if (!w.person) return { p: null, words: w };
    const hits = findProviders(b).filter((p) => p.person && same(p.person.split(' ')[0], w.person!));
    return { p: hits[0] ?? null, words: w };
  }
  const local = (c: Contact) => { const dial = callableNumber(c.phone); return dial && nearHome(dial, { address: addressOf(c.name, b.provider), homeState: homeState() }) ? dial : null; };
  const matches = contactsWithPhones()
    .map((c) => ({ c, s: Math.max(matchScore(want, c.name), matchScore(want, c.company ?? '')) }))
    .filter((x) => x.s >= (want.length > 1 ? 0.5 : 1) && local(x.c));
  const best = Math.max(0, ...matches.map((x) => x.s));
  const top = matches.filter((x) => x.s === best);
  const shop = top.find((x) => isBusinessContact(x.c)) ?? top.find((x) => !x.c.company && x.s === 1 && matchScore(want, x.c.name) === 1);
  const named = w.person ? top.find((x) => !isBusinessContact(x.c) && same(x.c.name.split(/\s+/)[0], w.person!)) : undefined;
  if (shop) {
    const dial = local(shop.c)!;
    return { p: { display: w.person ? `${w.person} at ${shop.c.name}` : shop.c.name, callName: shop.c.name, callPhone: dial, ...(w.person ? { person: w.person } : {}), personal: false, score: 0, why: 'you said', ...town }, words: w };
  }
  // No shop line on file: a person there, on their own phone (the call then needs the owner's OK).
  const c = (named ?? [...top].sort((x, y) => contactScore(y.c, b.provider) - contactScore(x.c, b.provider))[0])?.c;
  if (!c) return { p: null, words: w };
  const display = c.company && keyTokens(c.company, b.provider).length ? `${c.name} at ${c.company}` : c.name;
  return { p: { display, callName: display, callPhone: local(c)!, person: c.name, personal: true, score: 0, why: 'you said', ...town }, words: w };
}

const titleCase = (s: string) => s.split(/\s+/).map((x) => (x === x.toLowerCase() ? x.charAt(0).toUpperCase() + x.slice(1) : x)).join(' ');

function askTime(jobId: number, taskId: number, b: Bookable, more: Slot[]): string {
  remember(`slots:${taskId}`, more);
  put(taskId, { step: 'time' });
  patchJob(jobId, { title: `When works for ${b.what}?` });
  const opts = more.map(slotLabel);
  const ask = opts.length ? `Open then: ${opts.join(', ')}. Pick one or say a day and time.` : 'Say a day and time.';
  waitOnOwner(jobId, 'info', ask);
  return `Ask the owner in one line: ${ask}`;
}
function askWho(jobId: number, taskId: number, b: Bookable, others: Provider[]): string {
  remember(`who:${taskId}`, others);
  put(taskId, { step: 'who' });
  patchJob(jobId, { title: `Who should I book ${b.what} with?` });
  const ask = others.length ? `${others.map((x) => x.display).join(', ')}? Pick one, or send a name or number.` : 'Send a name from your contacts or a number.';
  waitOnOwner(jobId, 'info', ask);
  return `Ask the owner in one line: ${ask}`;
}

/** "Find their number": a web lookup for the place the owner named; a number near home comes back as the offer. */
async function findTheirNumber(jobId: number, t: Task, b: Bookable, when: When[]): Promise<string> {
  const w = recall<(ProviderWords & { name: string }) | null>(`lookup:${t.id}`, null);
  if (!w?.name) return askWho(jobId, t.id, b, recall<Provider[]>(`who:${t.id}`, []));
  const found = await deps.findNumber(w.name, w.town).catch(() => null);
  const dial = found ? callableNumber(found) : null;
  if (!dial || !nearHome(dial, { homeState: homeState() })) {
    waitOnOwner(jobId, 'info', `I couldn't find a number for ${w.name}${w.town ? ` in ${w.town}` : ''} online. Send it here, or say you'll book it yourself.`);
    return `Tell the owner in one line that no number turned up for ${w.name}; they can send it.`;
  }
  const p: Provider = { display: w.person ? `${w.person} at ${w.name}` : w.name, callName: w.name, callPhone: dial, ...(w.person ? { person: w.person } : {}), personal: false, score: 0, why: 'found online', ...(w.town ? { town: w.town } : {}) };
  if (w.regular) rememberRegular(b, p, w, t.id);
  put(t.id, { provider_json: JSON.stringify(p) });
  if (!when.length) return askTime(jobId, t.id, b, []);
  askOffer(jobId, t.id, b, p, when);
  return `Found a listed number. Show the owner the offer again in one or two lines: ${offerTitle(b, p)} ${offerText(b, p, when)} (the number came from a web listing).`;
}

/** The owner's answer to an offer job. Returns the line for the assistant. */
export async function answerOffer(jobId: number, answer: string): Promise<string> {
  const r = rowForJob(jobId);
  const t = r ? getTaskById(r.task_id) : undefined;
  if (!r || !t) { finishJob(jobId, 'stopped', 'The task is gone.'); return 'That task is gone; nothing to book. Say so in one line.'; }
  const b = kindOf(t, r);
  if (!b) { finishJob(jobId, 'stopped', 'Not an appointment after all.'); return 'Not an appointment after all. Say so in one line.'; }
  let p = providerOf(r);
  let when = whenOf(r);
  const a = answer.trim();
  const n = norm(a);

  if (DECLINE.test(n)) {
    put(t.id, { state: 'declined', step: null });
    finishJob(jobId, 'done', 'The owner will do it. Not asked again.');
    return 'It\'s theirs; this one won\'t be offered again. Tell them in a few words.';
  }
  if (YES.test(n) && r.step === 'offer') {
    if (!p) return askWho(jobId, t.id, b, []);
    if (!when.length) return askTime(jobId, t.id, b, []);
    const consent = /ok (with|getting) a call|okay (with|getting) a call|fine with a call/i.test(a);
    if (p.personal && !consent) { askOffer(jobId, t.id, b, p, when); return `That number is ${p.person ?? 'a person'}'s own phone. Ask the owner in one line whether they're OK getting a call (reply "book it, they're OK with a call").`; }
    return stage(jobId, t, b, p, when, consent);
  }
  if (OTHER_TIME.test(n)) {
    const ev = await calendarWindow();
    const more = ev ? pickSlots(openSlots(b, ev, deps.now(), HORIZON_DAYS), 3, when.filter(isSlot)) : [];
    return askTime(jobId, t.id, b, more);
  }
  if (FIND.test(n)) return findTheirNumber(jobId, t, b, when);
  if (SOMEONE_ELSE.test(n)) {
    const others = findProviders(b).filter((x) => !p || keyOf(x) !== keyOf(p)).slice(0, 3);
    return askWho(jobId, t.id, b, others);
  }

  if (r.step === 'time') {
    const pending = recall<Slot[]>(`slots:${t.id}`, []);
    const slot = pending.find((s) => same(slotLabel(s), a)) ?? (pending.filter((s) => norm(slotLabel(s)).startsWith(n)).length === 1 ? pending.find((s) => norm(slotLabel(s)).startsWith(n)) : undefined);
    when = [slot ?? { text: a }];
    put(t.id, { slots_json: JSON.stringify(when) });
    askOffer(jobId, t.id, b, p, when);
    return `Show the owner the offer again in one or two lines: ${offerTitle(b, p)} ${offerText(b, p, when)}`;
  }
  const picked = r.step === 'who' ? recall<Provider[]>(`who:${t.id}`, []).find((x) => same(x.display, a) || same(firstName(x), a)) : undefined;
  const typed = picked ? { p: picked, words: null } : resolveWords(a, b);
  const timeLike = /\b(mon|tues?|wed|thu|thurs|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(today|tomorrow|tonight|morning|afternoon|evening|night|weekend|next week|[ap]\.?m\.?)\b|\b\d{1,2}:\d\d\b|\b\d{1,2}\s*(am|pm)\b/i.test(a) && !/\d{7,}/.test(a.replace(/\D/g, ''));
  const looksLikeWho = r.step === 'who' || /\d{7,}/.test(a.replace(/\D/g, '')) || /^(with|at|call)\b/i.test(a) || (!!typed.p && !timeLike);
  if (looksLikeWho && typed.p) {
    p = typed.p;
    if (typed.words?.regular) rememberRegular(b, p, typed.words, t.id);
    put(t.id, { provider_json: JSON.stringify(p) });
    if (!when.length) return askTime(jobId, t.id, b, []);
    askOffer(jobId, t.id, b, p, when);
    return `Show the owner the offer again in one or two lines: ${offerTitle(b, p)} ${offerText(b, p, when)}`;
  }
  if (r.step === 'who') {
    // Not in their contacts: say so by the name they meant (never their whole sentence), and offer to look it up.
    const name = typed.words?.name ? titleCase(typed.words.name) : '';
    if (!name) return askWho(jobId, t.id, b, recall<Provider[]>(`who:${t.id}`, []));
    remember(`lookup:${t.id}`, { ...typed.words, name });
    patchJob(jobId, { title: `Find the number for ${name}?` });
    waitOnOwner(jobId, 'info', `${name} isn't in your contacts. Reply "find their number" and I'll look it up, or send it here.`);
    return `Ask the owner in one line: ${name} isn't in their contacts; look the number up ("find their number") or send it.`;
  }
  // Not a who: take it as the time they want.
  when = [{ text: a }];
  put(t.id, { slots_json: JSON.stringify(when) });
  askOffer(jobId, t.id, b, p, when);
  return `Show the owner the offer again in one or two lines: ${offerTitle(b, p)} ${offerText(b, p, when)}`;
}

registerJobKind(OFFER_KIND, {
  answer: (job, answer) => answerOffer(job.id, answer),
  // Stopped from any surface ("stop that"): the same as I'll do it.
  stop: (job) => {
    const r = rowForJob(job.id);
    if (r) put(r.task_id, { state: 'declined', step: null });
    return 'Dropped; this one won\'t be offered again.';
  },
});

// ── The owner asks ("book my haircut") ─────────────────────────────────────

function openOwnerTasks(): Task[] {
  return db.prepare(`SELECT * FROM tasks WHERE status IN ('open','in_progress') AND assignee = 'owner' AND retired_at IS NULL ORDER BY id LIMIT 400`).all() as Task[];
}
const sqlMs = (s: string | null | undefined) => (s ? Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`) : NaN);
const taskOpen = (t: Task | undefined) => !!t && ['open', 'in_progress'].includes(t.status);

/**
 * The owner asked to book something: find (or make) its task, pick who and when, and stage the proposal for their
 * go; or ask who/when first. Returns the line for the assistant.
 */
export async function bookOnAsk(input: { what: string; task_id?: number; who?: string; when?: string; personal_ok?: boolean }): Promise<string> {
  const what = input.what.trim();
  let t = input.task_id ? getTaskById(input.task_id) : undefined;
  const b = (t ? kindOf(t) : null) ?? detectBookable(what) ?? detectBookable(`Book ${what}`) ?? detectBookable(`Book a ${what} appointment`);
  if (!b) return 'Not a kind of appointment this can book (haircut, salon, dentist, doctor, flu shot, car service, vet, massage, dinner, a quote visit). Use start_errand or book_online directly.';
  if (!t || !taskOpen(t)) t = openOwnerTasks().find((x) => detectBookable(x.title, x.description)?.kind === b.kind);
  if (!t) {
    const id = createTask({ title: `Book ${b.what}`, group_id: 'admin', assignee: 'owner', source: 'assistant', source_ref: 'offer-book:asked', sync_to_google: false });
    t = getTaskById(id)!;
  }
  try { scanMessages(); await scanEmail(); } catch { /* the record is a bonus */ }
  const r = offerRow(t.id);
  const open = r?.job_id ? getJob(r.job_id) : undefined;
  if (r?.state === 'offered' && open && ['waiting_on_you', 'working'].includes(open.status)) {
    return `Already asked: ${open.title} ${open.ask ?? ''} Their reply goes to answer_job for that one.`;
  }
  if (r && ['proposed', 'calling', 'online'].includes(r.state)) return 'That booking is already waiting on their go or under way. Say so in one line.';
  const p = input.who ? resolveWords(input.who, b).p : findProviders(b)[0] ?? null;
  if (input.who && !p) {
    const name = parseProviderWords(input.who)?.name;
    if (name) remember(`lookup:${t.id}`, { ...parseProviderWords(input.who), name: titleCase(name) });
  }
  let when: When[] = input.when ? [{ text: input.when.trim() }] : [];
  if (!when.length) {
    const ev = await calendarWindow();
    if (!ev) return 'The calendar didn\'t load, so no time can be picked yet. Ask the owner for a day and time, then call again with when.';
    when = pickSlots(openSlots(b, ev, deps.now(), HORIZON_DAYS));
    if (!when.length) return `No open time in the next ${HORIZON_DAYS} days for ${b.what}. Ask the owner for a day and time, then call again with when.`;
  }
  const jobId = await makeOffer(t, b, [], 'asked', p, when);
  if (!jobId) return 'No time to offer.';
  if (!p) return `Ask the owner: who should it be booked with? (${offerText(b, null, when)})`;
  if (p.personal && !input.personal_ok) return `Show the owner: ${offerTitle(b, p)} ${offerText(b, p, when)}`;
  return stage(jobId, t, b, p, when, !!input.personal_ok);
}

// ── The sweep (OFFER_TO_BOOK=on) ───────────────────────────────────────────

export interface SweepOut { offered: number[]; parked: number[]; booked: number[]; ended: number[]; skipped: number; due: number[] }

/** Follow staged bookings, drop offers left unanswered, and offer new appointment tasks (one each). */
export async function sweepOffers(): Promise<SweepOut> {
  ensureBookOffers();
  const nowMs = deps.now();
  const out: SweepOut = { offered: [], parked: [], booked: [], ended: [], skipped: 0, due: [] };
  try { scanMessages(); } catch (err) { console.warn('[offer-to-book] message scan failed:', err instanceof Error ? err.message : err); }

  for (const r of db.prepare(`SELECT * FROM book_offers WHERE state IN ('offered','proposed','calling','online')`).all() as Row[]) {
    const t = getTaskById(r.task_id);
    if (r.state === 'proposed' || r.state === 'online') {
      const a = r.action_id ? getAction(r.action_id) : undefined;
      if (!a) { put(r.task_id, { state: 'ended' }); out.ended.push(r.task_id); continue; }
      if (a.status === 'proposed') continue; // waiting on the owner's go, like any other proposal
      if (a.tool_name === 'errand' && ['executing', 'done'].includes(a.status)) {
        const e = db.prepare('SELECT id FROM errands WHERE action_id = ? ORDER BY id DESC LIMIT 1').get(a.id) as { id: number } | undefined;
        if (e) { put(r.task_id, { state: 'calling', errand_id: e.id }); continue; }
      }
      if (['confirmed', 'executing', 'held'].includes(a.status)) { if (r.state !== 'online') put(r.task_id, { state: 'online' }); continue; }
      if (a.status === 'done' && a.tool_name === 'web_booking') {
        if (taskOpen(t)) updateTaskStatus(r.task_id, 'done', `Booked online: ${String(a.outcome ?? '').slice(0, 200).replace(/[.\s]+$/, '')}.`);
        put(r.task_id, { state: 'booked' });
        out.booked.push(r.task_id);
        continue;
      }
      // Cancelled by the owner (a no to the go) counts as their answer: not offered again.
      put(r.task_id, { state: a.status === 'cancelled' ? 'declined' : 'ended' });
      out.ended.push(r.task_id);
      continue;
    }
    if (r.state === 'calling') {
      const e = r.errand_id ? getErrand(r.errand_id) : undefined;
      if (!e || ['active', 'waiting'].includes(e.status)) continue;
      const booked = e.status === 'done' ? getErrandEvents(e.id, 50).find((x) => x.type === 'booked') : undefined;
      if (booked && taskOpen(t)) {
        updateTaskStatus(r.task_id, 'done', `Booked by phone: ${String(booked.detail ?? '').split('; event')[0]}. It's on the calendar.`);
        out.booked.push(r.task_id);
      }
      put(r.task_id, { state: booked ? 'booked' : 'ended' });
      if (!booked) out.ended.push(r.task_id);
      continue;
    }
    const job = r.job_id ? getJob(r.job_id) : undefined;
    if (!taskOpen(t)) {
      if (job && ['waiting_on_you', 'working'].includes(job.status)) finishJob(job.id, 'stopped', 'The task closed.');
      put(r.task_id, { state: 'closed', step: null });
      continue;
    }
    if (!job || !['waiting_on_you', 'working'].includes(job.status)) { put(r.task_id, { state: 'closed', step: null }); continue; }
    // Left unanswered: dropped quietly, never asked again (the task stays on the list). Owner-asked ones wait.
    if (r.source !== 'asked' && nowMs - (r.offered_at ?? nowMs) >= parkDays() * DAY) {
      finishJob(job.id, 'stopped', 'No answer. Not asked again.');
      put(r.task_id, { state: 'parked', step: null });
      out.parked.push(r.task_id);
    }
  }

  // Nothing new is asked in quiet hours.
  if (isQuietHours(new Date(nowMs))) return out;
  let events: BookEvent[] | null | undefined;
  const calendar = async () => { if (events === undefined) events = await calendarWindow(); return events; };
  const openNow = () => (db.prepare(`SELECT COUNT(*) AS n FROM book_offers b JOIN jobs j ON j.id = b.job_id WHERE b.state = 'offered' AND j.status IN ('waiting_on_you','working')`).get() as { n: number }).n;

  // New appointment tasks, from any source, each once.
  const seen = new Set((db.prepare('SELECT task_id FROM book_offers').all() as Array<{ task_id: number }>).map((x) => x.task_id));
  for (const t of openOwnerTasks()) {
    if (seen.has(t.id)) continue;
    const b = detectBookable(t.title, t.description);
    if (!b || b.alreadyBooked) { put(t.id, { state: 'skip', kind: b?.kind ?? null }); out.skipped++; continue; }
    // Snoozed, or not due for a month: wait (no row, so it's looked at again later).
    const snooze = sqlMs(t.snoozed_until);
    if (Number.isFinite(snooze) && snooze > nowMs) continue;
    if (t.due_date && Date.parse(`${t.due_date.slice(0, 10)}T12:00:00Z`) > nowMs + 30 * DAY) continue;
    if (openNow() >= MAX_OPEN) break;
    const ev = await calendar();
    if (!ev) break;
    if (await makeOffer(t, b, ev, 'offer')) out.offered.push(t.id);
  }

  // Due by the owner's own rhythm, with no task for it: one offer per visit (with a task, so "I'll do it" works the same).
  for (const kind of knownKinds()) {
    if (openNow() >= MAX_OPEN) break;
    const d = dueFor(kind, nowMs);
    const b = d ? bookKind(kind) : null;
    if (!d || !b) continue;
    const once = `due:${kind}:${Math.floor(d.lastMs / DAY)}`;
    if (getMemory(MEM, once)) continue;
    if (openOwnerTasks().some((t) => detectBookable(t.title, t.description)?.kind === kind)) { setMemory(MEM, once, 'task'); continue; }
    if (db.prepare(`SELECT 1 FROM book_offers WHERE kind = ? AND state IN ('proposed','calling','online')`).get(kind)) continue;
    const ev = await calendar();
    if (!ev) break;
    const p = findProviders(b)[0] ?? null;
    if (!p) continue;
    const taskId = createTask({ title: `Book ${b.what}`, description: `Last ${b.what.replace(/^an? /, '')} with ${p.callName} on ${monthDayOf(d.lastMs)}; usually every ${Math.round(d.gapDays)} days.`, group_id: 'admin', assignee: 'owner', source: 'assistant', source_ref: `offer-book:${once}`, sync_to_google: false });
    setMemory(MEM, once, String(taskId));
    const t = getTaskById(taskId);
    if (!t) continue;
    const named = (!!p.bookUrl && !!d.link && keyOf(p) === keyOf({ bookUrl: d.link, callPhone: '' })) || (!!p.person && providerKey(p.person) === providerKey(d.provider));
    remember(`lead:${taskId}`, { key: keyOf(p), line: dueLine(b, named ? p : null, d.sinceDays) });
    if (await makeOffer(t, b, ev, 'offer', p)) out.due.push(taskId);
  }
  return out;
}

let timer: NodeJS.Timeout | null = null;
/** Start key `offer-to-book` (actions module). Runs only with OFFER_TO_BOOK=on. */
export function startOfferToBook(): void {
  if (timer || offerMode() !== 'on') return;
  const run = () => {
    if (offerMode() !== 'on') return;
    void scanEmail().catch((err) => console.warn('[offer-to-book] email scan failed:', err instanceof Error ? err.message : err));
    void sweepOffers().catch((err) => console.error('[offer-to-book] sweep failed:', err));
  };
  setTimeout(run, 2 * 60_000).unref?.();
  timer = setInterval(run, 5 * 60_000);
  timer.unref?.();
  console.log('[offer-to-book] on: one text offer per appointment task, every 5 min');
}
