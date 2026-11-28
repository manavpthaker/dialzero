// "Text mom" should look before it leaps: "text mom" should offer to answer her last message. When the
// owner's message names a person with a send verb ("text mom", "email Jordan", "call Pat", "reply to Sam"),
// this finds who they mean and what's live with them: their last messages (both ways, group chats included),
// the last email from them, open text loops and email loops with them, the tasks that mention them, and what
// memory knows. It goes into the turn's context (context-resolver.ts) with one instruction: when the owner's
// words don't already say what to send, offer the obvious reply in one line; their yes sends it.
// Read-only. Private rows (imessage_log.privacy_scope, sensitive facts) are never shown, with one exception:
// in the owner's own chat with the assistant (context-resolver.ts#isOwnerOwnChat) what Omi heard about them is
// shown, and their page, for drafting and prep. Reflection never is.

import db, { factsByPersonId, findPersonByPhone, getOpenTasks, getPersonById, getPersonHandles, peopleSearch, type Fact, type Person } from './db.js';
import { byFrecency, noteOpen } from './frecency.js';
import { canonicalPerson, NODE_BASE } from './people/identity.js';
import { normalizePhone } from './lib/phone.js';
import { getTimezone } from './config.js';
import { pageForPerson, renderPage } from './context-pages.js';

type Channel = 'text' | 'email' | 'call' | 'prep';

/** An open text loop (src/text-loops.ts) with someone: the thread, who, and its job. */
interface TextItem { chatId: string; name: string; group: boolean; job: { id: number; title: string; status: string } }
/** The open text loop a word means: one whose person or thread name starts with it. */
function findTextItem(word: string): { item: TextItem } | { ambiguous: TextItem[] } | Record<string, never> {
  const w = word.trim().toLowerCase();
  if (w.length < 2) return {};
  let rows: Array<{ id: number; title: string; status: string; check_spec: string | null }> = [];
  try { rows = db.prepare("SELECT id, title, status, check_spec FROM jobs WHERE kind = 'text_loop' AND status IN ('working', 'waiting_on_you', 'watching') ORDER BY id DESC LIMIT 50").all() as typeof rows; } catch { return {}; }
  const items = new Map<string, TextItem>();
  for (const r of rows) {
    let spec: { chat_id?: string; who?: string } = {};
    try { spec = JSON.parse(r.check_spec ?? '{}'); } catch { continue; }
    const name = (spec.who ?? '').trim();
    if (!spec.chat_id || !name || !` ${name.toLowerCase()}`.includes(` ${w}`)) continue;
    if (!items.has(spec.chat_id)) items.set(spec.chat_id, { chatId: spec.chat_id, name, group: isGroupChat(spec.chat_id), job: { id: r.id, title: r.title, status: r.status } });
  }
  const all = [...items.values()];
  if (all.length === 1) return { item: all[0] };
  return all.length > 1 ? { ambiguous: all } : {};
}

const VERB = /\b(text|txt|imessage|message|msg|ping|e-?mail|call|ring|phone|tell|ask|let|reply(?:\s+back)?\s+to|respond\s+to|write(?:\s+back)?\s+to|get\s+back\s+to|answer)\s+(?:my\s+|to\s+)?([A-Za-z][A-Za-z'’.-]*)(?:\s+([A-Z][A-Za-z'’.-]*))?/g;
const NOT_A_NAME = new Set([
  'me', 'him', 'her', 'them', 'us', 'it', 'back', 'someone', 'somebody', 'everyone', 'anyone', 'people', 'the', 'a', 'an', 'this',
  'that', 'these', 'those', 'all', 'about', 'if', 'when', 'what', 'how', 'why', 'whether', 'and', 'or', 'so', 'up', 'out', 'in', 'on',
  'for', 'with', 'you', 'assistant', 'yourself', 'myself', 'again', 'now', 'later', 'today', 'tomorrow', 'please', 'their', 'his', 'our',
  'your', 'one', 'no', 'yes', 'ok', 'okay', 'know', 'whoever', 'support', 'them.', 'first', 'next', 'last', 'off', 'around', 'over',
]);
const KIN: Record<string, string[]> = {
  mom: ['mom', 'mum', 'mother', 'ma', 'mommy', 'mummy', 'amma', 'mummy'],
  dad: ['dad', 'father', 'papa', 'pa', 'daddy', 'pappa'],
  wife: ['wife'], husband: ['husband'], brother: ['brother', 'bro'], sister: ['sister', 'sis'],
};

function channelOf(verb: string): Channel {
  const v = verb.toLowerCase();
  if (/mail/.test(v)) return 'email';
  if (/^(call|ring|phone)$/.test(v)) return 'call';
  return 'text';
}

/** The person the owner's message names with a send verb, if any: "text mom" → { word: "mom", channel: "text" }. */
export function sendTarget(message: string): { word: string; channel: Channel; phrase: string } | null {
  const text = message.replace(/^\[[^\]]*\]\s*/, '').slice(0, 400);
  for (const m of text.matchAll(VERB)) {
    const first = m[2].replace(/[.'’]+$/, '');
    if (NOT_A_NAME.has(first.toLowerCase()) || first.length < 2) continue;
    const second = m[3] && !NOT_A_NAME.has(m[3].toLowerCase()) ? ` ${m[3].replace(/[.'’]+$/, '')}` : '';
    return { word: `${first}${second}`, channel: channelOf(m[1]), phrase: m[0] };
  }
  return null;
}

const PREP = /\b(?:[Pp]rep(?:are)?(?:\s+me)?|[Bb]rief\s+me|[Gg]et\s+me\s+ready)\s+(?:for|on|before)\s+(?:my\s+|the\s+|a\s+|our\s+)?(?:(?:call|meeting|chat|catch-?up|1:1|one-on-one|lunch|coffee|dinner|sync|talk|convo|conversation)\s+with\s+)?([A-Za-z][A-Za-z'’.-]*)(?:\s+([A-Z][A-Za-z'’.-]*))?/;
const NOT_A_MEETING_NAME = /^(call|meeting|chat|catch-?up|lunch|coffee|dinner|sync|talk|convo|conversation|interview|appointment|tonight|this|next)$/i;

/** "prep me for my call with Jordan" → Jordan. Only the owner's own chat asks. */
export function prepTarget(message: string): { word: string; channel: Channel; phrase: string } | null {
  const m = message.replace(/^\[[^\]]*\]\s*/, '').slice(0, 400).match(PREP);
  if (!m) return null;
  const first = m[1].replace(/(?:['’]s|[.'’]+)$/, '');
  if (first.length < 2 || NOT_A_NAME.has(first.toLowerCase()) || NOT_A_MEETING_NAME.test(first)) return null;
  const second = m[2] && !NOT_A_NAME.has(m[2].toLowerCase()) && !NOT_A_MEETING_NAME.test(m[2]) ? ` ${m[2].replace(/[.'’]+$/, '')}` : '';
  return { word: `${first}${second}`, channel: 'prep', phrase: m[0] };
}

interface Who { name: string; /** What the owner calls them ("Mom"); the name otherwise. */ label?: string; person?: Person; item?: TextItem; handles: string[] }

function cleanFact(o: string): string {
  return o.replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim();
}

/** Facts that say who the owner calls this word ("Sam Rivera referred_to_as Mom"). */
function byAlias(word: string): Person[] {
  const w = word.toLowerCase();
  const forms = KIN[w] ?? Object.values(KIN).find((f) => f.includes(w)) ?? [w];
  let rows: Array<{ person_id: number; object: string }> = [];
  try {
    // Sensitive alias facts ("Mom") may pick the person; they are never printed.
    rows = db.prepare(`SELECT person_id, object FROM facts WHERE active = 1 AND person_id IS NOT NULL
      AND lower(predicate) IN ('referred_to_as', 'nickname', 'alias', 'called', 'goes_by', 'relationship', 'relationship_to_owner', 'is_his', 'role')`).all() as typeof rows;
  } catch { return []; }
  const ids = [...new Set(rows.filter((r) => forms.includes(cleanFact(r.object).toLowerCase().replace(/^(his|her|their|my)\s+/, ''))).map((r) => r.person_id))];
  const byRel = (db.prepare(`SELECT * FROM people WHERE lower(relationship) IN (${forms.map(() => '?').join(', ')})`).all(...forms) as Person[]);
  const all = [...ids.map((id) => getPersonById(id)).filter((p): p is Person => !!p), ...byRel];
  return [...new Map(all.map((p) => [p.id, p])).values()];
}

/** Contacts the owner said are one person (src/people/identity.ts) count once: as the record they were merged into. */
function oneEach(list: Person[]): Person[] {
  const out = new Map<number, Person>();
  for (const p of list) {
    let k = p;
    try { const c = canonicalPerson(p.id); if (c !== p.id && c < NODE_BASE) k = getPersonById(c) ?? p; } catch { /* identity tables not ready */ }
    if (!out.has(k.id)) out.set(k.id, k);
  }
  return [...out.values()];
}

/** Who the owner means: an open text loop first (the assistant already knows that thread), then what they call them, then people. */
export function resolveWho(word: string): Who | { ambiguous: string[] } | null {
  const found = findTextItem(word);
  if ('ambiguous' in found) return { ambiguous: found.ambiguous.map((t) => t.name) };
  if ('item' in found) {
    const item = found.item;
    const person = item.group ? undefined : findPersonByPhone(item.chatId);
    const handles = person ? allHandles(person.id) : [item.chatId];
    return { name: item.name, person, item, handles: [...new Set([item.chatId, ...handles])] };
  }
  const alias = oneEach(byAlias(word));
  if (alias.length === 1) { noteOpen('person', alias[0].id); return { name: `${cap(word)} (${alias[0].name})`, label: cap(word), person: alias[0], handles: allHandles(alias[0].id) }; }
  if (alias.length > 1) return { ambiguous: byFrecency(alias, (p) => p.id).map((p) => p.name) };
  const w = word.toLowerCase();
  // A name that starts with what the owner said ("Sam" → Sam Rivera), never one that merely contains it ("mom" → Jordan Momsen).
  // The people the owner deals with most and most lately first (src/frecency.ts): order only, never a pick.
  const hits = byFrecency(oneEach(peopleSearch(word, 12).filter((p) => ` ${p.name.toLowerCase()}`.includes(` ${w}`))), (p) => p.id);
  const exact = hits.filter((p) => p.name.toLowerCase() === w);
  const firstName = hits.filter((p) => p.name.toLowerCase().split(/\s+/)[0] === w);
  const pick = exact.length === 1 ? exact[0] : exact.length === 0 && firstName.length === 1 ? firstName[0] : hits.length === 1 ? hits[0] : null;
  if (pick) { noteOpen('person', pick.id); return { name: pick.name, person: pick, handles: allHandles(pick.id) }; }
  const pool = exact.length ? exact : firstName.length ? firstName : hits;
  if (pool.length > 1) return { ambiguous: pool.slice(0, 4).map((p) => p.name) };
  return null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function allHandles(personId: number): string[] {
  const { phones, emails } = getPersonHandles(personId);
  return [...phones, ...emails];
}

interface Msg { chat_id: string; chat_name: string | null; sender: string; direction: string; text: string | null; ts: string }

const isGroupChat = (chatId: string) => !chatId.startsWith('+') && !chatId.includes('@') && !/^\d{7,}$/.test(chatId);

function recentTexts(who: Who, limit = 6): Msg[] {
  const keys = who.handles.map((h) => (h.includes('@') ? h.toLowerCase() : normalizePhone(h))).filter((k) => k.length >= 7);
  const chat = who.item?.chatId;
  if (!keys.length && !chat) return [];
  const conds: string[] = [];
  const args: string[] = [];
  // Their lines anywhere (Mom in a group chat counts), and both sides of the 1:1 thread with them.
  // (Ends-with, so a group chat id's long digits never match a phone number by chance.)
  for (const k of keys) { conds.push('(sender LIKE ? OR chat_id LIKE ?)'); args.push(`%${k}`, `%${k}`); }
  // An open loop's thread: in a group chat, only the owner's own lines besides theirs.
  if (chat) { conds.push(isGroupChat(chat) ? "(chat_id = ? AND direction = 'out')" : 'chat_id = ?'); args.push(chat); }
  try {
    return db.prepare(`SELECT chat_id, chat_name, sender, direction, text, ts FROM imessage_log
      WHERE privacy_scope IS NULL AND text IS NOT NULL AND trim(text) != '' AND (${conds.join(' OR ')}) ORDER BY ts DESC LIMIT ?`).all(...args, limit) as Msg[];
  } catch { return []; }
}

function lastEmailFrom(who: Who): { subject: string; ts: string | null } | null {
  const emails = who.handles.filter((h) => h.includes('@')).map((h) => h.toLowerCase());
  for (const e of emails) {
    try {
      const r = db.prepare(`SELECT subject, ts FROM email_extraction_log WHERE lower(sender) LIKE ? ORDER BY COALESCE(ts, created_at) DESC LIMIT 1`).get(`%${e}%`) as { subject: string | null; ts: string | null } | undefined;
      if (r?.subject) return { subject: r.subject, ts: r.ts };
    } catch { /* no mail log */ }
  }
  return null;
}

function openEmailLoops(who: Who): string[] {
  const emails = who.handles.filter((h) => h.includes('@')).map((h) => h.toLowerCase());
  const out: string[] = [];
  for (const e of emails) {
    try {
      const rows = db.prepare(`SELECT subject, requested_action FROM email_open_loops WHERE status = 'open' AND lower(contact) LIKE ? ORDER BY id DESC LIMIT 2`).all(`%${e}%`) as Array<{ subject: string; requested_action: string | null }>;
      for (const r of rows) out.push(`${r.subject}${r.requested_action ? ` (they asked: ${r.requested_action})` : ''}`);
    } catch { /* no loops table */ }
  }
  return out;
}

function relatedTasks(who: Who, word: string): string[] {
  const names = new Set([word.toLowerCase()]);
  if (who.person) { names.add(who.person.name.toLowerCase()); const f = who.person.name.split(/\s+/)[0].toLowerCase(); if (f.length >= 3) names.add(f); }
  if (who.item) names.add(who.item.name.toLowerCase());
  const re = new RegExp(`\\b(${[...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
  try {
    return getOpenTasks().filter((t) => re.test(`${t.title} ${(t as { description?: string | null }).description ?? ''}`)).slice(0, 3).map((t) => `#${t.id} ${t.title}`);
  } catch { return []; }
}

const isReflection = (f: Fact) => f.source?.toLowerCase() === 'reflection' || /^reflection_brief/i.test(f.predicate);
const factText = (f: Fact) => `${f.predicate.replace(/_/g, ' ')}: ${cleanFact(f.object).slice(0, 140)}`;

function kbFacts(who: Who, onPage: Set<number>): string[] {
  if (!who.person) return [];
  try {
    const shown = factsByPersonId(who.person.id, 12)
      .filter((f) => !onPage.has(f.id) && !f.sensitive && !isReflection(f) && !/^(referred_to_as|nickname|alias)$/i.test(f.predicate))
      .slice(0, 4);
    return shown.map(factText);
  } catch { return []; }
}

/** What Omi heard about them, for the owner's eyes. Never anything from the private reflection. */
function heardFacts(who: Who, onPage: Set<number>): string[] {
  if (!who.person) return [];
  try {
    const shown = factsByPersonId(who.person.id, 40)
      .filter((f) => !onPage.has(f.id) && f.source === 'omi' && !isReflection(f))
      .slice(0, 5);
    return shown.map(factText);
  } catch { return []; }
}

function when(ts: string, now: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const tz = getTimezone();
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: tz });
  const time = d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  if (day(d) === day(new Date(now))) return `today ${time}`;
  if (day(d) === day(new Date(now - 86_400_000))) return `yesterday ${time}`;
  return `${d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' })} ${time}`;
}

const short = (t: string, n = 220) => { const s = t.replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

/**
 * The context block for this turn, or '' when the owner's message doesn't name someone to text, email or call.
 * Capped at ~2000 characters.
 */
export function personContextBlock(message: string | undefined, now = Date.now(), o: { ownerChat?: boolean } = {}): string {
  if (!message) return '';
  const target = sendTarget(message) ?? (o.ownerChat ? prepTarget(message) : null);
  if (!target) return '';
  const who = resolveWho(target.word);
  if (!who) return '';
  if ('ambiguous' in who) {
    return `\n--- Who the owner means ---\nThe owner said "${target.phrase}". "${target.word}" could be ${who.ambiguous.join(' or ')}. Ask which one in one short line before anything else.`;
  }
  const label = who.item?.name ?? who.label ?? who.name;
  const lines: string[] = [`\n--- Who the owner means: ${who.name} ---`, `The owner said "${target.phrase}". What's live with ${label}, newest first:`];
  // Their page first (the owner's own chat only: it holds what Omi heard), so the loose lines below don't repeat it.
  const page = o.ownerChat && who.person ? pageForPerson(who.person.id) : null;
  const pageText = page ? renderPage(page, { maxChars: PAGE_CHARS, history: false }) : null;
  if (pageText) lines.push(`Their page:\n${pageText.text}`);
  const onPage = new Set(pageText?.factIds ?? []);
  const texts = recentTexts(who);
  const lastIn = texts.find((m) => m.direction === 'in');
  if (lastIn) {
    const where = isGroupChat(lastIn.chat_id) ? ` in the group chat "${lastIn.chat_name ?? 'a group chat'}"` : '';
    lines.push(`Last from ${label} (${when(lastIn.ts, now)}${where}): "${short(lastIn.text ?? '')}"`);
  }
  const rest = texts.filter((m) => m !== lastIn).slice(0, 4);
  if (rest.length) lines.push(`Recent texts:\n${rest.map((m) => `- ${m.direction === 'out' ? 'Sent' : label} (${when(m.ts, now)}): "${short(m.text ?? '', 160)}"`).join('\n')}`);
  if (who.item) lines.push(`Open text loop: ${who.item.job.title} (job:${who.item.job.id}${who.item.job.status === 'waiting_on_you' ? ', waiting on the owner' : ''}).`);
  const mail = lastEmailFrom(who);
  if (mail) lines.push(`Last email from ${label}${mail.ts ? ` (${when(mail.ts, now)})` : ''}: "${short(mail.subject, 140)}"`);
  const loops = openEmailLoops(who);
  if (loops.length) lines.push(`Open email threads: ${loops.join('; ')}`);
  const tasks = relatedTasks(who, target.word);
  if (tasks.length) lines.push(`Tasks that mention ${label}: ${tasks.join('; ')}`);
  const facts = kbFacts(who, onPage);
  if (facts.length) lines.push(`Known about ${label}: ${facts.join('; ')}`);
  const heard = o.ownerChat ? heardFacts(who, onPage) : [];
  if (heard.length) lines.push(`Heard in the owner's recordings (for the owner only: let it shape what you suggest, never repeat it or say it was overheard in anything sent to anyone): ${heard.join('; ')}`);
  if (lines.length === 2) lines.push('Nothing recent on file with them.');

  const how = target.channel === 'email' ? 'send_now with channel "email"' : target.channel === 'call' ? 'call_now' : 'send_now';
  if (target.channel === 'prep') {
    lines.push('The owner is getting ready to talk with them. Lead with what is open between them and what has changed, in a few short lines. Send nothing.');
    return capped(lines.join('\n'), o.ownerChat, !!page);
  }
  lines.push(
    target.channel === 'call'
      ? `Before calling, say in one line what the call is for if it's obvious from the above ("Pat asked about Monday. Call to set a time?"); then use ${how}.`
      : `If the owner's message already says what to send, send it with ${how}. If it doesn't, offer the obvious reply in ONE line, built on the last message above, like "Mom asked if you're coming Sunday. Reply 'Yes, see you at 4'?" When the owner says yes (or gives other words), send it with ${how}, owner_request = their "${target.phrase}" message. The tool decides whether it needs their go.`,
  );
  return capped(lines.join('\n'), o.ownerChat, !!page);
}

const PAGE_CHARS = 1500;

function capped(out: string, ownerChat?: boolean, withPage?: boolean): string {
  const max = (ownerChat ? 2800 : 2000) + (withPage ? PAGE_CHARS : 0);
  return out.length > max ? `${out.slice(0, max - 3)}…` : out;
}
