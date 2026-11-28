// Instacart receipts close the loop on the Groceries list. A delivered order's receipt (from
// orders@instacart.com, read through the configured email source) checks off the lines it bought
// and clears the ones of that store the owner took off at checkout, so the next cart can't buy
// them again. A line for a later trip stays unless it was bought. Each receipt is also kept as an
// order row: store, total, tip and fees. Start key `instacart-receipts` (browser module);
// INSTACART_RECEIPTS=off stops it.

import db, {
  archiveFamilyListItem,
  completeFamilyListItem,
  listFamilyListItems,
  getFamilyListByName,
  type FamilyListItem,
} from './db.js';
import { storeOf } from './lib/grocery-trips.js';
import { scheduleCron } from './lib/cron.js';

export interface Receipt { store: string; items: string[]; unavailable: string[]; complete: boolean; total: number | null; tip: number | null; serviceFee: number | null }

const money = (text: string, label: RegExp): number | null => {
  const m = text.match(label);
  return m ? Number(m[1].replace(/,/g, '')) : null;
};

const SKIP_SECTION = /not found|not charged|adjustment|refunded|unavailable/i;
/** A plain-text section title on a line of its own (a source that drops the markdown headings). */
const PLAIN_SECTION = /^(?:\*\*\s*)?(?:\d+\s+)?(?:Items? Found|Found Items?|Items? Not Found|Not Found|Refunded(?: Items?)?|Unavailable(?: Items?)?|Adjustments?|Replacements?)\s*(?:\(\d+\))?\s*(?:\*\*)?:?$/i;

export function parseReceipt(body: string): Receipt | null {
  const store = body.match(/order from ([^\]\n]+?) was placed/)?.[1]?.trim();
  if (!store) return null;
  const lines = body.split('\n').map((l) => l.trim());
  const items: string[] = [];
  const unavailable: string[] = [];
  let skip = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^(?:#+\s*)?(?:\*\*\s*)?Order Totals/i.test(l)) break;
    if (/^#+/.test(l)) { if (/^##\s/.test(l) || SKIP_SECTION.test(l)) skip = SKIP_SECTION.test(l); continue; }
    if (PLAIN_SECTION.test(l)) { skip = SKIP_SECTION.test(l); continue; }
    if (skip && l && !/^Item \d+$|^Refunded\b|^\d+$/i.test(l)) unavailable.push(l);
    if (skip || !/^[\d.]+\s*(?:lb|oz|ct|pkg)?\s*x\s*\$/i.test(l)) continue;
    // The email puts an "Item 1234567" line between the name and the price.
    const name = [lines[i - 1], lines[i - 2], lines[i - 3]].find((x) => x && !/^Item \d+$/i.test(x));
    if (name) items.push(name);
  }
  return {
    store,
    items,
    unavailable,
    // The email shows about 8 items, then "See more items". Without all of them a miss proves nothing.
    complete: !/See more items/i.test(body) && Number(body.match(/(\d+)\s+Items? Found/i)?.[1] ?? items.length) <= items.length,
    total: money(body, /^\s*Total \$([\d,.]+)/m),
    tip: money(body, /^\s*Tip \$([\d,.]+)/m),
    serviceFee: money(body, /^\s*Service Fee \$([\d,.]+)/m),
  };
}

const ALIASES: Array<[RegExp, string]> = [
  [/\bchick peas?\b/g, 'chickpea'],
  [/\bbread crumbs?\b/g, 'breadcrumb'],
  [/\bparmigiano(?: reggiano)?\b/g, 'parmesan'],
  [/\b(almond|oat|soy) beverage\b/g, '$1 milk'],
  [/\belbows?\b/g, 'elbow'],
  [/\bchops?\b/g, 'chop'],
  [/\b(?:yukon )?gold\b/g, 'yellow'],
];
const FILLER = new Set(['plain', 'fresh', 'lean', 'boneless', 'grated', 'shredded', 'peeled', 'frozen', 'large', 'whole', 'organic', 'all', 'purpose', 'firm', 'small', 'medium', 'or', 'pasta', 'sandwich']);
/** Same head word, different food: "bread" is not bread crumbs, "milk" is not yogurt. */
const NOT_THIS: Record<string, RegExp> = {
  bread: /breadcrumb/, milk: /yogurt|cream|cheese|chocolate/, butter: /peanut|almond|cashew|sunflower/, cream: /ice|sour|cheese/, spaghetti: /squash/,
  tomato: /paste|sauce/, cheese: /cream/, pepper: /black|ground|flake/, garlic: /powder|salt|bread/, onion: /powder|soup|ring/,
};

const words = (t: string): string[] => {
  let s = t.toLowerCase().replace(/[^a-z0-9% ]+/g, ' ');
  for (const [re, to] of ALIASES) s = s.replace(re, to);
  return s.split(/\s+/).filter(Boolean).map((w) => (w.length > 3 && w.endsWith('oes') ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
};

export function boughtIn(line: string, items: string[]): boolean {
  const main = line.replace(/\(.*?\)/g, ' ');
  const alternatives = (line.match(/\((.*?)\)/)?.[1] ?? '').split(/\bor\b|,/).map((x) => x.trim()).filter(Boolean);
  const mainWords = words(main).filter((w) => !FILLER.has(w));
  const head = mainWords.at(-1);
  if (!head) return false;
  return items.some((raw) => {
    const item = new Set(words(raw));
    const has = (w: string) => item.has(w);
    if (alternatives.some((a) => words(a).every(has))) return true;
    if (!has(head)) return false;
    // "Peanut butter" is allowed to be peanut butter: the rule is for a plain "butter" line.
    if (NOT_THIS[head] && !mainWords.some((w) => w !== head && NOT_THIS[head].test(w)) && [...item].some((w) => NOT_THIS[head].test(w))) return false;
    const needed = mainWords.length <= 2 ? mainWords.length : Math.ceil(mainWords.length / 2);
    return mainWords.filter(has).length >= needed;
  });
}

export type Line = Pick<FamilyListItem, 'id' | 'text' | 'notes' | 'due_date'>;

/** Lines that don't name one food ("the kids' snacks") can't be matched to a receipt, so a miss means nothing. */
const VAGUE = /\b(snacks?|stuff|misc|things?|treats?|something)\b/i;

/**
 * Which open lines of this store the receipt settles. Other stores and lines with no store are left alone.
 * "Took off" needs real proof: a full receipt, a line due on or before the delivery day, not out of stock,
 * and naming one food. Anything else stays open.
 */
export function settle(receipt: Pick<Receipt, 'store' | 'items'> & { unavailable?: string[]; complete?: boolean }, lines: Line[], deliveredOn: string): { bought: Line[]; tookOff: Line[] } {
  const bought: Line[] = [];
  const tookOff: Line[] = [];
  for (const l of lines) {
    if (storeOf(l.notes)?.toLowerCase() !== receipt.store.toLowerCase()) continue;
    if (boughtIn(l.text, receipt.items)) bought.push(l);
    else if (receipt.complete !== false && l.due_date && l.due_date <= deliveredOn && !VAGUE.test(l.text) && !boughtIn(l.text, receipt.unavailable ?? [])) tookOff.push(l);
  }
  return { bought, tookOff };
}

function ensure(): void {
  db.exec(`CREATE TABLE IF NOT EXISTS instacart_orders (
    message_id TEXT PRIMARY KEY, store TEXT NOT NULL, delivered_at TEXT, total REAL, tip REAL, service_fee REAL,
    items_json TEXT, bought INTEGER, cleared INTEGER, created_at TEXT DEFAULT (datetime('now')))`);
}

/** Apply one receipt once. Returns the line to tell the owner, or null if it was seen before or touched nothing. */
export function applyReceipt(messageId: string, body: string, deliveredAt: string): string | null {
  ensure();
  if (db.prepare('SELECT 1 FROM instacart_orders WHERE message_id = ?').get(messageId)) return null;
  const receipt = parseReceipt(body);
  if (!receipt || !receipt.items.length) return null;
  const list = getFamilyListByName('Groceries');
  const open = list ? listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 }) : [];
  const { bought, tookOff } = settle(receipt, open, deliveredAt.slice(0, 10));
  db.transaction(() => {
    for (const l of bought) completeFamilyListItem(l.id, 'assistant');
    for (const l of tookOff) archiveFamilyListItem(l.id, 'assistant');
    db.prepare('INSERT INTO instacart_orders (message_id, store, delivered_at, total, tip, service_fee, items_json, bought, cleared) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(messageId, receipt.store, deliveredAt, receipt.total, receipt.tip, receipt.serviceFee, JSON.stringify(receipt.items), bought.length, tookOff.length);
  })();
  if (!bought.length && !tookOff.length) return null;
  const off = tookOff.length ? ` Cleared what you took off: ${tookOff.map((l) => l.text).join(', ').slice(0, 200)}.` : '';
  return `${receipt.store} delivered. ${bought.length} ${bought.length === 1 ? 'line' : 'lines'} checked off Groceries.${off}`;
}

/** A receipt email as the email source gives it. An empty body means the source only had the metadata. */
export interface ReceiptMail { id: string; date?: string; subject?: string; body?: string }

export interface ReceiptDeps { search: () => Promise<ReceiptMail[]>; tell: (line: string) => Promise<void> | void }

export async function runInstacartReceipts(deps: ReceiptDeps): Promise<number> {
  let mails: ReceiptMail[] = [];
  try { mails = await deps.search(); } catch { return 0; }
  let done = 0;
  for (const m of mails) {
    if (!/receipt/i.test(m.subject ?? '') || !m.body?.trim() || !m.id) continue;
    const line = applyReceipt(String(m.id), m.body, m.date && !Number.isNaN(Date.parse(m.date)) ? new Date(m.date).toISOString() : new Date().toISOString());
    if (line) { done++; await deps.tell(line); }
  }
  return done;
}

export const receiptDeps: ReceiptDeps = {
  search: async () => {
    const { getEmailSource } = await import('./email/source.js');
    const source = await getEmailSource();
    if (!source) return [];
    const hits = await source.search('from:orders@instacart.com subject:receipt', { newerThan: '2d', limit: 20 });
    const out: ReceiptMail[] = [];
    for (const m of hits) {
      let body = m.body;
      // A search row may come without its body: read the message itself.
      if (!body?.trim()) {
        try { body = (await source.readThread(m.id)).messages.find((x) => x.id === m.id)?.body ?? ''; } catch { body = ''; }
      }
      out.push({ id: m.id, date: m.date, subject: m.subject, body });
    }
    return out;
  },
  // A low-stakes note: it rides the next check-in rather than texting now.
  tell: async (line) => { (await import('./cos-outbound.js')).stageAmbient('instacart-receipts', line, { subject: `instacart:${line.slice(0, 40)}` }); },
};

export function startInstacartReceipts(): void {
  if ((process.env.INSTACART_RECEIPTS ?? '').trim().toLowerCase() === 'off') return;
  scheduleCron('*/20 8-22 * * *', async () => {
    try { await runInstacartReceipts(receiptDeps); } catch (err) { console.error('[instacart-receipts] failed:', err); }
  });
  console.log('[instacart-receipts] checking for delivered Instacart receipts every 20 min, 8-22 local');
}
