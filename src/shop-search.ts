// Shop search: "find me a flannel overshirt under $90" becomes 3 to 5 results by text, each from a page the assistant
// read itself.
//   1. Find: one web search (the configured provider's hosted web search, caller `shop`) for single-item product pages,
//      and at most one more when too few could be read. Only on the owner's ask, never in the background, and inside
//      its own daily cap (SHOP_DAILY_CAP_USD). Sponsored and ad results are dropped; tracking is stripped from links.
//   2. Read: each page is fetched once through the guarded public fetch (src/tools/web.ts: no private, loopback or
//      tailnet address, on any redirect; no cookies, no sign-in) and the product is read from the page's own data
//      (JSON-LD Product/Offer, then og:/product: meta tags). Plain code, no model: page text is data. Nothing in a page
//      can make the assistant fetch anything else, follow a link or press a button; a result only carries the page's
//      own address. A page that refuses the read is left out, never retried around (no disguised browser); the
//      search's own price may still show, labeled "From search, not checked".
//   3. Trust: on a big marketplace the result says "Sold by X", and a seller that isn't a known store gets "Unknown
//      store"; a site not on the known list (a few big marketplaces plus SHOP_KNOWN_STORES) is an Unknown store too.
//   4. Rank: plain code, by fit to the person's taste (src/taste.ts): size in stock, budget, brands liked and passed,
//      items passed. One line says why the order. No paid placement.
// No pictures are fetched or kept.
import db from './db.js';
import { localDayStartUtc, localYmd } from './lib/time.js';
import { getTimezone } from './config.js';
import { tasteFor, sizeFor, type Taste } from './taste.js';

// ── Stores ──────────────────────────────────────────────────────────────────

/** Sites where other sellers sell: the seller is named, and an unknown one is flagged. */
export const MARKETPLACES: Record<string, string> = { 'amazon.com': 'Amazon', 'walmart.com': 'Walmart', 'ebay.com': 'eBay', 'etsy.com': 'Etsy', 'target.com': 'Target' };

/** Known stores: the marketplaces plus the owner's own list, SHOP_KNOWN_STORES ("example.com=Example Store, shop.example.org"). */
export function knownStores(): Record<string, string> {
  const out: Record<string, string> = { ...MARKETPLACES };
  for (const part of (process.env.SHOP_KNOWN_STORES ?? '').split(',')) {
    const [d, ...name] = part.split('=');
    const domain = d?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (domain && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) out[domain] = name.join('=').trim() || domain;
  }
  return out;
}

export const siteOf = (u: string): string => { try { return new URL(u).hostname.toLowerCase().replace(/^(?:www|m|shop|store|us)\./, ''); } catch { return ''; } };
const storeKey = (host: string, known: Record<string, string>) => Object.keys(known).find((d) => host === d || host.endsWith(`.${d}`)) ?? null;

/** Ads and sponsored placements: never a result. */
const SPONSORED = /\/sspa\/|[?&](?:aclk|adurl|gad_source)=|googleadservices|doubleclick|\/aclk\?|sponsored|[?&]sp_atk=|\/slredirect\//i;
/** Tracking and affiliate bits stripped from every link. */
const TRACKING = /^(?:utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_|tag|linkCode|ascsubtag|irclickid|clickid|cid|sid|_ga|_gl|igshid|spm|scid|sr|qid|dib|dib_tag|th|psc)$/;
export function cleanLink(u: string): string | null {
  if (SPONSORED.test(u)) return null;
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return null;
    for (const k of [...url.searchParams.keys()]) if (TRACKING.test(k)) url.searchParams.delete(k);
    url.hash = '';
    // A marketplace's /ref=… path segment is tracking too.
    url.pathname = url.pathname.replace(/\/ref=[^/]*$/, '');
    return url.toString();
  } catch { return null; }
}

// ── Reading a product page (plain code; page text is data) ─────────────────

export interface Product {
  title: string; brand: string | null; price: string | null; priceNum: number | null; currency: string | null;
  inStock: boolean | null; sizes: string[]; seller: string | null; link: string;
}

/** Page entities as the words they stand for (&#x27; is ', &amp; is &). */
const unentity = (s: string) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
export const clip = (s: unknown, n = 120): string => unentity((typeof s === 'string' ? s : typeof s === 'number' ? String(s) : '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, n);
/** A name as the store gives it, with no addresses in it: a result only ever carries the page's own link. */
const named = (s: unknown, n = 120): string => clip(s, 400).replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const first = <T>(v: T | T[] | undefined | null): T | undefined => (Array.isArray(v) ? v[0] : v ?? undefined);
const money = (n: number, cur: string | null) => `${cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : '$'}${n % 1 ? n.toFixed(2) : n.toFixed(0)}`;

function jsonLdNodes(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let j: unknown;
    try { j = JSON.parse(m[1].trim()); } catch { continue; }
    const walk = (x: unknown) => {
      if (Array.isArray(x)) { x.forEach(walk); return; }
      if (!x || typeof x !== 'object') return;
      const o = x as Record<string, unknown>;
      out.push(o);
      if (o['@graph']) walk(o['@graph']);
    };
    walk(j);
  }
  return out;
}
const isType = (o: Record<string, unknown>, t: string) => [o['@type']].flat().some((x) => typeof x === 'string' && x.toLowerCase() === t.toLowerCase());
const meta = (html: string, prop: string): string | null => {
  const p = prop.replace(/[:.]/g, '\\$&');
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*content=["']([^"']+)["']`, 'i'))
    ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${p}["']`, 'i'));
  return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : null;
};

/** The product on a page, from its own data. Null when the page has none (no guessing from prose). */
export function readProduct(html: string, link: string): Product | null {
  const nodes = jsonLdNodes(html);
  const p = nodes.find((n) => isType(n, 'Product') || isType(n, 'ProductGroup'));
  if (p) {
    const offersRaw = p.offers ?? (Array.isArray(p.hasVariant) ? (p.hasVariant as Record<string, unknown>[]).map((v) => v.offers) : undefined);
    const offers = [offersRaw].flat(3).filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
      .flatMap((o) => (isType(o, 'AggregateOffer') && Array.isArray(o.offers) ? (o.offers as Record<string, unknown>[]) : [o]));
    const o = offers[0] ?? {};
    const priceNum = Number(o.price ?? o.lowPrice ?? (o.priceSpecification as Record<string, unknown> | undefined)?.price);
    const currency = clip(o.priceCurrency, 3) || null;
    const avail = offers.map((x) => clip(x.availability, 80).toLowerCase());
    const sizes = [...new Set([
      ...(Array.isArray(p.hasVariant) ? (p.hasVariant as Record<string, unknown>[]).map((v) => clip(v.size, 12)) : []),
      ...offers.map((x) => clip((x.itemOffered as Record<string, unknown> | undefined)?.size ?? x.size, 12)),
    ].filter(Boolean))].slice(0, 12);
    const seller = clip((first(o.seller as Record<string, unknown> | Record<string, unknown>[]) as Record<string, unknown> | undefined)?.name, 60) || null;
    const brand = clip((p.brand as Record<string, unknown> | undefined)?.name ?? p.brand, 60) || null;
    const title = named(p.name, 120);
    if (!title) return null;
    const ok = Number.isFinite(priceNum) && priceNum > 0;
    return {
      title, brand, link, priceNum: ok ? priceNum : null, price: ok ? money(priceNum, currency) : null, currency,
      inStock: avail.length ? avail.some((a) => /instock|in_stock|limitedavailability|onlineonly/.test(a)) : null,
      sizes, seller,
    };
  }
  // No product data: the shop's own meta tags, or nothing.
  const title = named(meta(html, 'og:title'), 120);
  const amount = Number(meta(html, 'product:price:amount') ?? meta(html, 'og:price:amount'));
  if (!title || !(amount > 0)) return null;
  const currency = clip(meta(html, 'product:price:currency') ?? meta(html, 'og:price:currency'), 3) || null;
  const avail = (meta(html, 'product:availability') ?? meta(html, 'og:availability') ?? '').toLowerCase();
  return { title, brand: clip(meta(html, 'product:brand'), 60) || null, link, priceNum: amount, price: money(amount, currency), currency, inStock: avail ? /in ?stock|instock/.test(avail) : null, sizes: [], seller: null };
}

// ── Results ─────────────────────────────────────────────────────────────────

export interface ShopCard {
  title: string; store: string; price: string | null; link: string; checked_at: string;
  size_stock: string | null; note: string | null; store_trust: 'known' | 'unknown'; brand: string | null; seller: string | null;
  /** The search's own price: no page could be read. Ranked below checked results. */
  unchecked?: true;
  /** Ranking only; not shown. */
  _priceNum?: number | null; _inSize?: boolean | null;
}
/** The words on a result whose price came from the search, not a page. */
export const UNCHECKED_NOTE = 'From search, not checked';

/** The store line and trust: the site's name, "Sold by X" on a marketplace, Unknown store when it isn't known. */
export function trustOf(link: string, seller: string | null): { store: string; trust: 'known' | 'unknown'; note: string | null; seller: string | null } {
  const known = knownStores();
  const host = siteOf(link), key = storeKey(host, known);
  const site = key ? known[key] : host;
  if (key && MARKETPLACES[key]) {
    const names = new Set(Object.values(known).map((n) => n.toLowerCase()));
    const s = seller?.trim() || null;
    const ok = !s || s.toLowerCase() === site.toLowerCase() || names.has(s.toLowerCase()) || s.toLowerCase().startsWith(site.toLowerCase());
    return { store: site, seller: s, trust: ok ? 'known' : 'unknown', note: [s && s.toLowerCase() !== site.toLowerCase() ? `Sold by ${s}` : '', ok ? '' : 'Unknown store'].filter(Boolean).join(' · ') || null };
  }
  return { store: site, seller: null, trust: key ? 'known' : 'unknown', note: key ? null : 'Unknown store' };
}

/** "M in stock", "M sold out", or what the page says about stock. */
function sizeLine(p: Product, size: string | null): { line: string | null; inSize: boolean | null } {
  if (size && p.sizes.length) {
    const has = p.sizes.some((s) => s.toLowerCase() === size.toLowerCase());
    return { line: has ? `${size} ${p.inStock === false ? 'sold out' : 'in stock'}` : `No ${size}`, inSize: has && p.inStock !== false };
  }
  if (p.inStock === false) return { line: 'Sold out', inSize: false };
  return { line: p.inStock ? 'In stock' : null, inSize: p.inStock };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Plain-code order by fit, and the line that says why. No paid placement: nothing else moves a result. */
export function rank(cards: ShopCard[], t: Taste, o: { budget?: number | null; size?: string | null }): { cards: ShopCard[]; why: string } {
  const budget = o.budget ?? null;
  const passed = (c: ShopCard) => t.passes.some((b) => b && (norm(c.brand ?? '') === b || norm(c.store) === b));
  const itemPassed = (c: ShopCard) => (t.itemPasses.get(`${c.store}|${norm(c.title)}`) ?? 0);
  const score = (c: ShopCard) => {
    let s = 0;
    if (c._inSize === true) s += 3; else if (c._inSize === false) s -= 4;
    if (budget != null && c._priceNum != null) s += c._priceNum <= budget ? 2 : -3 - Math.min(3, (c._priceNum - budget) / Math.max(1, budget) * 10);
    if (t.likes.some((b) => norm(c.brand ?? '') === b || norm(c.store) === b)) s += 1.5;
    if (passed(c)) s -= 6;
    s -= itemPassed(c) * 5;
    if (c.store_trust === 'unknown') s -= 1;
    // A checked result beats an unchecked one at the same fit.
    if (c.unchecked) s -= 0.75;
    return s;
  };
  const seen = new Set<string>();
  // Sold out, or sold out in the size asked: not an option.
  const soldOut = cards.filter((c) => c._inSize === false).length;
  const out = cards
    .filter((c) => c._inSize !== false)
    .filter((c) => itemPassed(c) < 1 && !passed(c))
    // Well over budget (a quarter more) doesn't show; the same thing at two addresses shows once.
    .filter((c) => budget == null || c._priceNum == null || c._priceNum <= budget * 1.25)
    .filter((c) => { const k = `${norm(c.store)}|${norm(c.title)}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s).map((x) => x.c);
  const reasons = [
    o.size ? `size ${o.size} in stock` : '',
    budget != null ? `under $${budget}` : '',
    t.likes.length ? `brands liked (${t.likes.slice(0, 2).join(', ')})` : '',
  ].filter(Boolean);
  const passes = t.passes.length ? `; passed on ${t.passes.slice(0, 2).join(' and ')} before` : '';
  const gone = soldOut ? ` ${soldOut} sold out${o.size ? ` in ${o.size}` : ''}, left out.` : '';
  return { cards: out, why: (reasons.length || passes ? `Ordered by ${reasons.join(' and ') || 'fit'}${passes}.` : 'Ordered by price and how well each matches the ask.') + gone };
}

// ── The daily cap ───────────────────────────────────────────────────────────

export const SHOP_CALLER = 'shop';
export const PAGE_CALLER = 'shop-page';
/** Today's cap for shopping searches and page reads, in dollars (SHOP_DAILY_CAP_USD, default 1; 0 = off). */
export function shopCapUsd(): number {
  const n = Number(process.env.SHOP_DAILY_CAP_USD ?? '1');
  return Number.isFinite(n) && n >= 0 ? n : 1;
}
/** What shopping searches and page reads cost so far today (local day). */
export function shopSpentTodayUsd(now = new Date()): number {
  try {
    const since = localDayStartUtc(localYmd(now)).toISOString().replace('T', ' ').slice(0, 19);
    const r = db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS c FROM llm_usage WHERE caller IN (?, ?) AND created_at >= ?').get(SHOP_CALLER, PAGE_CALLER, since) as { c: number };
    return r.c / 1_000_000;
  } catch { return 0; }
}
export function shopCapLine(): string | null {
  const cap = shopCapUsd();
  if (cap === 0) return 'Shopping search is off (SHOP_DAILY_CAP_USD is 0).';
  return shopSpentTodayUsd() >= cap ? `Shopping searches hit today's $${cap} limit, so I stopped. It resets tomorrow.` : null;
}

// ── Find, read, rank ────────────────────────────────────────────────────────

/** A page's HTML, through the guarded public fetch. Throws when it can't be read. */
export type Fetcher = (url: string) => Promise<string>;
/** What the search said about a page: only ever shown labeled "From search, not checked". */
export interface Found { url: string; title?: string; price?: string; store?: string }
export type Finder = (query: string, avoid?: string[]) => Promise<Array<string | Found>>;

const realFetcher: Fetcher = async (url) => (await import('./tools/web.js')).fetchPublicText(url, 5, 3 * 1024 * 1024);

const FIND_SYSTEM = 'Find single-item product pages to buy what is asked, at real stores. Search the web. Each link must be one item\'s own page with its own price (like shop.example.com/products/ABC123): never a search, category, collection, "market" or listing page, a review or an ad. Prefer different stores. Reply with JSON only: {"items": [{"url": "https://…", "title": "the item name", "price": "$49.90", "store": "Store name"}, …]} with 8 to 12 items, the price as the search result shows it (leave it out if none). No other words.';

/** Search, category, collection and listing pages: never read as a product (their first item isn't what was asked). */
const LISTING_PAGE = /[?&](?:k|q|query|search|keyword|searchTerm)=|\/s\?|\/search\b|\/market\/|\/browse\/|\/categor(?:y|ies)\/|\/collections\/[^/]+\/?$|\/c\/[^/]+\/?$|\/shop\/(?:us\/)?(?:mens|womens|kids)-[^/]+\/?$|\/b\/|\/l\/|\/list\//i;
export const isListingPage = (u: string): boolean => { try { const x = new URL(u); return LISTING_PAGE.test(x.pathname + x.search); } catch { return true; } };

const realFinder: Finder = async (query, avoid = []) => {
  const { withLlmContext } = await import('./lib/llm-context.js');
  return withLlmContext({ caller: SHOP_CALLER, lane: 'interactive' }, async () => {
    const { createOpenAIResponse, openAITextFromResponse, OPENAI_ROUTER_MODEL, llmConfigured } = await import('./lib/openai.js');
    if (!llmConfigured()) throw new Error('no AI key');
    const res = await createOpenAIResponse({ model: (process.env.SHOP_SEARCH_MODEL || process.env.OPENAI_SEARCH_MODEL || OPENAI_ROUTER_MODEL).trim(), instructions: FIND_SYSTEM, input: `${query.slice(0, 300)}${avoid.length ? `\nThese stores refuse automated reading, so leave them out: ${avoid.slice(0, 12).join(', ')}.` : ''}`, tools: [{ type: 'web_search' }], maxOutputTokens: 800 });
    const urls = new Set<string>();
    const text = openAITextFromResponse(res);
    const found: Found[] = [];
    try {
      const j = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? '{}') as { items?: Array<Record<string, unknown>> };
      for (const i of j.items ?? []) if (typeof i.url === 'string' && /^https:\/\//.test(i.url)) found.push({ url: i.url, ...(typeof i.title === 'string' ? { title: i.title.slice(0, 120) } : {}), ...(typeof i.price === 'string' ? { price: i.price.slice(0, 20) } : {}), ...(typeof i.store === 'string' ? { store: i.store.slice(0, 40) } : {}) });
    } catch { /* plain links below */ }
    for (const m of text.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) urls.add(m[0]);
    for (const item of res.output || []) for (const part of ((item as { content?: unknown[] }).content ?? []) as Array<Record<string, unknown>>) {
      for (const a of (part.annotations as Array<Record<string, unknown>> | undefined) ?? []) if (a.type === 'url_citation' && typeof a.url === 'string') urls.add(a.url);
    }
    const have = new Set(found.map((f) => f.url));
    return [...found, ...[...urls].filter((u) => !have.has(u))];
  });
};

let deps: { find: Finder; fetch: Fetcher } = { find: realFinder, fetch: realFetcher };
/** Tests: the search and the page fetch (null puts the real ones back). */
export function setShopDeps(d: Partial<{ find: Finder; fetch: Fetcher }> | null): void { deps = d ? { ...deps, ...d } : { find: realFinder, fetch: realFetcher }; }
/** The page fetch in use (the page reader reads through the same guarded fetch). */
export const shopFetch = (url: string): Promise<string> => deps.fetch(url);
const asFound = (x: string | Found): Found => (typeof x === 'string' ? { url: x } : x);

export interface ShopResult { cards: ShopCard[]; more: number; why: string; stopped: string | null; read: number; blocked: number; unchecked?: number }

/** The whole search for one ask. The daily cap stops it with a line saying why. */
export async function shopSearch(query: string, o: { person?: string; budget?: number | null; size?: string | null; nowMs?: number; max?: number } = {}): Promise<ShopResult> {
  const nowMs = o.nowMs ?? Date.now();
  const empty = (stopped: string): ShopResult => ({ cards: [], more: 0, why: '', stopped, read: 0, blocked: 0 });
  const capped = shopCapLine();
  if (capped) return empty(capped);
  let urls: Found[];
  try { urls = (await deps.find(query)).map(asFound); }
  catch (err) {
    console.warn('[shop] search failed:', err instanceof Error ? err.message : err);
    return empty("The search didn't come back, so there's nothing to show yet.");
  }
  const seen = new Set<string>();
  const t = tasteFor(o.person);
  const size = o.size ?? sizeFor(t, query);
  const budget = o.budget ?? null;
  let blocked = 0;
  const refused = new Set<string>();
  /** Pages the fetch couldn't read, with what the search said about them. */
  const unread: Found[] = [];
  const readAll = async (list: Found[]): Promise<Array<Product | null>> => {
    const items = list.filter((f) => !isListingPage(f.url)).map((f) => ({ ...f, url: cleanLink(f.url) ?? '' }))
      .filter((f) => !!f.url && !seen.has(f.url) && !!seen.add(f.url)).slice(0, 10);
    return Promise.all(items.map(async (f) => {
      try { const p = readProduct(await deps.fetch(f.url), f.url); if (p) return p; } catch { /* left out below */ }
      blocked++; refused.add(siteOf(f.url)); unread.push(f);
      return null;
    }));
  };
  const read = await readAll(urls);
  // Too few to choose from: one more search that leaves out the stores that just refused. Never the same store
  // again, never a second try at a page: a store that says no stays a no.
  const fits = (p: Product | null) => !!p?.price && (budget == null || p.priceNum == null || p.priceNum <= budget * 1.25);
  if (read.filter(fits).length < 3 && !shopCapLine()) {
    try { read.push(...(await readAll((await deps.find(query, [...refused])).map(asFound).filter((f) => !refused.has(siteOf(f.url)))))); }
    catch (err) { console.warn('[shop] second search:', err instanceof Error ? err.message : err); }
  }
  const at = new Date(nowMs).toISOString();
  const cards: ShopCard[] = [];
  for (const p of read) {
    if (!p || !p.price) continue; // a result needs a price read from the page
    const tr = trustOf(p.link, p.seller);
    const sz = sizeLine(p, size);
    cards.push({ title: p.title, store: tr.store, price: p.price, link: p.link, checked_at: at, size_stock: sz.line, note: tr.note, store_trust: tr.trust, brand: p.brand, seller: tr.seller, _priceNum: p.priceNum, _inSize: sz.inSize });
  }
  // Nothing could read these pages: the search's own price, labeled, ranked below the checked ones.
  for (const f of unread) {
    const priceNum = Number((f.price ?? '').replace(/[^\d.]/g, ''));
    const link = cleanLink(f.url);
    if (!link || !f.title || !(priceNum > 0)) continue;
    const tr = trustOf(link, null);
    cards.push({
      title: named(f.title, 120), store: tr.store, price: `$${priceNum % 1 ? priceNum.toFixed(2) : priceNum.toFixed(0)}`, link, checked_at: '',
      size_stock: null, note: [UNCHECKED_NOTE, tr.note].filter(Boolean).join(' · '), store_trust: tr.trust, brand: null, seller: null,
      unchecked: true, _priceNum: priceNum, _inSize: null,
    });
  }
  const ranked = rank(cards, t, { budget, size });
  const shown = ranked.cards.slice(0, Math.min(5, o.max ?? 5));
  return { cards: shown, more: Math.max(0, ranked.cards.length - shown.length), why: ranked.why, stopped: null, read: read.filter(Boolean).length, blocked, unchecked: shown.filter((c) => c.unchecked).length };
}

const timeWords = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: '2-digit' });

/** A result again, from its page. A block or a changed page says so, with when it last was right. */
export async function recheckCard(card: { link: string; checked_at?: string | null }, nowMs = Date.now()): Promise<{ ok: true; price: string | null; inStock: boolean | null; checked_at: string } | { ok: false; line: string }> {
  const last = Date.parse(card.checked_at ?? '');
  const fail = { ok: false as const, line: `Couldn't recheck, last checked ${Number.isFinite(last) ? timeWords(last) : 'earlier'}` };
  const link = cleanLink(card.link);
  if (!link) return fail;
  let p: Product | null = null;
  try { p = readProduct(await deps.fetch(link), link); } catch { /* fail below */ }
  if (!p || !p.price) return fail;
  return { ok: true, price: p.price, inStock: p.inStock, checked_at: new Date(nowMs).toISOString() };
}

/** "checked 7:41 AM" for a result. */
export const checkedWords = (iso: string): string => { const t = Date.parse(iso); return Number.isFinite(t) ? `checked ${timeWords(t)}` : ''; };
