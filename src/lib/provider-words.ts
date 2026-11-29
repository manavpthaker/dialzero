// What the owner typed when asked who to book with ("Example Barber Shop on Main St. I've been going there for
// years"). Rules only, no model: the place's name, the town, a person to ask for, a number, and whether they said
// it's their regular place. Plus the "is it near home" check, so a place from a city they moved away from is never
// offered. Pure: no DB, no imports with side effects.

export interface ProviderWords {
  /** "Example Barber Shop": the place (or person) named, without the town or the story. */
  name: string;
  /** "Springfield": the town they said it's in. */
  town?: string;
  /** "Sam" in "book it with Sam": who to ask for there. */
  person?: string;
  /** Ten digits, when they typed a number. */
  digits?: string;
  /** They said it's where they always go ("been going for 4 years", "my barber"). */
  regular: boolean;
}

const REGULAR = /\b(been going|go(ing)? there|always go|i (always |usually )?go to|my (usual|regular|normal)|where i go|for (\d+|a few|many|years|ages)\s*(years?|yrs?)?|years now|every time|usual (place|spot|guy|one)|my (barber|dentist|doctor|stylist|salon|mechanic|vet))\b/i;
/** Sentences that are only the story, not the who. */
const STORY = /^(this|that|it'?s|it is|been|i'?ve|i have|they'?re|he'?s|she'?s|please|thanks|thank you)\b/i;
const LEAD_IN = /^(ok(ay)?|yes|no|actually|so|um+|well)[,\s]+|^(please\s+)?(book( it)?|schedule( it)?|make( it)?|call|try|use|go)\s+(it\s+)?(with|at)?\s*|^(with|at|it'?s|it is|my (barber|dentist|doctor|guy|place|salon|stylist) is|i go to|go to|the one (at|on))\s+/i;
const US_STATE_CODES = 'AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY';
/** A state at the end of a town ("Springfield, IL"), dropped from the town. */
const STATES = new RegExp(`,?\\s*\\b(${US_STATE_CODES})\\b\\.?$`, 'i');
const FILLER = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'on', 'at', 'with', 'for', 'my', 'his', 'her', 'their', 'to', 'it', 'is', 'inc', 'llc', 'co', 'please', 'book', 'use', 'website', 'site', 'online', 'call', 'them', 'there', 'one', 'place', 'shop', 'store']);

const clean = (s: string) => s.replace(/\s+/g, ' ').replace(/^[\s,.;:!-]+|[\s,.;:!?-]+$/g, '').trim();

/** Pull the who out of a free-text answer. Null when there's nothing that could be a name or number. */
export function parseProviderWords(text: string): ProviderWords | null {
  const raw = text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const regular = REGULAR.test(raw);
  const digitsMatch = raw.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
  const digits = digitsMatch ? digitsMatch[0].replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') : undefined;
  const noNumber = digitsMatch ? raw.replace(digitsMatch[0], ' ') : raw;

  // "Ask for Sam", "with Sam": a person at the place.
  let person = noNumber.match(/\bask(?:ing)? for ([A-Z][a-z]+)\b/)?.[1]
    ?? noNumber.match(/^(?:please\s+)?(?:book(?: it)?|schedule(?: it)?|make(?: it)?)\s+with ([A-Z][a-z]+)\b/i)?.[1];
  if (person) person = person.charAt(0).toUpperCase() + person.slice(1).toLowerCase();

  // The sentence that names the place: the first one that isn't only the story.
  const sentences = noNumber.split(/(?<=[.!?;])\s+|\s+-\s+|\n/).map(clean).filter(Boolean);
  let pick = '';
  for (const s of sentences) {
    if (STORY.test(s)) continue;
    let t = s.replace(/\bask(?:ing)? for [A-Z][a-z]+\b/, '').trim();
    for (let i = 0; i < 3; i++) t = t.replace(LEAD_IN, '').trim();
    // "Use the website for example cuts": the name is what comes after.
    t = t.replace(/^(the )?(website|site|app|online booking)\s+(for|of|at)\s+/i, '');
    if (person) t = t.replace(new RegExp(`^${person}\\b\\s*(?:(?:at|from)\\s+)?`, 'i'), '').trim();
    if (clean(t)) { pick = t; break; }
  }

  // "... in Springfield", "... on Main St", "..., Springfield IL": the town comes off the name.
  // "Example Cuts in springfield, I go there now": the story after a comma comes off.
  pick = pick.split(/,\s+/).filter((c, i) => i === 0 || !(/^(i|i'?m|im|we|this|that|it|been|they|he|she|and)\b/i.test(c) || REGULAR.test(c))).join(', ');
  let name = pick;
  let town: string | undefined;
  const inTown = name.match(/^(.*?)\s+(?:in|near|by|over in|out in)\s+([A-Za-z][A-Za-z .'-]*?)\s*$/i);
  if (inTown && inTown[1].trim().length >= 2) { name = inTown[1]; town = inTown[2]; }
  else {
    const comma = name.match(/^(.*?),\s*([A-Za-z][A-Za-z .'-]*?)\s*$/);
    if (comma && comma[1].trim().split(/\s+/).length >= 1 && comma[2].split(/\s+/).length <= 3) { name = comma[1]; town = comma[2]; }
  }
  name = clean(name.replace(/\s+(on|at)\s+(\d+\s+)?[A-Z]?\w+\s+(ave|avenue|st|street|rd|road|blvd|hwy|highway|pl|place|ln|lane|dr|drive)\b.*$/i, '').replace(/\s+(this|that|it)\b.*$/i, ''));
  // "Sam at Example Cuts": a person at a place.
  const at = name.match(/^([A-Z][a-z]+)\s+(?:at|from)\s+(.{2,})$/);
  if (at) { person = person ?? at[1]; name = at[2]; }
  if (/^(call|book|use|try|text|go)$/i.test(name)) name = '';
  if (town) {
    town = clean(town.replace(STATES, ''));
    town = town ? town.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ') : undefined;
  }
  if (person && (!name || name.toLowerCase() === person.toLowerCase())) name = person;
  if ((!name || name.length < 2) && !digits) return null;
  return { name, ...(town ? { town } : {}), ...(person ? { person } : {}), ...(digits ? { digits } : {}), regular };
}

/** The words that pick the place out: "Example Barbershop" → ["example"] when "barbershop" is a kind word. */
export function keyTokens(name: string, kind?: RegExp): string[] {
  return name.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w) && !(kind && kind.test(w)));
}

/** Edits from one word to the other (small words only; "exmaple" ~ "example"). */
function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // A swap of two letters counts as one.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Same word, allowing a typo in longer words. */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 6 && b.length >= 6) return distance(a, b) <= (Math.min(a.length, b.length) >= 8 ? 2 : 1);
  return false;
}

/** How well a contact's name/company matches the words: the share of the key words found (0-1). */
export function matchScore(want: string[], name: string, company?: string | null): number {
  if (!want.length) return 0;
  const have = `${name} ${company ?? ''}`.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  const hit = want.filter((w) => have.some((h) => sameWord(w, h) || (w.length >= 5 && h.startsWith(w))));
  return hit.length / want.length;
}

// ── Near home ──────────────────────────────────────────────────────────────

const TOLL_FREE = /^8(00|33|44|55|66|77|88)$/;
const STATE_NAMES: Record<string, string> = {
  Alabama: 'AL', Alaska: 'AK', Arizona: 'AZ', Arkansas: 'AR', California: 'CA', Colorado: 'CO', Connecticut: 'CT', Delaware: 'DE',
  Florida: 'FL', Georgia: 'GA', Hawaii: 'HI', Idaho: 'ID', Illinois: 'IL', Indiana: 'IN', Iowa: 'IA', Kansas: 'KS', Kentucky: 'KY',
  Louisiana: 'LA', Maine: 'ME', Maryland: 'MD', Massachusetts: 'MA', Michigan: 'MI', Minnesota: 'MN', Mississippi: 'MS', Missouri: 'MO',
  Montana: 'MT', Nebraska: 'NE', Nevada: 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM', 'New York': 'NY',
  'North Carolina': 'NC', 'North Dakota': 'ND', Ohio: 'OH', Oklahoma: 'OK', Oregon: 'OR', Pennsylvania: 'PA', 'Rhode Island': 'RI',
  'South Carolina': 'SC', 'South Dakota': 'SD', Tennessee: 'TN', Texas: 'TX', Utah: 'UT', Vermont: 'VT', Virginia: 'VA',
  Washington: 'WA', 'West Virginia': 'WV', Wisconsin: 'WI', Wyoming: 'WY',
};
const STATE_IN = new RegExp(`\\b(?:,\\s*|\\s)(${US_STATE_CODES}|${Object.keys(STATE_NAMES).join('|')})\\b\\.?\\s*(\\d{5})?`);

/** The state an address is in ("12 Main St, Springfield, Illinois 62701" → "IL"), or null. */
export function stateOf(address: string): string | null {
  const m = address.match(STATE_IN);
  if (!m) return null;
  return STATE_NAMES[m[1]] ?? m[1].toUpperCase();
}

/**
 * Area codes near home (HOME_AREA_CODES, comma list). Empty → no area-code check: a cell number's area code often
 * says where someone lived years ago, not where they live, so it is never guessed from the owner's phone.
 */
export function homeAreaCodes(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.HOME_AREA_CODES ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d{3}$/.test(s));
}

/**
 * Is this place near home? An address wins when there is one and the home state is known (same state as home);
 * else the phone's area code against homeAreaCodes(). Toll-free numbers, and a home with nothing known about it,
 * say nothing either way, so they pass.
 */
export function nearHome(phone: string, opts: { address?: string | null; homeState?: string | null; areaCodes?: string[] } = {}): boolean {
  const st = opts.address ? stateOf(opts.address) : null;
  if (st && opts.homeState) return st === opts.homeState.toUpperCase();
  const ten = phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (ten.length !== 10) return true;
  const ac = ten.slice(0, 3);
  if (TOLL_FREE.test(ac)) return true;
  const codes = opts.areaCodes ?? homeAreaCodes();
  return !codes.length || codes.includes(ac);
}
