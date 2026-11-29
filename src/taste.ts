// Taste memory for shopping: what the owner likes and passes on, their sizes and budgets, kept per person. They may
// shop for someone else too ("rain boots for Sam", "a gift for mom"), and an ask for someone else uses that person's
// sizes, never the owner's, and never writes to the owner's taste. The person is kept as the words they used ("sam",
// "mom", "the kids"), never matched to a contact. Sizes and budgets come only from the owner's own words (shop_taste),
// and stay on this Mac: ranking reads them, nothing sends them to a site. A Save or a Not this writes to it; Not this
// with no reason is a weak signal on that one item, so one pass never turns into a brand pass. Plain code, no model.
import db from './db.js';

export type TasteKind = 'size' | 'budget' | 'brand_like' | 'brand_pass' | 'style_pass' | 'price_pass' | 'fit_pass' | 'item_pass' | 'item_save';
export type TasteSource = 'said' | 'saved' | 'not_this';
export const ME = 'me';
/** Not this with a reason counts this much; with none, only this much, and only on the item. */
export const WEAK = 0.2, STRONG = 1;
/** Two reasoned brand passes make a brand a pass in ranking. */
const BRAND_PASS_AT = 2;

let ready = false;
export function ensureTaste(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS taste (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'me',
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1,
    source TEXT NOT NULL,
    at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS taste_person ON taste(person, kind)');
  ready = true;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Who an ask is for: "for Sam", "gift for mom", "for the kids", "Sam's size" → that person's words; else the owner. */
export function personFor(ask: string): string {
  const t = ask.replace(/[’']/g, "'");
  const m = t.match(/\b(?:for|gift for|present for|birthday (?:gift|present) for)\s+(?:my\s+)?((?:the\s+)?[A-Z][a-z]+|kids|the kids|mom|dad|wife|husband|partner|son|daughter|baby)\b/)
    ?? t.match(/\b([A-Z][a-z]+)'s\s+(?:size|sizes|shoes|clothes|birthday)\b/);
  if (!m) return ME;
  const who = norm(m[1]);
  return !who || who === 'me' || who === 'myself' || /^(?:under|over|about|around|less|the)$/.test(who) ? ME : who;
}

/** The person key for words the model passed ("Sam", "the kids"); blank or "me" is the owner. */
export function personKey(words: unknown): string {
  const w = typeof words === 'string' ? norm(words) : '';
  return !w || w === 'me' || w === 'myself' || w === 'owner' ? ME : w.slice(0, 40);
}

/** Keep one signal. A signal about someone else is kept under them; the owner's stays theirs. */
export function noteTaste(person: string, kind: TasteKind, value: string, source: TasteSource, weight = STRONG, nowMs = Date.now()): void {
  ensureTaste();
  const v = value.trim().slice(0, 120);
  if (!v) return;
  // A size or budget replaces the last one of its category; the rest add up.
  if (kind === 'size' || kind === 'budget') {
    const cat = v.split(':')[0];
    db.prepare('DELETE FROM taste WHERE person = ? AND kind = ? AND (value = ? OR value LIKE ?)').run(person || ME, kind, v, `${cat}:%`);
  }
  db.prepare('INSERT INTO taste (person, kind, value, weight, source, at) VALUES (?, ?, ?, ?, ?, ?)').run(person || ME, kind, v, weight, source, nowMs);
}

export type NotThisReason = 'price' | 'style' | 'brand' | 'fit' | null;
/** Not this on a result. No reason: a weak pass on that one item. A reason: the item, plus the thing named. */
export function notThis(person: string, card: { title: string; store?: string | null; brand?: string | null; price?: string | null }, reason: NotThisReason, nowMs = Date.now()): void {
  const item = `${card.store ?? ''}|${norm(card.title)}`;
  noteTaste(person, 'item_pass', item, 'not_this', reason ? STRONG : WEAK, nowMs);
  if (reason === 'brand') noteTaste(person, 'brand_pass', norm(card.brand || card.store || ''), 'not_this', STRONG, nowMs);
  if (reason === 'price' && card.price) noteTaste(person, 'price_pass', card.price, 'not_this', STRONG, nowMs);
  if (reason === 'style') noteTaste(person, 'style_pass', norm(card.title), 'not_this', STRONG, nowMs);
  if (reason === 'fit') noteTaste(person, 'fit_pass', norm(card.title), 'not_this', STRONG, nowMs);
}

/** Take back the signals one Not this wrote (show it again). */
export function undoNotThis(person: string, card: { title: string; store?: string | null }): number {
  ensureTaste();
  const t = norm(card.title);
  return db.prepare("DELETE FROM taste WHERE person = ? AND source = 'not_this' AND (value = ? OR value = ?)").run(person || ME, `${card.store ?? ''}|${t}`, t).changes;
}

export interface Taste {
  person: string;
  sizes: Record<string, string>;
  budget: Record<string, number>;
  likes: string[];
  passes: string[];
  itemPasses: Map<string, number>;
  stylePasses: string[];
}

/** What's known for this person (the owner by default). */
export function tasteFor(person = ME): Taste {
  ensureTaste();
  const rows = db.prepare('SELECT kind, value, weight, source FROM taste WHERE person = ? ORDER BY at, id').all(person || ME) as Array<{ kind: TasteKind; value: string; weight: number; source: TasteSource }>;
  const t: Taste = { person: person || ME, sizes: {}, budget: {}, likes: [], passes: [], itemPasses: new Map(), stylePasses: [] };
  const brandPass = new Map<string, number>();
  for (const r of rows) {
    if (r.kind === 'size') { const [cat, ...v] = r.value.split(':'); t.sizes[cat] = v.join(':') || cat; }
    if (r.kind === 'budget') { const [cat, n] = r.value.split(':'); const x = Number(n); if (Number.isFinite(x)) t.budget[cat] = x; }
    if (r.kind === 'brand_like' && !t.likes.includes(r.value)) t.likes.push(r.value);
    if (r.kind === 'brand_pass') brandPass.set(r.value, (brandPass.get(r.value) ?? 0) + r.weight);
    if (r.kind === 'item_pass') t.itemPasses.set(r.value, (t.itemPasses.get(r.value) ?? 0) + r.weight);
    if (r.kind === 'style_pass') t.stylePasses.push(r.value);
  }
  // A brand the owner said they pass on counts at once; one Not this with Brand needs a second before it does.
  for (const r of rows) if (r.kind === 'brand_pass' && r.source !== 'not_this') brandPass.set(r.value, BRAND_PASS_AT);
  t.passes = [...brandPass].filter(([, w]) => w >= BRAND_PASS_AT).map(([b]) => b);
  return t;
}

/** "Forget my sizes", "forget Sam's taste": wipe one person's taste, or one kind of it. */
export function forgetTaste(person = ME, kind?: TasteKind): number {
  ensureTaste();
  return kind
    ? db.prepare('DELETE FROM taste WHERE person = ? AND kind = ?').run(person || ME, kind).changes
    : db.prepare('DELETE FROM taste WHERE person = ?').run(person || ME).changes;
}

/** The size category of an item or an ask: outerwear, top, bottom, shoe, dress. */
export function sizeCategory(words: string): string {
  const w = words.toLowerCase();
  if (/\b(overshirts?|shackets?|jackets?|coats?|parkas?|outerwear|anoraks?|vests?|blazers?)\b/.test(w)) return 'outerwear';
  if (/\b(shoes?|sneakers?|boots?|loafers?|sandals?)\b/.test(w)) return 'shoe';
  if (/\b(pants|jeans|chinos|trousers|shorts|joggers|leggings)\b/.test(w)) return 'bottom';
  if (/\b(dress|dresses|skirts?)\b/.test(w)) return 'dress';
  return 'top';
}

/** The person's size for this item or ask: its category's, else outerwear falls back to tops. */
export function sizeFor(t: Taste, words: string): string | null {
  const cat = sizeCategory(words);
  return t.sizes[cat] ?? (cat === 'outerwear' ? t.sizes.top : undefined) ?? null;
}

/** One line on what's kept for this person ("Your taste: sizes: top M, shoe 10; budget: top $90."). */
export function tasteLine(person = ME): string {
  const t = tasteFor(person);
  const who = person === ME ? 'Your' : `${person.charAt(0).toUpperCase()}${person.slice(1)}'s`;
  const parts = [
    Object.keys(t.sizes).length ? `sizes: ${Object.entries(t.sizes).map(([k, v]) => `${k} ${v}`).join(', ')}` : '',
    Object.keys(t.budget).length ? `budget: ${Object.entries(t.budget).map(([k, v]) => `${k} $${v}`).join(', ')}` : '',
    t.likes.length ? `likes ${t.likes.join(', ')}` : '',
    t.passes.length ? `passes on ${t.passes.join(', ')}` : '',
  ].filter(Boolean);
  return parts.length ? `${who} taste: ${parts.join('; ')}.` : `Nothing kept for ${person === ME ? 'you' : person} yet.`;
}
