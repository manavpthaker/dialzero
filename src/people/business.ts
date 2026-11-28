// People linking: which contact rows are businesses. Contacts hold stores, banks, labs and short codes saved as
// people; a business never becomes a person node and is never counted as someone the owner talks to. Rules only, no model.
//   The mark: person_attributes key 'business' ('yes' by the rule; 'yes' or 'no' by the owner, whose answer always
//   wins), and people.relationship = 'company' where it was empty (the existing flag: search and the things index
//   already skip those rows). `npm run people:link -- --businesses` writes the marks (dry by default); until then
//   isBusinessPerson() reads the same rule live. `--undo-businesses` takes the rule's marks back.
import db from '../db.js';
import { canonicalPerson, ensureIdentity, isoNow, nodeKind, normalizeName, notAPerson, personName, NODE_BASE } from './identity.js';

/** Words that make a name a company whatever else it says. */
const LEGAL = /\b(inc|incorporated|llc|l l c|pllc|ltd|limited|corp|corporation|co|company|lp|llp|plc|gmbh)\b/;
/** Words a business name carries. Some are also surnames ("Church", "Bank"), so a person's own signs can outweigh them. */
const ORG = /\b(labs?|laboratory|laboratories|pharmacy|pharmacies|drugstore|bank|banking|credit union|financial|finance|lending|loans?|mortgage|insurance|clinic|dental|dentistry|orthodontics?|pediatrics?|medical|healthcare|health|hospital|urgent care|physicians|diagnostics|radiology|imaging|veterinary|fitness|gym|services?|solutions|systems|technologies|technology|software|digital|media|studios?|store|stores|shop|shoppe|market|supermarket|grocery|restaurant|pizzeria|pizza|cafe|bakery|deli|grill|diner|kitchen|salon|spa|barbershop|realty|realtors|properties|property management|apartments?|leasing|construction|roofing|plumbing|heating|hvac|electric|landscaping|cleaners|cleaning|movers|moving|storage|auto|motors|dealership|garage|repair|airlines?|airways|hotel|motel|resort|school|schools|academy|university|college|daycare|church|club|league|soccer|foundation|association|institute|center|centre|group|partners|associates|agency|consulting|advisors|capital|payments?|support|billing|customer service|help desk|helpdesk|department|dept|township|county|city of|division|public works|utilities|energy|telecom|wireless|cable|post office|delivery|logistics|shipping|rewards|alerts?|notifications?|reservations|appointments|pharma|wellness|therapy center|rehab|optical|optometry|eyecare|cuisine|mechanical)\b/;
/** Well-known national brands that show up saved as contacts. Matched as the whole name or its first words. */
const BRANDS = ['labcorp', 'quest diagnostics', 'affirm', 'klarna', 'afterpay', 'paypal', 'venmo', 'zelle', 'cash app', 'amazon', 'amazon com', 'google', 'apple', 'microsoft',
  'github', 'vercel', 'stripe', 'twilio', 'cloudflare', 'netflix', 'spotify', 'hulu', 'disney', 'youtube', 'audible', 'uber', 'uber eats', 'lyft', 'doordash', 'grubhub', 'seamless',
  'instacart', 'gopuff', 'postmates', 'airbnb', 'expedia', 'booking com', 'jetblue', 'american airlines', 'united airlines', 'delta', 'southwest', 'marriott', 'hilton', 'hertz', 'avis', 'turo',
  'chase', 'capital one', 'wells fargo', 'bank of america', 'citi', 'citibank', 'american express', 'amex', 'discover', 'sofi', 'chime', 'robinhood', 'coinbase',
  'fidelity', 'vanguard', 'schwab', 'charles schwab', 'lendingclub', 'credit karma', 'experian', 'equifax', 'transunion', 'intuit', 'turbotax',
  'h r block', 'verizon', 'at t', 'att', 't mobile', 'comcast', 'xfinity', 'optimum', 'spectrum', 'usps', 'ups',
  'fedex', 'dhl', 'cvs', 'walgreens', 'rite aid', 'target', 'walmart', 'costco', 'home depot', 'lowes', 'ikea', 'best buy', 'whole foods', 'trader joes',
  'starbucks', 'dunkin', 'chipotle', 'mcdonalds', 'etsy', 'shopify', 'linkedin', 'facebook', 'meta', 'instagram', 'tiktok', 'zocdoc', 'kaiser', 'aetna', 'cigna',
  'humana', 'unitedhealthcare', 'optum', 'geico', 'state farm', 'progressive', 'allstate', 'la fitness', 'planet fitness', 'indeed',
  'ziprecruiter', 'glassdoor', 'workday', 'gusto', 'adp', 'paychex', 'rippling', 'brex', 'ramp', 'mercury', 'notion', 'slack', 'zoom', 'dropbox', 'adobe', 'openai', 'anthropic',
  'calendly', 'squarespace', 'wix', 'godaddy', 'namecheap', 'mailchimp', 'hubspot', 'salesforce', 'peloton', 'nike', 'adidas', 'macys', 'kohls', 'nordstrom', 'sephora', 'ulta',
  'wayfair', 'chewy', 'petco', 'petsmart', 'beehiiv', 'substack'];
/** Brands that are also first names ("Chase", "Mercury"): the whole name only, and only with no phone of a person. */
const NAME_BRANDS = new Set(['chase', 'discover', 'target', 'mercury', 'ramp', 'chime', 'notion', 'slack', 'zoom', 'apple', 'meta', 'indeed', 'southwest', 'spectrum', 'optimum', 'progressive', 'fidelity', 'citi', 'avis', 'delta']);
const TOLL_FREE = /^\+1(800|888|877|866|855|844|833)\d{7}$/;
const WEBMAIL = /@(gmail|googlemail|yahoo|hotmail|outlook|icloud|me|mac|aol|msn|live|proton|protonmail)\.(com|me)$/;
const PERSONAL_REL = /\b(friend|family|spouse|partner|wife|husband|mother|father|mom|dad|parent|child|son|daughter|brother|sister|sibling|cousin|aunt|uncle|grand\w*|in-?law|neighbou?r|colleague|coworker|co-worker|classmate|babysitter|nanny|teacher|boss|mentor)\b/i;
const PERSON_EDGE = new Set(['mother', 'father', 'parent', 'child', 'spouse', 'sibling', 'friend', 'neighbor', 'colleague', 'partner']);
const TITLED = /^(dr|mr|mrs|ms|miss|prof|rev|fr)\b/;

interface Row { id: number; name: string; company: string | null; relationship: string | null }
const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
function rowOf(id: number): Row | null {
  if (id >= NODE_BASE) return { id, name: personName(id), company: null, relationship: null };
  try { return (db.prepare('SELECT id, name, company, relationship FROM people WHERE id = ?').get(id) as Row | undefined) ?? null; } catch { return null; }
}
function idsOf(id: number): Array<{ type: string; value_norm: string }> {
  try { return db.prepare('SELECT type, value_norm FROM person_identifiers WHERE person_id = ?').all(id) as Array<{ type: string; value_norm: string }>; } catch { return []; }
}
/** The owner's answer or an earlier mark: 'yes', 'no', or null. */
export function businessMark(id: number): { value: 'yes' | 'no'; by: string } | null {
  ensureIdentity();
  const r = db.prepare("SELECT value, set_by FROM person_attributes WHERE person_id = ? AND key = 'business'").get(id) as { value: string; set_by: string } | undefined;
  return r && (r.value === 'yes' || r.value === 'no') ? { value: r.value, by: r.set_by } : null;
}
/** The owner says this contact is (or isn't) a business. Wins over the rule both ways. */
export function setBusinessMark(id: number, yes: boolean): void {
  ensureIdentity();
  db.prepare("INSERT INTO person_attributes (person_id, key, value, source, set_by, set_at) VALUES (?, 'business', ?, 'owner', 'owner', ?) ON CONFLICT (person_id, key) DO UPDATE SET value = excluded.value, source = excluded.source, set_by = excluded.set_by, set_at = excluded.set_at")
    .run(canonicalPerson(id), yes ? 'yes' : 'no', isoNow());
  resetBusinessCache();
}

/**
 * Why a contact row (or person node) is a business, or null when it's a person. A person's own signs come first: the
 * owner's answer, a personal relationship, a family or friend edge, a title ("Dr. …"). Then the business signs: a legal
 * word, a known brand, a short code or only a toll-free number, a web address or slug for a name, or a business word
 * (unless a person's own mail says otherwise: "Lee Bank" writing from leebank@gmail.com is Lee).
 */
export function businessReason(personId: number): string | null {
  ensureIdentity();
  const id = canonicalPerson(personId);
  const kind = nodeKind(id);
  if (kind !== 'person') return `a${kind === 'org' ? 'n org' : ' project'} node`;
  const mark = businessMark(id);
  if (mark?.value === 'no') return null;
  if (mark?.value === 'yes' && mark.by === 'owner') return 'the owner said it is a business';
  const row = rowOf(id);
  if (!row) return null;
  const rel = (row.relationship ?? '').trim().toLowerCase();
  if (/^(company|business)\b/.test(rel)) return `relationship "${rel}"`;
  if (rel && PERSONAL_REL.test(rel)) return null;
  try {
    const edges = db.prepare('SELECT rel FROM person_edges WHERE from_person = ? OR to_person = ?').all(id, id) as Array<{ rel: string }>;
    if (edges.some((e) => PERSON_EDGE.has(e.rel))) return null;
  } catch { /* no edges table */ }
  // "Pat (Example Painting)": the company in brackets is where a person works, not what they are.
  const raw = row.name.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const n = normalizeName(raw);
  if (!n) return null;
  // A person's own name first ("Pat Lee - Example HVAC", "Sam Ortiz AT&T"): a person at a company, not a company.
  const personFirst = /^[A-Z][a-z'’-]+(?: [A-Z][a-z'’-]+)? (?:-|–|,|\|) /.test(raw) || (/^[A-Z][a-z'’-]+ [A-Z][a-z'’-]+ (?:[A-Z]{2,}|[A-Z]+&[A-Za-z]+)\b/.test(raw) && !/^[A-Z][a-z'’-]+ [A-Z][a-z'’-]+ (?:LLC|INC|LTD|LLP|PLLC|PC|PA|CORP|CO)\b/i.test(raw));
  const legal = n.match(LEGAL);
  if (legal && !personFirst) return `name word "${legal[1]}"`;
  if (TITLED.test(n)) return null;
  const ids = idsOf(id);
  const phones = ids.filter((x) => x.type === 'phone').map((x) => x.value_norm);
  const mails = ids.filter((x) => x.type === 'email').map((x) => x.value_norm.toLowerCase());
  const short = ids.find((x) => x.type === 'handle' && /^\d{3,6}$/.test(x.value_norm));
  for (const b of BRANDS) {
    if (n === b) { if (!NAME_BRANDS.has(b) || !phones.some((p) => !TOLL_FREE.test(p))) return `brand "${b}"`; continue; }
    if (!NAME_BRANDS.has(b) && n.startsWith(`${b} `)) return `brand "${b}"`;
  }
  // A name that is an email address at webmail or a family domain is a person who never set a name.
  const asMail = /^[^\s@]+@([^\s@]+)$/.exec(raw.trim());
  if (asMail && (WEBMAIL.test(raw.trim().toLowerCase()) || /famil(y|ies)|home\b/i.test(asMail[1]))) return null;
  if (/\.(com|net|org|io|ai|co|app)\b/i.test(raw) || /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(raw)) return 'a web address or slug for a name';
  // "The company field is its name" is not a sign: a person's own practice looks the same as a shop.
  if (short) return `a short code (${short.value_norm})`;
  if (phones.length && phones.every((p) => TOLL_FREE.test(p))) return 'only a toll-free number';
  // A person's own address is often just their name, and people write from newsletters and tools too: neither is a sign.
  const word = n.match(ORG);
  if (word && !personFirst) {
    // A business word that's also a surname, on a two-word name that writes from its own personal mail: a person.
    const toks = n.split(' ');
    const first = toks[0];
    const personal = mails.some((m) => WEBMAIL.test(m) && m.split('@')[0].includes(first));
    if (toks.length === 2 && toks[1] === word[1] && personal) return null;
    return `name word "${word[1]}"`;
  }
  return null;
}

/** The name alone reads as a business (a legal word, a known brand, a web address, a business word): for someone not
 *  saved yet, with no contact row to read. A person's own name first ("Pat Lee - Example HVAC") is a person. */
export function businessNameReason(rawName: string): string | null {
  const raw = rawName.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const n = normalizeName(raw);
  if (!n) return null;
  const personFirst = /^[A-Z][a-z'’-]+(?: [A-Z][a-z'’-]+)? (?:-|–|,|\|) /.test(raw);
  const legal = n.match(LEGAL);
  if (legal && !personFirst) return `name word "${legal[1]}"`;
  if (TITLED.test(n)) return null;
  for (const b of BRANDS) if (n === b ? !NAME_BRANDS.has(b) : (!NAME_BRANDS.has(b) && n.startsWith(`${b} `))) return `brand "${b}"`;
  if (/\.(com|net|org|io|ai|co|app)\b/i.test(raw) || /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(raw)) return 'a web address or slug for a name';
  const word = n.match(ORG);
  if (word && !personFirst && !(n.split(' ').length === 2 && n.split(' ')[1] === word[1])) return `name word "${word[1]}"`;
  return null;
}

const cache = new Map<number, boolean>();
export function resetBusinessCache(): void { cache.clear(); }
/** A business, an org or a project: never a person node, never someone the owner talks to. Never throws (false on error). */
export function isBusinessPerson(personId: number): boolean {
  try {
    const id = canonicalPerson(personId);
    if (cache.has(id)) return cache.get(id)!;
    const mark = businessMark(id);
    const v = mark ? mark.value === 'yes' : !!businessReason(id);
    if (cache.size > 5000) cache.clear();
    cache.set(id, v);
    return v;
  } catch { return false; }
}

export interface BusinessHit { id: number; name: string; why: string }
/** Every live contact row (and person node) the rule calls a business that isn't marked yet. */
export function businessCandidates(): BusinessHit[] {
  ensureIdentity();
  const out: BusinessHit[] = [];
  const rows = [
    ...(hasTable('people') ? db.prepare('SELECT id, name FROM people ORDER BY id').all() as Array<{ id: number; name: string }> : []),
    ...(db.prepare("SELECT id, name FROM person_nodes WHERE kind = 'person' ORDER BY id").all() as Array<{ id: number; name: string }>),
  ];
  for (const r of rows) {
    if (notAPerson(r.id) || canonicalPerson(r.id) !== r.id) continue;
    if (businessMark(r.id)) continue;
    const why = businessReason(r.id);
    if (why) out.push({ id: r.id, name: r.name, why });
  }
  return out;
}
/** Write the marks. Returns how many rows were marked and how many relationship fields were set. Safe to rerun. */
export function markBusinesses(hits: BusinessHit[]): { marked: number; relationship: number } {
  ensureIdentity();
  let marked = 0, relationship = 0;
  const now = isoNow();
  db.transaction(() => {
    for (const h of hits) {
      if (businessMark(h.id)) continue;
      const rel = h.id < NODE_BASE ? db.prepare("UPDATE people SET relationship = 'company' WHERE id = ? AND COALESCE(TRIM(relationship), '') = ''").run(h.id).changes : 0;
      db.prepare("INSERT OR IGNORE INTO person_attributes (person_id, key, value, source, set_by, set_at) VALUES (?, 'business', 'yes', ?, 'rule', ?)")
        .run(h.id, `${rel ? 'rule (relationship set)' : 'rule'}: ${h.why}`.slice(0, 300), now);
      marked++; relationship += rel;
    }
  })();
  resetBusinessCache();
  return { marked, relationship };
}
/** Take the rule's marks back (the owner's own answers stay): the attribute, and the relationship the rule set. */
export function unmarkBusinesses(): { unmarked: number } {
  ensureIdentity();
  let unmarked = 0;
  db.transaction(() => {
    for (const r of db.prepare("SELECT person_id, source FROM person_attributes WHERE key = 'business' AND set_by = 'rule'").all() as Array<{ person_id: number; source: string }>) {
      if (r.source.startsWith('rule (relationship set)')) db.prepare("UPDATE people SET relationship = NULL WHERE id = ? AND relationship = 'company'").run(r.person_id);
      db.prepare("DELETE FROM person_attributes WHERE person_id = ? AND key = 'business' AND set_by = 'rule'").run(r.person_id);
      unmarked++;
    }
  })();
  resetBusinessCache();
  return { unmarked };
}
export function markedBusinessCount(): number {
  ensureIdentity();
  return (db.prepare("SELECT COUNT(*) AS n FROM person_attributes WHERE key = 'business' AND value = 'yes'").get() as { n: number }).n;
}
