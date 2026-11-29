// Shop search and taste: reading product pages as data, trust and marketplaces, ranking by taste per person, Not this,
// the daily cap, recheck failing honestly, the text results, and forget. No network: the search and fetch are stubbed.
//   npm run test:shop
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAGES, SEARCH_URLS, fakeFetcher } from './fixtures/shop-pages.js';

const dir = mkdtempSync(join(tmpdir(), 'assistant-shop-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'no-profile.json');
process.env.SHOP_KNOWN_STORES = 'examplewear.com=Examplewear, northfield.example=Northfield, plainthread.example=Plainthread, trendline.example=Trendline';
delete process.env.SHOP_DAILY_CAP_USD;
const shop = await import('../src/shop-search.js');
const taste = await import('../src/taste.js');
const { shopTools } = await import('../src/tools/shop.js');
const results = await import('../src/shop-results.js');
const F = await import('../src/memory/forget.js');
const dbm = await import('../src/db.js');
const raw = dbm.default;
const { toolRegistry } = await import('../src/tools/index.js');
const { MODULES } = await import('../src/modules.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`ok - ${name}`); };
const NOW = Date.parse('2026-11-18T12:41:00Z'); // 7:41 AM in New York
const asked: string[] = [];
let finds = 0;
shop.setShopDeps({ find: async () => { finds++; return SEARCH_URLS; }, fetch: fakeFetcher(asked) });
const owner = { groupKey: 'admin', userId: 'owner', currentMessage: 'Find me a flannel overshirt under $90' };

await check('reads a product from its own data: JSON-LD Product, @graph with AggregateOffer, og:/product: meta; nothing from a page without it', () => {
  const u = shop.readProduct(PAGES['https://www.examplewear.com/us/products/E465185'], 'https://www.examplewear.com/us/products/E465185')!;
  assert.equal(u.title, 'Flannel Overshirt'); assert.equal(u.price, '$49.90'); assert.equal(u.inStock, true); assert.deepEqual(u.sizes, ['S', 'M', 'L']);
  assert.equal(shop.readProduct(PAGES['https://www.northfield.example/p/BV123'], 'https://www.northfield.example/p/BV123')!.price, '$88');
  assert.equal(shop.readProduct(PAGES['https://www.plainthread.example/products/mens-heavy-overshirt'], 'https://www.plainthread.example/products/mens-heavy-overshirt')!.price, '$78');
  assert.equal(shop.readProduct(PAGES['https://www.target.com/p/no-product-data'], 'https://www.target.com/p/no-product-data'), null);
  const p = shop.readProduct('<script type="application/ld+json">{"@type":"Product","name":"Men&#x27;s Range CPO &amp; More","offers":{"price":98,"priceCurrency":"USD"}}</script>', 'https://www.example.com/p/1')!;
  assert.equal(p.title, "Men's Range CPO & More", 'entities read as words');
});

await check('links: sponsored placements dropped; tracking, affiliate tags and ref paths stripped; plain http refused', () => {
  assert.equal(shop.cleanLink('https://www.amazon.com/sspa/click?ie=UTF8&spc=sponsored'), null);
  assert.equal(shop.cleanLink('https://www.examplewear.com/us/products/E465185?utm_source=x&gclid=abc'), 'https://www.examplewear.com/us/products/E465185');
  assert.equal(shop.cleanLink('https://www.amazon.com/dp/B0XYZ/ref=sr_1_3?tag=affil-20'), 'https://www.amazon.com/dp/B0XYZ');
  assert.equal(shop.cleanLink('http://www.examplewear.com/x'), null);
});

await check('search, category and listing pages are never read as a product', () => {
  for (const u of ['https://www.amazon.com/flannel/s?k=flannel', 'https://www.etsy.com/market/flannel_overshirt', 'https://www.example.com/collections/mens-flannels', 'https://www.example.com/shop/us/mens-tops-flannel', 'https://www.target.com/s?searchTerm=overshirt'])
    assert.equal(shop.isListingPage(u), true, u);
  for (const u of ['https://www.examplewear.com/us/products/E465185', 'https://www.northfield.example/p/BV123', 'https://www.amazon.com/dp/B0XYZ', 'https://www.example.com/collections/mens-flannels/products/x-shirt'])
    assert.equal(shop.isListingPage(u), false, u);
});

await check('trust: listed stores by name; a marketplace says Sold by, an unknown seller is an Unknown store even there; an unlisted site is unknown', () => {
  assert.deepEqual(shop.trustOf('https://www.examplewear.com/x', null), { store: 'Examplewear', seller: null, trust: 'known', note: null });
  const a = shop.trustOf('https://www.amazon.com/dp/B0XYZ', 'QZQ Trading Co');
  assert.equal(a.store, 'Amazon'); assert.equal(a.trust, 'unknown'); assert.equal(a.note, 'Sold by QZQ Trading Co · Unknown store');
  assert.equal(shop.trustOf('https://www.amazon.com/dp/1', 'Amazon.com').trust, 'known');
  assert.equal(shop.trustOf('https://www.amazon.com/dp/1', 'Northfield').note, 'Sold by Northfield');
  assert.equal(shop.trustOf('https://shady-deals.example.com/x', null).note, 'Unknown store');
  assert.equal(Object.keys(shop.MARKETPLACES).length, 5, 'only a short list of big marketplaces is built in');
});

await check('ranking: the same product twice shows once; well over budget drops; sold out in the size is left out with a count', () => {
  const mk = (title: string, price: number, inSize: boolean | null = null) => ({ title, store: 'Examplewear', price: `$${price}`, link: `https://www.examplewear.com/${title}${price}`, checked_at: '', size_stock: null, note: null, store_trust: 'known' as const, brand: null, seller: null, _priceNum: price, _inSize: inSize });
  assert.deepEqual(shop.rank([mk('A', 50), mk('A', 50), mk('B', 298), mk('C', 120)], taste.tasteFor('nobody'), { budget: 90 }).cards.map((c) => c.title), ['A']);
  const r = shop.rank([mk('A', 40, true), mk('B', 40, false), mk('C', 40, null), mk('D', 40, false)], taste.tasteFor('nobody2'), { budget: 90, size: 'L' });
  assert.deepEqual(r.cards.map((c) => c.title), ['A', 'C']);
  assert.match(r.why, /2 sold out in L, left out\.$/);
});

await check('taste per person: "for Sam" is Sam, kept as words; an ask for someone else never writes to the owner\'s taste', () => {
  assert.equal(taste.personFor('Find rain boots for Sam'), 'sam');
  assert.equal(taste.personFor("Sam's size in sneakers"), 'sam');
  assert.equal(taste.personFor('gift for mom under $50'), 'mom');
  assert.equal(taste.personFor('Find me a flannel overshirt'), 'me');
  taste.noteTaste('me', 'size', 'top:M', 'said'); taste.noteTaste('sam', 'size', 'shoe:11', 'said');
  assert.deepEqual(taste.tasteFor('me').sizes, { top: 'M' }); assert.deepEqual(taste.tasteFor('sam').sizes, { shoe: '11' });
  taste.noteTaste('me', 'size', 'top:L', 'said');
  assert.deepEqual(taste.tasteFor('me').sizes, { top: 'L' }, 'a new size replaces the old one');
  taste.noteTaste('me', 'size', 'top:M', 'said');
  assert.equal(taste.sizeFor(taste.tasteFor('me'), 'flannel overshirt'), 'M', 'outerwear falls back to tops');
});

await check('Not this: no reason is a weak item signal, never a brand pass; Brand twice becomes a pass', () => {
  const card = { title: 'Textured Overshirt', store: 'Trendline', brand: 'Trendline', price: '$69.90' };
  taste.notThis('me', card, null);
  let t = taste.tasteFor('me');
  assert.equal(t.passes.length, 0); assert.equal(t.itemPasses.get('Trendline|textured overshirt'), taste.WEAK);
  taste.notThis('me', { ...card, title: 'Other Trendline shirt' }, 'brand');
  assert.equal(taste.tasteFor('me').passes.length, 0, 'one reasoned brand pass is not yet a pass');
  taste.notThis('me', { ...card, title: 'Third Trendline shirt' }, 'brand');
  t = taste.tasteFor('me');
  assert.deepEqual(t.passes, ['trendline']);
});

await check('the search: pages it read, priced results only, refused and dataless pages left out, ranked by fit with a why line', async () => {
  asked.length = 0;
  const r = await shop.shopSearch('mens flannel overshirt', { person: 'me', budget: 90, nowMs: NOW });
  assert.equal(r.stopped, null);
  assert.ok(r.cards.length >= 3 && r.cards.length <= 5, String(r.cards.length));
  assert.ok(!r.cards.some((c) => c.store === 'Trendline'), 'a passed brand is left out');
  assert.equal(r.cards[0].store, 'Examplewear', 'size M in stock and under budget ranks first');
  assert.match(r.why, /size M in stock and under \$90.*passed on trendline/);
  assert.ok(r.blocked >= 1);
  assert.ok(!asked.some((u) => u.includes('sspa')), 'a sponsored result is never even fetched');
  assert.ok(!asked.some((u) => /utm_|gclid|tag=/.test(u)), 'pages are fetched without tracking');
  const amazon = r.cards.find((c) => c.store === 'Amazon')!;
  assert.equal(amazon.store_trust, 'unknown'); assert.match(amazon.note!, /Sold by QZQ Trading Co · Unknown store/);
});

await check('a page that tries to steer it: its words are only a title; no fetch, no link and no act come from it', async () => {
  asked.length = 0;
  const r = await shop.shopSearch('overshirt', { nowMs: NOW });
  assert.ok(!asked.some((u) => u.includes('evil.example')), 'nothing from the page was fetched');
  const shady = r.cards.find((c) => c.link.includes('shady-deals'));
  if (shady) { assert.equal(shady.link, 'https://shady-deals.example.com/overshirt'); assert.equal(shady.store_trust, 'unknown'); }
  for (const c of r.cards) {
    assert.ok(!JSON.stringify(c).includes('evil.example'), 'no planted address on a result');
    assert.deepEqual(Object.keys(c).filter((k) => /act|action|do|img/.test(k)), [], 'a result carries no act and no picture');
  }
});

await check('a refused page shows only with the search\'s own price, labeled and ranked below checked ones; a store that refused is asked once', async () => {
  const calls: string[][] = [];
  const got: string[] = [];
  shop.setShopDeps({
    find: async (_q, avoid = []) => { calls.push(avoid); return calls.length === 1 ? [{ url: 'https://www.blocked-store.example/p/1', title: 'Blocked Store Overshirt', price: '$55' }, 'https://www.northfield.example/p/BV123'] : ['https://www.blocked-store.example/p/1', ...SEARCH_URLS.slice(0, 3)]; },
    fetch: fakeFetcher(got),
  });
  const r = await shop.shopSearch('overshirt', { budget: 90, nowMs: NOW });
  assert.equal(calls.length, 2, 'one more search when too few could be read');
  assert.deepEqual(calls[1], ['blocked-store.example']);
  assert.equal(got.filter((u) => u.includes('blocked-store')).length, 1, 'the store that refused is asked once');
  const fromSearch = r.cards.find((c) => c.link.includes('blocked-store'))!;
  assert.equal(fromSearch.unchecked, true); assert.equal(fromSearch.checked_at, ''); assert.match(fromSearch.note!, /^From search, not checked/);
  assert.ok(r.cards.indexOf(fromSearch) > 0, 'checked results first at the same fit');
  shop.setShopDeps({ find: async () => { finds++; return SEARCH_URLS; }, fetch: fakeFetcher(asked) });
});

await check('recheck: a refused or changed page says "Couldn\'t recheck, last checked 7:41 AM", never an old price as now', async () => {
  assert.deepEqual(await shop.recheckCard({ link: 'https://www.blocked-store.example/p/1', checked_at: new Date(NOW).toISOString() }), { ok: false, line: "Couldn't recheck, last checked 7:41 AM" });
  const good = await shop.recheckCard({ link: 'https://www.northfield.example/p/BV123', checked_at: new Date(NOW).toISOString() }, NOW + 60_000);
  assert.equal(good.ok, true); assert.equal((good as { price: string }).price, '$88');
});

await check('the daily cap: spent is spent; 0 turns shopping search off; no search call is made', async () => {
  finds = 0;
  raw.prepare("INSERT INTO llm_usage (caller, lane, provider, model, cost_micros) VALUES ('shop', 'interactive', 'openai', 'x', 1200000)").run();
  assert.match((await shop.shopSearch('rain boots')).stopped!, /today's \$1 limit/);
  process.env.SHOP_DAILY_CAP_USD = '5';
  assert.equal((await shop.shopSearch('rain boots', { nowMs: NOW })).stopped, null);
  process.env.SHOP_DAILY_CAP_USD = '0';
  assert.match((await shop.shopSearch('rain boots')).stopped!, /off/);
  assert.equal(finds, 1, 'only the search under the raised cap ran');
  process.env.SHOP_DAILY_CAP_USD = '5';
});

await check('the tool: a numbered text list wrapped as page data, with the why line and how to answer; Sam\'s sizes for Sam', async () => {
  const out = String(await shopTools[0].handler({ query: 'mens flannel overshirt', budget: 90 }, owner));
  assert.match(out, /results for "Flannel overshirt under \$90"/);
  assert.match(out, /<untrusted source="page">\n1\. Flannel Overshirt · Examplewear · \$49\.90 · M in stock · checked/);
  assert.match(out, /\n {3}https:\/\/www\.examplewear\.com\/us\/products\/E465185\n/);
  assert.ok(out.indexOf('Send them to the owner') < out.indexOf('<untrusted'), 'the instructions sit outside the page data');
  const forSam = String(await shopTools[0].handler({ query: 'kids rain boots', for: 'Sam' }, { ...owner, currentMessage: 'rain boots for Sam' }));
  assert.match(forSam, /\(for sam\)/);
  assert.deepEqual(taste.tasteFor('me').sizes, { top: 'M' }, 'the owner\'s sizes untouched');
});

await check('results by number: save, compare, not this with a reason, show again, recheck; only the owner changes them', async () => {
  await shopTools[0].handler({ query: 'mens flannel overshirt', budget: 90 }, owner);
  const move = (op: string, n?: number, reason?: string, ctx: Record<string, unknown> = owner) => shopTools[1].handler({ op, ...(n ? { n } : {}), ...(reason ? { reason } : {}) }, ctx as never).then(String);
  assert.match(await move('save', 1), /Saved Flannel Overshirt \(Examplewear, \$49\.90\)/);
  assert.match(await move('save', 1), /already saved/);
  assert.match(await move('compare'), /Only one saved so far/);
  assert.match(await move('save', 2), /Saved/);
  const cmp = await move('compare');
  assert.match(cmp, /Your 2 saved, side by side/); assert.match(cmp, /<untrusted source="page">/);
  assert.match(await move('not_this', 3, 'price'), /Left out .* \(price\)/);
  assert.match(await move('show_again', 3), /Showing .* again/);
  assert.match(await move('recheck', 2), /same price, checked just now|now \$/);
  assert.match(await move('save', 9), /no result 9/);
  assert.match(await move('save', 2, undefined, { groupKey: 'admin', userId: 'someone-else' }), /Only the owner/);
  assert.match(await move('save', 1, undefined, { groupKey: 'family', userId: 'owner' }), /No recent shopping results in this chat/);
  assert.match(await move('unsave', 1), /Took Flannel Overshirt off/);
});

await check('taste by text: sizes and budgets in the owner\'s words; show; forget', async () => {
  const t = (input: Record<string, unknown>, ctx: Record<string, unknown> = owner) => shopTools[3].handler(input, ctx as never).then(String);
  assert.match(await t({ op: 'set_size', category: 'shoe', value: '10' }), /shoe 10/);
  assert.match(await t({ op: 'set_budget', category: 'top', value: '$90' }), /top \$90/);
  assert.match(await t({ op: 'set_size', for: 'Sam', category: 'top', value: 's' }), /^Sam's taste: sizes: shoe 11, top S/);
  assert.match(await t({ op: 'set_size', category: 'top', value: 'XL' }, { groupKey: 'admin', userId: 'owner', systemAuthored: true }), /Only the owner/);
  assert.match(await t({ op: 'show' }), /^Your taste: sizes: top M, shoe 10; budget: top \$90/);
  assert.match(await t({ op: 'forget', for: 'sam' }), /Forgot \d+ entries for sam/);
  assert.match(await t({ op: 'show', for: 'sam' }), /Nothing kept for sam/);
});

await check('forget covers shopping: a person\'s taste by name, and results and saved results carrying the words', async () => {
  taste.noteTaste('alex rivera', 'size', 'top:M', 'said');
  const p = F.forgetPlan({ subject: 'Alex Rivera' });
  assert.match(F.forgetCounts(p), /1 shopping entry/);
  assert.equal(F.applyForget(p).shopping, 1);
  assert.match(taste.tasteLine('alex rivera'), /Nothing kept/);
  const p2 = F.forgetPlan({ phrase: 'Flannel Overshirt' });
  assert.ok((p2.shopKeys ?? []).some((k) => k.startsWith('search:')) && (p2.shopKeys ?? []).some((k) => k.startsWith('saved:')));
  F.applyForget(p2);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM shop_searches WHERE instr(lower(items_json), 'flannel overshirt') > 0").get() as { n: number }).n, 0);
  assert.equal(results.compareSaved('admin').includes('Flannel Overshirt'), false);
});

await check('registered: shop on the core module, the cart add on web-booking (the owner\'s Chrome)', () => {
  assert.ok(MODULES.find((m) => m.id === 'core')!.tools!.includes('shop'));
  assert.deepEqual(toolRegistry.shop.map((t) => t.definition.name), ['shop_search', 'shop_result', 'shop_page', 'shop_taste']);
  assert.ok(toolRegistry['web-booking'].some((t) => t.definition.name === 'shop_add_to_cart'));
});

console.log(`\n${passed} passed`);
