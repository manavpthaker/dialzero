// A delivered receipt settles Groceries: bought lines check off, lines the owner took off clear, once.
//   npm run test:instacart-receipts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-receipts-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.INSTACART_STORES = 'Example Club, Example Market';

const { default: db, addFamilyListItem, getFamilyListByName, createFamilyList, listFamilyListItems } = await import('../src/db.js');
const { applyReceipt, boughtIn, parseReceipt, runInstacartReceipts, settle } = await import('../src/instacart-receipts.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`ok - ${name}`); };

const RECEIPT = `Instacart

[Your order from Example Club was placed on November 8th, 2026 and delivered on November 8th, 2026 at 4:20 PM](https://example.com)

## Items found (Example Club)

### Dairy

Club Brand Organic 2% Reduced Fat Milk (Half Gallon, 3-count)
1 x $14.29 Final item price: $14.29
Club Brand Aged Parmigiano Reggiano Cheese, Shredded (1 lb)
1 x $22.38 Final item price: $22.38
Club Brand, Organic Almond Beverage, Vanilla (32 fl oz, 6-Count)
1 x $11.18 Final item price: $11.18

### Items not found

Pantry Co, Chick Peas (15.5 oz, 8-Count)
1 x $9.99 Final item price: $9.99

## Order Totals

Items Subtotal $47.85
Tip $33.48
Service Fee $21.46
Total $391.53
`;

await check('parse: store, bought items, not-found items left out, totals', () => {
  const r = parseReceipt(RECEIPT)!;
  assert.equal(r.store, 'Example Club');
  assert.equal(r.items.length, 3, 'a not-found item was not bought');
  assert.deepEqual([r.total, r.tip, r.serviceFee], [391.53, 33.48, 21.46]);
});

await check('matching a list line to a product name', () => {
  const has = (l: string, ...i: string[]) => boughtIn(l, i);
  assert.ok(has('grated Parmesan', 'Club Brand Aged Parmigiano Reggiano Cheese, Shredded'));
  assert.ok(has('almond milk', 'Club Brand, Organic Almond Beverage, Vanilla'));
  assert.ok(has('lean ground beef', 'Farm Brand 93% Lean, 7% Fat Ground Beef - Grass Fed'));
  assert.ok(has('white fish fillets (cod or tilapia)', 'Fresh Previously Frozen Alaska Cod Fillet'));
  assert.ok(has('chickpeas', 'Pantry Co, Chick Peas'));
  assert.ok(has('breadcrumbs', 'Store Brand Plain Bread Crumbs'));
  assert.ok(has('gold potatoes', 'Store Brand Organic Gold Potatoes'));
  assert.ok(has('gold potatoes', 'Store Brand Organic Yellow Potatoes'));
  assert.ok(has('sandwich bread', 'Store Brand White Sandwich Enriched Sliced Bread'));
  assert.ok(has('jasmine or basmati rice', 'Pantry Co, Basmati Rice'));
  assert.ok(!has('spaghetti', 'Spaghetti Squash'), 'squash is not pasta');
  assert.ok(!has('sandwich bread', 'Store Brand Plain Bread Crumbs'), 'bread crumbs are not bread');
  assert.ok(!has('Milk', 'Dairy Co Plain Whole Milk Greek Yogurt'), 'yogurt is not milk');
  assert.ok(!has('butter', 'Club Brand Organic Peanut Butter'), 'peanut butter is not butter');
  assert.ok(!has('chicken drumsticks', 'Drumstick Mini Chocolate Sundae Cones'), 'ice cream is not chicken');
});

const L = (id: number, text: string, notes: string | null, due: string | null = null) => ({ id, text, notes, due_date: due });

await check('settle: only this store; later trips and no-store lines stay', () => {
  const r = parseReceipt(RECEIPT)!;
  const s = settle({ store: 'Example Club', items: r.items }, [
    L(1, 'Milk', 'Example Club'),
    L(2, 'butter', 'Example Club', '2026-11-07'),
    L(3, 'eggs', 'Example Market', '2026-11-07'),
    L(4, 'Foil', null),
    L(5, 'salsa', 'Example Club', '2026-11-14'),
  ], '2026-11-08');
  assert.deepEqual(s.bought.map((x) => x.id), [1]);
  assert.deepEqual(s.tookOff.map((x) => x.id), [2]);
});

await check('"took off" needs proof: out of stock, undated and vague lines stay open; peanut butter can be peanut butter', () => {
  const lines = [
    L(11, 'Peanut butter', 'Example Market', '2026-11-08'),
    L(12, 'Butter', 'Example Market', '2026-11-08'),
    L(13, 'Basil', 'Example Market', '2026-11-08'),
    L(14, "the kids' snacks", 'Example Market', '2026-11-08'),
    L(15, 'Milk', 'Example Market', null),
    L(16, 'Paprika', 'Example Market', '2026-11-08'),
  ];
  const got = settle({ store: 'Example Market', items: ['Spread Co Creamy Peanut Butter'], unavailable: ['Fresh Basil Bunch'] }, lines, '2026-11-08');
  assert.deepEqual(got.bought.map((x) => x.id), [11]);
  assert.deepEqual(got.tookOff.map((x) => x.id), [12, 16]);
});

await check('a cut-off receipt (only some items shown) never clears a line', () => {
  const cut = `Instacart

[Your order from Example Club was placed on November 8th, 2026 and delivered on November 8th, 2026 at 4:06 PM](https://example.com) Instacart Order Id:** 1**

22 Items Found 1 Adjustment

## Adjustments (Example Club)

1

### Not Charged

Club Brand Aged Parmigiano Reggiano Cheese, Shredded, 1 lb (each)
Item 186626
Refunded 1

## Items found (Example Club)

22

### Frozen Foods

Club Brand Farm-Raised Raw Shrimp, Peeled, Deveined, 31-40-count, 2 lbs (each)
Item 1337852
1 x $18.15 Final item price: $18.15

### Dairy & Eggs

Club Brand, Organic Almond Beverage, Vanilla, 32 fl oz, 6-Count (6 x 32 fl oz)
Item 1002373
1 x $11.18 Final item price: $11.18

[See more items](https://example.com)

## Order Totals

Items Subtotal $312.37
Tip $31.24
Total $365.44
`;
  const p = parseReceipt(cut)!;
  assert.equal(p.items.length, 2);
  assert.ok(p.items[0].startsWith('Club Brand Farm-Raised'), p.items[0]);
  assert.equal(p.complete, false);
  assert.ok(p.unavailable.some((x) => /Parmigiano/.test(x)));
  const got = settle(p, [L(1, 'peeled shrimp', 'Example Club', '2026-11-07'), L(2, 'butter', 'Example Club', '2026-11-07'), L(3, 'almond milk', 'Example Club')], '2026-11-08');
  assert.deepEqual(got.bought.map((x) => x.id), [1, 3]);
  assert.deepEqual(got.tookOff, []);
});

await check('a plain-text receipt (section titles without markdown) parses the same way', () => {
  const plain = RECEIPT.replace(/^#+\s*/gm, '');
  const p = parseReceipt(plain)!;
  assert.equal(p.items.length, 3);
  assert.ok(p.unavailable.some((x) => /Chick Peas/.test(x)));
});

await check('against the database, through the poller: once, with the order kept', async () => {
  const list = getFamilyListByName('Groceries') ?? { id: createFamilyList('Groceries') };
  const add = (text: string, notes: string, due?: string) => addFamilyListItem({ list_id: list.id, text, notes, ...(due ? { due_date: due } : {}), created_by_user_id: 'test' });
  const milk = add('Milk', 'Example Club');
  const rice = add('rice', 'Example Club', '2026-11-08');
  const told: string[] = [];
  const search = async () => [
    { id: 'm900', subject: 'Your Instacart order receipt', date: '2026-11-08T21:00:00Z', body: RECEIPT },
    { id: 'm901', subject: 'Your Example Club order is confirmed', date: '2026-11-08T18:00:00Z', body: 'no items' },
  ];
  assert.equal(await runInstacartReceipts({ search, tell: (l) => { told.push(l); } }), 1);
  assert.equal(told.length, 1);
  assert.match(told[0], /Example Club delivered\. 1 line checked off Groceries\. Cleared what you took off: rice\./);
  const row = (id: number) => db.prepare('SELECT status, archived_at FROM family_list_items WHERE id = ?').get(id) as { status: string; archived_at: string | null };
  assert.equal(row(milk).status, 'completed');
  assert.ok(row(rice).archived_at, 'took off: cleared, not counted as bought');
  assert.equal(row(rice).status, 'open');
  assert.equal(listFamilyListItems({ list_id: list.id, status: 'open', limit: 50 }).filter((x) => x.text === 'rice').length, 0);
  const ord = db.prepare('SELECT store, total, tip, bought, cleared FROM instacart_orders WHERE message_id = ?').get('m900');
  assert.deepEqual({ ...(ord as object) }, { store: 'Example Club', total: 391.53, tip: 33.48, bought: 1, cleared: 1 });
  assert.equal(await runInstacartReceipts({ search, tell: (l) => { told.push(l); } }), 0, 'seen before: nothing changes');
  assert.equal(told.length, 1);
  assert.equal(await runInstacartReceipts({ search: async () => { throw new Error('email down'); }, tell: () => {} }), 0);
  assert.equal(applyReceipt('m902', 'not a receipt', '2026-11-08'), null);
});

rmSync(tempRoot, { recursive: true, force: true });
console.log(`\n${passed} passed`);
