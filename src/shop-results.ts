// Shop results by text: the last search in each chat is kept as a numbered list, so the owner can say "save 2",
// "not 3, too pricey", "show 3 again", "recheck 1", "compare my saved" or "add 1 to my cart". Saved results are a
// shortlist per chat with each result's checked price. Each move touches only that person's own taste (the search's
// person, else the owner). Nothing here buys, checks out or messages anyone.
import db from './db.js';
import { ME, noteTaste, notThis, undoNotThis, type NotThisReason } from './taste.js';
import { checkedWords, recheckCard, UNCHECKED_NOTE, type ShopCard } from './shop-search.js';

export type ShownResult = Pick<ShopCard, 'title' | 'store' | 'price' | 'link' | 'checked_at' | 'size_stock' | 'note' | 'brand' | 'unchecked'> & { hidden?: boolean; saved?: boolean; want_size?: string | null };

let ready = false;
export function ensureShopResults(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS shop_searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT NOT NULL DEFAULT 'admin', person TEXT NOT NULL DEFAULT 'me',
    query TEXT NOT NULL, items_json TEXT NOT NULL, why TEXT, at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS shop_searches_group ON shop_searches(group_key, at)');
  db.exec(`CREATE TABLE IF NOT EXISTS shop_saved (
    id INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT NOT NULL DEFAULT 'admin', person TEXT NOT NULL DEFAULT 'me',
    item_json TEXT NOT NULL, link TEXT NOT NULL, saved_at INTEGER NOT NULL, removed_at INTEGER
  )`);
  ready = true;
}

/** Results older than this aren't what "number 2" means. */
const FRESH_MS = 7 * 86_400_000;

/** Keep a search's results as the chat's numbered list. */
export function keepSearch(o: { group: string; person: string; query: string; cards: ShopCard[]; why: string; wantSize?: string | null }, nowMs = Date.now()): number {
  ensureShopResults();
  const items: ShownResult[] = o.cards.map((c) => ({
    title: c.title, store: c.store, price: c.price, link: c.link, checked_at: c.checked_at, size_stock: c.size_stock, note: c.note, brand: c.brand,
    ...(c.unchecked ? { unchecked: true as const } : {}), ...(o.wantSize ? { want_size: o.wantSize } : {}),
  }));
  return Number(db.prepare('INSERT INTO shop_searches (group_key, person, query, items_json, why, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(o.group || 'admin', o.person || ME, o.query.slice(0, 300), JSON.stringify(items), o.why, nowMs).lastInsertRowid);
}

interface SearchRow { id: number; group_key: string; person: string; query: string; items_json: string; at: number }
function latest(group: string, nowMs: number): SearchRow | null {
  ensureShopResults();
  const r = db.prepare('SELECT * FROM shop_searches WHERE group_key = ? ORDER BY at DESC, id DESC LIMIT 1').get(group || 'admin') as SearchRow | undefined;
  return r && nowMs - r.at <= FRESH_MS ? r : null;
}
function put(row: SearchRow, items: ShownResult[]): void { db.prepare('UPDATE shop_searches SET items_json = ? WHERE id = ?').run(JSON.stringify(items), row.id); }

/** The result the owner means by number in this chat's last search. */
export function resultAt(group: string, n: number, nowMs = Date.now()): { item: ShownResult; person: string; search: number } | null {
  const row = latest(group, nowMs);
  const items = row ? (JSON.parse(row.items_json) as ShownResult[]) : [];
  const it = Number.isInteger(n) && n >= 1 ? items[n - 1] : undefined;
  return row && it ? { item: it, person: row.person, search: row.id } : null;
}

/** One result as a text line: "2. Wool Shirt Jacket · Example Store · $88 · M in stock · checked 7:41 AM". */
export function resultLine(c: ShownResult, n: number): string {
  const bits = [c.title, c.store, c.price ?? '', c.size_stock ?? '', c.note ?? '', c.unchecked || !c.checked_at ? '' : checkedWords(c.checked_at)].filter(Boolean);
  return `${n}. ${bits.join(' · ')}\n   ${c.link}`;
}

export type ShopOp = 'save' | 'unsave' | 'not_this' | 'show_again' | 'recheck' | 'compare' | 'saved';
const REASONS = new Set(['price', 'style', 'brand', 'fit']);

/** One move on a result by its number, in plain words back. */
export async function shopMove(o: { group: string; op: ShopOp; n?: number; reason?: string | null }, nowMs = Date.now()): Promise<string> {
  ensureShopResults();
  const group = o.group || 'admin';
  if (o.op === 'compare' || o.op === 'saved') return compareSaved(group);
  const row = latest(group, nowMs);
  if (!row) return 'No recent shopping results in this chat. Search first.';
  const items = JSON.parse(row.items_json) as ShownResult[];
  const i = Number(o.n) - 1;
  const it = items[i];
  if (!it) return `There's no result ${o.n} in the last search (it had ${items.length}).`;
  const who = row.person || ME;
  if (o.op === 'save') {
    if (it.saved) return `${it.title} is already saved.`;
    db.prepare('INSERT INTO shop_saved (group_key, person, item_json, link, saved_at) VALUES (?, ?, ?, ?, ?)').run(group, who, JSON.stringify(it), it.link, nowMs);
    noteTaste(who, 'item_save', `${it.store}|${it.title.toLowerCase()}`, 'saved', 1, nowMs);
    items[i] = { ...it, saved: true }; put(row, items);
    return `Saved ${it.title} (${it.store}${it.price ? `, ${it.price}` : ''}) to the shortlist.`;
  }
  if (o.op === 'unsave') {
    const n = db.prepare('UPDATE shop_saved SET removed_at = ? WHERE group_key = ? AND link = ? AND removed_at IS NULL').run(nowMs, group, it.link).changes;
    db.prepare("DELETE FROM taste WHERE person = ? AND kind = 'item_save' AND value = ?").run(who, `${it.store}|${it.title.toLowerCase()}`);
    const { saved: _s, ...rest } = it; items[i] = rest; put(row, items);
    return n ? `Took ${it.title} off the shortlist.` : `${it.title} wasn't saved.`;
  }
  if (o.op === 'not_this') {
    const reason = o.reason && REASONS.has(o.reason) ? (o.reason as NotThisReason) : null;
    // A reason after an earlier "not this": the reason is added, never a second weak signal.
    if (it.hidden && !reason) return `${it.title} is already left out.`;
    if (it.hidden && reason) { undoNotThis(who, it); }
    notThis(who, { title: it.title, store: it.store, brand: it.brand ?? it.store, price: it.price }, reason, nowMs);
    items[i] = { ...it, hidden: true }; put(row, items);
    return `Left out ${it.title}${reason ? ` (${reason})` : ''}; later searches${who === ME ? '' : ` for ${who}`} rank it lower.`;
  }
  if (o.op === 'show_again') {
    if (!it.hidden) return `${it.title} wasn't left out.`;
    undoNotThis(who, it);
    const { hidden: _h, ...rest } = it; items[i] = rest; put(row, items);
    return `Showing ${it.title} again.`;
  }
  if (o.op === 'recheck') {
    const r = await recheckCard({ link: it.link, checked_at: it.checked_at }, nowMs);
    if (!r.ok) return `${it.title}: ${r.line}.`;
    const note = it.unchecked && it.note ? it.note.replace(new RegExp(`${UNCHECKED_NOTE}(?: · )?`), '') || null : it.note;
    const { unchecked: _u, ...rest } = it;
    items[i] = { ...rest, price: r.price ?? it.price, checked_at: r.checked_at, note, ...(r.inStock === false ? { size_stock: 'Sold out' } : {}) }; put(row, items);
    const sold = r.inStock === false ? ' It shows sold out.' : '';
    return `${it.title}: ${r.price && r.price !== it.price ? `now ${r.price}` : 'same price'}, checked just now.${sold}`;
  }
  return 'Not a result move.';
}

/** The saved ones side by side, as text. */
export function compareSaved(group: string): string {
  ensureShopResults();
  const saved = (db.prepare('SELECT item_json FROM shop_saved WHERE group_key = ? AND removed_at IS NULL ORDER BY saved_at DESC LIMIT 8').all(group || 'admin') as Array<{ item_json: string }>)
    .map((r) => JSON.parse(r.item_json) as ShownResult);
  if (!saved.length) return 'Nothing saved yet. Say "save 2" after a search.';
  if (saved.length < 2) return `Only one saved so far: ${resultLine(saved[0], 1).replace(/^1\. /, '')}`;
  return `Your ${saved.length} saved, side by side:\n${saved.map((s, i) => resultLine(s, i + 1)).join('\n')}`;
}
