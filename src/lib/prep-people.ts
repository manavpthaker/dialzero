// Who a personal event is with, and what to remember about them. Meeting prep only fired for
// guests outside the "internal" mail domains (gmail.com by default), so a call with a friend on
// Gmail got nothing, and an event with no guests ("Coffee with Jordan", "Dr Morgan") never had
// anyone to prep for. These find the people:
//   personalGuests()  guests on personal mail (Gmail, iCloud…) who aren't the owner or family.
//   namesInTitle()    names the title gives ("with X", "Dr X", "X + Y", "Sam/Alex 1:1", "Alex Rivera | …").
//   titlePeople()     those names resolved to one saved person each; an unsure name resolves to nothing.
//   personLines()     what to remember: what was promised either way, other facts, the last contact.
// Plain code; the meeting daemon's prep prompt does the writing.

import db, { factsAbout, findPersonByEmail, getRecentInteractions, type Person } from '../db.js';
import { getProfileConfig } from '../config.js';
import { pageForPerson } from '../context-pages.js';

const lc = (s: string) => s.trim().toLowerCase();

/** Mail providers people use for themselves: a guest here is a personal contact, not a company. */
const PERSONAL_MAIL = ['gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'aol.com', 'proton.me', 'protonmail.com', 'fastmail.com'];

/** First names (and full names) of the owner's household: members plus profile people with a family relationship. */
export function householdNames(): string[] {
  try {
    const p = getProfileConfig();
    const family = /partner|wife|husband|spouse|son|daughter|child|kid|mother|father|mom|dad|parent|brother|sister|sibling/i;
    const names = [
      ...p.members.flatMap((m) => [m.name, m.fullName]),
      ...p.people.filter((x) => family.test(x.relationship ?? '')).flatMap((x) => [x.name, x.fullName, ...(x.aliases ?? [])]),
    ].filter((x): x is string => !!x).map(lc);
    return [...new Set(names)];
  } catch { return []; }
}

function ownerNames(): string[] {
  try {
    const o = getProfileConfig().owner;
    const n = [o?.name, o?.fullName, o?.shortName].filter((x): x is string => !!x).map(lc);
    return [...new Set(n.flatMap((x) => [x, x.split(/\s+/)[0]]))];
  } catch { return []; }
}

function ownerEmails(): string[] {
  return [process.env.USER_OWNER_EMAIL].filter((x): x is string => !!x?.trim()).map(lc);
}

function isFamily(name: string, family: string[]): boolean {
  const n = lc(name);
  return !!n && family.some((h) => h && (n === h || n.split(/\s+/)[0] === h));
}

/** Guests worth prepping for on a personal event: on personal mail, not the owner, not family. */
export function personalGuests(
  attendees: Array<{ email?: string | null; self?: boolean | null; displayName?: string | null }> | undefined,
  family: string[] = householdNames(),
  own: string[] = ownerEmails(),
): string[] {
  return (attendees ?? [])
    .filter((a) => !a.self && a.email && !own.includes(lc(a.email)))
    .map((a) => ({ email: lc(a.email!), name: a.displayName ?? '' }))
    .filter((a) => PERSONAL_MAIL.includes(a.email.split('@')[1] ?? ''))
    .filter((a) => {
      if (isFamily(a.name, family)) return false;
      const p = findPersonByEmail(a.email);
      return !(p && isFamily(p.name, family));
    })
    .map((a) => a.email);
}

const NAME = "[A-Z][a-zA-Z'’-]+";
const FULL = `${NAME}(?:\\s+${NAME}){0,2}`;
/** Words that start a title but aren't names. */
const NOT_NAMES = /^(meeting|call|sync|chat|lunch|dinner|coffee|drinks|breakfast|reservation|appointment|delivery|train|flight|open|the|a|an|my|our|weekly|monthly|daily|team|office|block|focus|hold|busy|ooo|out)$/i;

/** The name-shaped phrases a title points at, most specific first. */
export function namesInTitle(title: string): string[] {
  const t = title.replace(/^[^\p{L}]+/u, '').trim();
  const out: string[] = [];
  const add = (s: string | undefined) => {
    const v = (s ?? '').replace(/\s+/g, ' ').trim();
    const first = v.replace(/^dr\.?\s+/i, '').split(' ')[0];
    if (v && !NOT_NAMES.test(first) && !out.includes(v)) out.push(v);
  };
  for (const m of t.matchAll(new RegExp(`\\bDr\\.?\\s+(${FULL})`, 'g'))) add(`Dr ${m[1]}`);
  for (const m of t.matchAll(new RegExp(`\\b(?:with|w/|and|&|\\+|for)\\s+(${FULL})`, 'g'))) add(m[1]);
  const lead = t.match(new RegExp(`^(${FULL})\\s*(?:[|:–—]|\\s-\\s|\\+|&|$)`));
  if (lead && lead[1].includes(' ')) add(lead[1]);
  for (const m of t.matchAll(new RegExp(`\\b(${NAME})\\s*/\\s*(${NAME})\\b`, 'g'))) { add(m[1]); add(m[2]); }
  return out;
}

/** Saved people (with a real name, not an email stand-in) whose name has this word. */
function peopleWithWord(word: string): Person[] {
  const w = lc(word);
  const rows = db.prepare(`SELECT * FROM people WHERE LOWER(name) LIKE ? AND name NOT LIKE '%@%'`).all(`%${w}%`) as Person[];
  return rows.filter((p) => lc(p.name).split(/\s+/).includes(w));
}

/** The one saved person a name means, or nothing when it's unsure (two people share it). */
export function resolveName(name: string): Person | null {
  const n = lc(name).replace(/^dr\.?\s+/, '');
  const exact = db.prepare(`SELECT * FROM people WHERE LOWER(name) IN (?, ?)`).all(lc(name), n) as Person[];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const words = n.split(/\s+/);
  // "Dr Morgan" → anyone with Morgan in their name; "Jordan" → anyone whose first name is Jordan.
  const hits = /^dr\.?\s/i.test(name)
    ? peopleWithWord(words[words.length - 1])
    : words.length === 1 ? peopleWithWord(n).filter((p) => lc(p.name).split(/\s+/)[0] === n) : [];
  return hits.length === 1 ? hits[0] : null;
}

/** One person per name the title gives, skipping the owner, their family and any name two people share. */
export function titlePeople(title: string, family: string[] = householdNames(), owner: string[] = ownerNames()): Person[] {
  const out: Person[] = [];
  for (const name of namesInTitle(title)) {
    if (isFamily(name, family) || owner.some((o) => lc(name) === o || lc(name).split(' ')[0] === o)) continue;
    const p = resolveName(name);
    if (p && !isFamily(p.name, family) && !out.some((x) => x.id === p.id)) out.push(p);
  }
  return out;
}

/** What to remember about them: promises either way first, then other facts and the last contact. At most six lines. */
export function personLines(person: Person): string[] {
  // Their page (src/context-pages.ts), when there is one: what each side owes and what's true now, from the rows.
  try {
    const page = pageForPerson(person.id);
    if (page) {
      const out = [...page.now.iOwe.slice(0, 2).map((l) => `You owe: ${l.t}`), ...page.now.theyOwe.slice(0, 2).map((l) => `They owe you: ${l.t}`), ...page.now.current.slice(0, 2).map((l) => l.t), ...page.now.last.slice(0, 1).map((l) => `Last time: ${l.d ? `${l.d.slice(0, 10)} ` : ''}${l.t}`)];
      if (out.length) return out.slice(0, 6);
    }
  } catch { /* no pages yet */ }
  const facts = factsAbout(person.name, 20);
  const promised = facts.filter((f) => /promis|owe|commit/i.test(f.predicate) || f.fact_type === 'commitment');
  const rest = facts.filter((f) => !promised.includes(f) && !f.sensitive);
  const last = getRecentInteractions(person.id, 1)[0];
  return [
    ...promised.slice(0, 2).map((f) => `Promised: ${f.object}`),
    ...rest.slice(0, 3).map((f) => `${f.predicate.replace(/_/g, ' ')}: ${f.object}`),
    ...(last ? [`Last time: ${(last.occurred_at || last.created_at || '').slice(0, 10)} ${last.channel ?? ''}${last.summary ? `, ${last.summary}` : ''}`.replace(/\s+,/, ',').trim()] : []),
  ].slice(0, 6);
}
