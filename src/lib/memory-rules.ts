// What the assistant keeps in memory, and what it leaves out. Pure rules, no database: the Omi sync
// (src/omi-sync.ts) and the page builder (src/context-pages-build.ts) use them as things arrive, so a promise
// someone else made, a name that is really an email address, household small talk or a misheard name never
// becomes a fact, a contact or a to-do.

import { getOwner, getProfileConfig } from '../config.js';
import { normalizePhone } from './phone.js';

const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
// "I-9" stays one word ("i9"), so it can match.
const words = (s: string) => lc(s).replace(/[’']s\b/g, '').replace(/\b([a-z])-(\d+)\b/g, '$1$2').split(/[^a-z0-9]+/).filter(Boolean);

// ── One owner ───────────────────────────────────────────────────────────────
// Facts about the owner were filed under "owner/account", "owner", "self" and their name. New facts use one subject.

/** The one subject facts about the owner are filed under: their first name, lowercased. */
export function ownerSubject(): string {
  try { return lc(getOwner().name) || 'owner'; } catch { return 'owner'; }
}

/** The owner's own email addresses and phone numbers, from the env the rest of the assistant uses. */
export function ownerHandles(env: NodeJS.ProcessEnv = process.env): { emails: string[]; phones: string[] } {
  let phoneEnv = 'USER_OWNER';
  let emailEnv = 'USER_OWNER_EMAIL';
  try { const o = getOwner(); phoneEnv = o.phoneEnv || `USER_${o.id.toUpperCase()}`; emailEnv = o.emailEnv || `USER_${o.id.toUpperCase()}_EMAIL`; } catch { /* defaults */ }
  const emails = [env[emailEnv]].map((a) => lc(a)).filter((a) => a.includes('@'));
  const phones = [env[phoneEnv]].map((p) => normalizePhone(p ?? '')).filter((p) => p.length === 10);
  return { emails: [...new Set(emails)], phones: [...new Set(phones)] };
}

function ownerNames(): { names: string[]; full: string } {
  try {
    const o = getOwner();
    const full = lc(o.fullName);
    const parts = full.split(/\s+/).filter(Boolean);
    return { names: [lc(o.name), lc(o.id), full, parts.length >= 2 ? `${parts[parts.length - 1]}, ${parts[0]}` : ''].filter(Boolean), full };
  } catch { return { names: [], full: '' }; }
}

const SELF_WORDS = new Set(['owner', 'owner/account', 'self', 'me', 'myself', 'the owner', 'owner account']);

/** Is this subject the owner? "owner/account", "owner/account (to Sam)", "self", "Alex Rivera <alex@example.com>", "Rivera, Alex". */
export function isOwnerSubject(subject: string): boolean {
  let s = lc(subject).replace(/\s+/g, ' ');
  if (!s) return false;
  if (/^owner\/account\s*\(/.test(s)) return true;
  const email = s.match(/<([^>]+@[^>]+)>/)?.[1] ?? (/^[^\s@]+@[^\s@]+$/.test(s) ? s : '');
  if (email && ownerHandles().emails.includes(email)) return true;
  s = s.replace(/<[^>]*>/g, '').trim();
  if (SELF_WORDS.has(s)) return true;
  const { names, full } = ownerNames();
  if (names.includes(s)) return true;
  // A middle initial: "alex j rivera", "alex j. rivera".
  const [first, ...rest] = full.split(' ');
  const last = rest[rest.length - 1];
  return !!(first && last && new RegExp(`^${first} [a-z]\\.? ${last}$`).test(s));
}

/** The subject a fact is filed under: anything that means the owner becomes their name; "owner's X" becomes "<name>'s X". */
export function canonicalSubject(subject: string): string {
  const s = lc(subject);
  if (isOwnerSubject(s)) return ownerSubject();
  const m = s.match(/^(owner\/account|owner|self)['’]s\s+(.+)$/);
  return m ? `${ownerSubject()}'s ${m[2]}` : s;
}


// ── Picked up vs said ───────────────────────────────────────────────────────

const CONFIRMED_SOURCES = new Set(['owner-confirmed']);
const OWNER_SOURCES = new Set(['manual', 'owner', 'onboarding', 'voice', 'context-import']);

/** Picked up by the assistant on its own (texts, Omi, mail), not said or confirmed by the owner: used, but marked a guess. */
export const PICKED_UP_SOURCES = ['imessage-history', 'imessage-daemon', 'omi', 'omi-media', 'email', 'inbox-signal-daemon', 'reflection'];
export function isGuess(f: { source?: string | null }): boolean { return PICKED_UP_SOURCES.includes(lc(f.source)); }

/** How much the owner stands behind a fact: 3 they confirmed it, 2 they said it, 1 the assistant inferred it. */
export function confirmRank(f: { source?: string | null; confidence?: number | null }): number {
  const s = lc(f.source);
  if (CONFIRMED_SOURCES.has(s)) return 3;
  if (OWNER_SOURCES.has(s) || s.startsWith('onboarding')) return 2;
  return 1;
}

// ── Noise ───────────────────────────────────────────────────────────────────

const AUTOMATED_LOCAL = /^(no-?reply|noreply|do-?not-?reply|donotreply|notifications?|notify|alerts?|updates?|news(letter)?|marketing|orders?|account-?services|billing|invoices?|invoice\+statements|statements?|receipts?|payments?(-noreply)?|support|customer-?service|service|info|hello|team|mailer-daemon|postmaster|bounce[s]?|reply-|dmarc|feedback|accounts?|security|verify|welcome|store\d*|shop|sales)/i;
const AUTOMATED_DOMAIN = /(^|\.)(eml|em|e|mail|email|emails|mailer|news|marketing|notifications?|bounce|mktomail|hello|info|o|oe\d*|links|click|t)\.|bounce|mktomail|sendgrid|mailchimp|amazonses|bluestatedigital|unsub|leave\./i;

/** A mailbox a system sends from (orders@, noreply@, account-services@billing.example.com), not a person. */
export function isAutomatedEmail(email: string): boolean {
  const e = lc(email).replace(/^<|>$/g, '');
  const [local, domain] = e.split('@');
  if (!local || !domain) return false;
  return AUTOMATED_LOCAL.test(local) || AUTOMATED_DOMAIN.test(domain) || local.length > 40;
}


// ── Decisions ───────────────────────────────────────────────────────────────
// A third of Omi's "decisions" were household moments: a child's snack, a pumpkin craft,
// pizza slices, which video to watch. A decision is kept when it shapes the owner's work, money,
// health, home or family plans.

const TRIVIA = /\b(dinner|lunch|breakfast|snacks?|food|meals?|pizza|slices?|peppers?|dessert|treats?|pickup order|dinner order|drink|coffee|waffles?|pasta|meatloaf|movies?|watch(ed|ing)?|tv|cartoon|screen time|ipad|tablet|bedtime|bath|nap|homework|math practice|worksheet|game|games|lego|toys?|craft|pumpkin|coloring|drawing|costume|outfit|clothing|clothes|jacket|shoes|sneakers|footwear|ring|soccer (rules|play|drills?|practice|game|gear|clothing)|practice (drills?|activity|location)|drills?|evening activity|outing|errand order|cleanup|decorations?|tree care|frustration|burgers?)\b/i;
const WEIGHTY = /\$\s?\d|\b(meet|rent|budget|mortgage|loan|insurance|contract|client|vendor|team|meeting|office|salary|school (enrollment|choice)|private school|doctor|dentist|clinic|medication|surgery|permit|contractor|lease|house|apartment|housing|move|moving|job|work|project|business)\b/i;

/** Household trivia filed as a decision ("dinner: the kids chose meatloaf"). */
export function isTrivialDecision(subject: string, text: string): boolean {
  const s = `${subject} ${text}`;
  if (WEIGHTY.test(s)) return false;
  return TRIVIA.test(subject) || (TRIVIA.test(text) && text.length < 160);
}

// ── Commitments ─────────────────────────────────────────────────────────────

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'her', 'his', 'him', 'she', 'our', 'your', 'about', 'before', 'after', 'into', 'onto', 'item', 'thing', 'stuff', 'make', 'sure', 'get', 'go', 'do',
  'said', 'would', 'will', 'agreed', 'offered', 'promised', 'try', 'going', 'they', 'them', 'their', 'could', 'should', 'need', 'needs', 'also', 'then', 'when', 'once', 'over', 'some', 'more', 'today', 'tomorrow', 'week',
  // Where and when words two different errands share ("drop off", "Monday morning").
  'off', 'out', 'away', 'back', 'down', 'there', 'here', 'day', 'days', 'night', 'tonight', 'morning', 'afternoon', 'evening', 'weekend', 'later', 'early', 'soon', 'next', 'time', 'first', 'last', 'again',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const WEAK = new Set(['pay', 'bill', 'call', 'buy', 'send', 'email', 'book', 'return', 'pick', 'drop', 'check', 'review', 'reply', 'schedule', 'order', 'fix', 'payment', 'find', 'take', 'put', 'clean', 'text', 'set', 'look', 'ask', 'talk', 'meet', 'meeting']);

export function meaningWords(text: string): Set<string> {
  return new Set(words(text).filter((w) => (w.length >= 3 || /\d/.test(w)) && !STOP.has(w)).map((w) => w.replace(/(ing|es|s)$/, '')));
}

/**
 * Do two lines say the same thing ("They said they would send Jordan the deck" / "Send Jordan
 * the deck")? Most of the shorter one's words are in the other, and they share specific words,
 * not just "send" or "put".
 */
export function sameThing(a: string, b: string, min = 0.6, sameSource = false): boolean {
  const x = meaningWords(a), y = meaningWords(b);
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((w) => y.has(w));
  // Two specific words in common, or three with one specific ("put … bags" isn't "put I-9 documents in the bag").
  // From the same recording or email, one specific word is enough ("send the deck" / "Send Jordan the deck").
  const specific = shared.filter((w) => !WEAK.has(w)).length;
  if (!(specific >= 2 || (shared.length >= 3 && specific >= 1) || (sameSource && specific >= 1))) return false;
  return shared.length / Math.min(x.size, y.size) >= min;
}

const NOT_SOMEONE = /^(omi|unspecified|unknown|unnamed|someone|somebody|anyone|everyone|the narrator|narrator|the person|person|people|group|the group|household( member)?|a household member|family|the family|the relevant room|the speaker|speaker( \d+)?|listener|.*\blistener|(the|his|a) (child|baby|boy|girl|kid|kids|children))\b/i;
const KID_TALK = /\b(pinch|hit (her|him)|hurt (her|him)|be gentle|be nice|another chance|say sorry|stay in (your|his) room|potty|wash your|clean (his|your) body)\b/i;
const HOME_SMALL_TALK = /\b(waffles?|pancakes?|breakfast|lunch|dinner|snack|pizza|cook|bake|read (him |her |them )?(a |the )?(story|book)|bedtime|story|santa|christmas (gift|present|list)|halloween (basket|costume|surprise)|trick-or-treat|toys?|lego|color(ing)?|sticker|cartoon|movie|bath|shower|dishes|laundry|blanket|heater|sneakers|jacket|clothes|outfit|undershirt|long pants|be there by|leave (around|on time|at|early)|pick (him|her|them|\w+) up|text (her|them|mama) when|facetime|toothpaste|carry that)\b/i;

export interface CommitmentContext { household: string[] }

/** The people around the owner (partner, kids, parents) by every name Omi hears, lowercased. */
export function householdNames(): string[] {
  try {
    const cfg = getProfileConfig();
    const names = [
      ...(cfg.members ?? []).map((m) => m.name),
      ...(cfg.people ?? []).flatMap((p) => [p.name, p.fullName ?? '', ...(Array.isArray(p.aliases) ? p.aliases.map(String) : [])]),
    ];
    return [...new Set(names.map(lc).filter(Boolean).flatMap((n) => [n, n.split(/\s+/)[0]]))];
  } catch { return []; }
}

const FAMILY_WORDS = /^(mama|papa|mom|dad|mommy|daddy|(his|her|their) (wife|husband|partner|son|daughter|parents|mother|father|mom|dad)|the kids?)$/i;

/**
 * Is this a promise THE OWNER made about their work or life? Not one someone else made ("Mama and Papa
 * will…", a child promising a friend to be gentle), not one with no one on the other end
 * ("unspecified listener"), and not household small talk with a partner or child ("waffles
 * tomorrow", "a Halloween basket"). Returns why not, or null when it's real.
 */
export function notARealCommitment(c: { counterpart?: string | null; text: string }, ctx: CommitmentContext = { household: householdNames() }): string | null {
  const who = lc(c.counterpart).replace(/\s+/g, ' ');
  const text = (c.text ?? '').trim();
  if (!text) return 'empty';
  if (!who || NOT_SOMEONE.test(who)) return 'no one they promised';
  if (KID_TALK.test(text)) return "a child's promise, not the owner's";
  if (/^(mama and papa|mama|papa|she|her|they|the kids?)\b/i.test(text)) return "someone else's promise";
  const family = FAMILY_WORDS.test(who) || ctx.household.some((h) => h && (who === h || who.split(' ')[0] === h));
  if (family && HOME_SMALL_TALK.test(text)) return 'household small talk';
  return null;
}

/**
 * Is this commitment row a promise the owner made? Some sources file plans, worries and statuses as
 * commitments ("haircut_plan", "health_concern", "status"); a promise's label says so: promised,
 * commitment, follow-up. Returns why not, or null when it reads like one (src/promise-ledger.ts).
 */
export function notAPromiseRow(r: { predicate: string }): string | null {
  const p = lc(r.predicate).replace(/[_-]+/g, ' ');
  if (/^(awaiting|waiting on)\b/.test(p)) return "someone else's promise";
  if (/\b(promis\w*|commit\w*|follow ?up|owes?|will send|intro)\b/.test(p)) return null;
  return 'a status or note, not a promise';
}

// ── People ──────────────────────────────────────────────────────────────────

const HONORIFIC = /^(mr|mrs|ms|miss|mx|dr|coach|teacher|aunt|uncle|auntie)\.?\s+/i;
// Words that were filed as a person's whole name (the word "bill", a store's own name).
const NOT_A_NAME = new Set(['bill', 'bills', 'invoice', 'receipt', 'payment', 'statement', 'order', 'orders', 'team', 'support', 'staff', 'crew', 'customer', 'customers', 'store', 'shop', 'billing', 'admin', 'info', 'hello', 'service', 'delivery', 'driver', 'plumber', 'contractor', 'hvac crew', 'the plumber']);
const PHONEISH = /\+?\d[\d\s().-]{6,}\d/;
const BUSINESS_WORD = /\b(team|support|service|services|general|office|store|shop|products|inc|llc|co|company|alerts|statements|receipts?|billing|notifications?|news|newsletter|updates|foundation|theatre|theater|farm|photo|delivery|forwarder|system|accounts?|customer care)\b\.?/i;

/**
 * Why a name should never become a person record, or null when it's a name: an email
 * address, a phone number (often the owner's own), "unknown …"/"the person at …" placeholders,
 * a word that isn't a name ("bill"), or a business sending from a system mailbox
 * (orders@mail.example.com as "Example", account-services@billing.example.com as "BILLING").
 */
export function notAPersonReason(input: { name?: string | null; emails?: string[]; phones?: string[] }, owner = ownerHandles()): string | null {
  const raw = (input.name ?? '').replace(/[‎‏‪-‮⁦-⁩]/g, '').trim();
  const n = lc(raw).replace(/^<(.*)>$/, '$1');
  const emails = (input.emails ?? []).map(lc);
  const phoneInName = raw.match(PHONEISH)?.[0];
  if (phoneInName && owner.phones.includes(normalizePhone(phoneInName))) return 'the owner\'s own number';
  if ((input.phones ?? []).some((p) => owner.phones.includes(normalizePhone(p))) && !n) return 'the owner\'s own number';
  if (!n) return emails.length ? 'an email address, no name' : 'no name';
  if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(n)) return emails.some((e) => owner.emails.includes(e)) || owner.emails.includes(n) ? 'the owner\'s own address' : 'an email address, no name';
  if (phoneInName && phoneInName.replace(/\D/g, '').length >= 7 && n.replace(PHONEISH, '').replace(/[^a-z]/g, '').length < 3) return 'a phone number, not a name';
  if (/^(unknown|unnamed|unspecified|unidentified|anonymous|someone|somebody)\b/.test(n)) return 'a placeholder, not a name';
  if (/^(the|his|her|my|their|our) /.test(n) || /^(a|an) [a-z]/.test(raw.trim())) return 'a description, not a name';
  if (NOT_A_NAME.has(n)) return 'a word, not a name';
  // A business: an all-caps sender or the brand its system mailbox sends from.
  const automated = emails.filter(isAutomatedEmail);
  if (automated.length && automated.length === emails.length) {
    const brand = n.replace(/[^a-z0-9]/g, '');
    const domainWords = automated.flatMap((e) => (e.split('@')[1] ?? '').split('.'));
    // "Jordan Lee <info@jordanlee.example>" is a person with their own domain; "Example" and "Example Team" aren't.
    const oneWord = !/\s/.test(raw.trim()) || BUSINESS_WORD.test(raw);
    if (oneWord && brand.length >= 3 && domainWords.some((d) => d === brand || (d.length >= 4 && brand.startsWith(d)))) return 'a business';
    if (BUSINESS_WORD.test(raw)) return 'a business';
    if (raw === raw.toUpperCase() && /^[A-Z][A-Z&.' -]+$/.test(raw)) return 'a business';
  }
  return null;
}

/** Whose job a to-do is, as the reader said it: a name other than the owner's means it isn't theirs. Blank means it didn't say. */
export function someoneElsesTodo(who: string | null | undefined): boolean {
  const w = lc(who);
  if (!w || /^(me|i|mine|you|owner|the owner)$/.test(w) || isOwnerSubject(w)) return false;
  // The owner's own pronouns ("him" for an owner who goes by he/him); never they/them, which could be anyone.
  let mine: string[] = [];
  try { const p = getOwner().pronouns; if (p && p.subject !== 'they') mine = [p.subject, p.object, p.possessive].map(lc); } catch { /* none */ }
  return !mine.includes(w);
}

/** The first name a record answers to: "Rivera, Sam" → "sam", "Ms. Lee" → "lee", "Jordan Park" → "jordan". */
export function callName(name: string): string {
  const raw = (name ?? '').trim();
  if (HONORIFIC.test(raw)) return lc(raw.replace(HONORIFIC, '')).split(/\s+/).pop() ?? '';
  if (raw.includes(',')) return lc(raw.split(',')[1]).split(/\s+/)[0] ?? '';
  return lc(raw).split(/\s+/)[0] ?? '';
}

/** How a name sounds, roughly: "Stephan" → "stefan", "Kasey" → "kasei", "Casey" → "kasei". */
export function soundKey(name: string): string {
  let s = lc(name).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
  s = s.replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/q/g, 'k').replace(/x/g, 'ks').replace(/z/g, 's').replace(/([^aeiou])h/g, '$1')
    .replace(/(ee|ea|ie|ey)/g, 'i').replace(/y$/, 'i').replace(/(.)\1+/g, '$1');
  return s.length > 3 ? s.replace(/e$/, '') : s;
}

// Sounds Omi swaps for each other: vowels, p/b/f/v, t/d, k/g/c/q, s/z/c, m/n, l/r.
const SOUND_CLASS = ['aeiouy', 'pbfv', 'td', 'kgcq', 'szc', 'mn', 'lr'];
const sameSound = (x: string, y: string) => SOUND_CLASS.some((c) => c.includes(x) && c.includes(y));
// Letters that drop out when a name is heard: vowels, t, d, h.
const SOFT = new Set([...'aeiouytdh']);

function oneSoundOff(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [...a].map((ch, i) => i).filter((i) => a[i] !== b[i]);
    return diff.length === 1 && sameSound(a[diff[0]], b[diff[0]]);
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < long.length; i++) if (long.slice(0, i) + long.slice(i + 1) === short) return SOFT.has(long[i]);
  return false;
}

/**
 * Could Omi have heard `spoken` when someone said `name`? Same first sound and one sound apart:
 * "Kasey" for "Casey", "Jordon" for "Jordan". Callers also skip a spoken name that is
 * itself someone's first name in the owner's contacts ("Michael" is not a mishearing of "Michele").
 * Two sounds apart is never a match on its own.
 */
export function soundsLike(spoken: string, name: string): boolean {
  const a = soundKey(spoken), b = soundKey(name);
  if (!a || !b || a[0] !== b[0] || Math.min(a.length, b.length) < 3) return false;
  return oneSoundOff(a, b);
}
