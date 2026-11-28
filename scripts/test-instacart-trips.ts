// The Groceries list becomes one cart per store, in one job; the assistant only builds carts.
//   npm run test:instacart-trips
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-trips-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.INSTACART_STORES = 'Example Market, Example Club';
process.env.INSTACART_ACCOUNT_EMAIL = 'alex@example.com';
await import('../src/tools/index.js');
const { groceryTrips, groceryListText, storeOf } = await import('../src/lib/grocery-trips.js');
const { tripsToFill, instacartTripsTask, instacartTask } = await import('../src/tools/instacart-cart.js');
const { ORDER_TOOLS, CART_ONLY_LINE } = await import('../src/tools/actions.js');

let passed = 0;
const check = (name: string, fn: () => void) => { fn(); passed++; console.log(`ok - ${name}`); };

const line = (text: string, quantity: string | null, notes: string | null) => ({ text, quantity, notes });
const lines = [
  line('eggs', '1 dozen', 'for Saturday, Example Market'),
  line('bacon', '1 pack', 'Example Market'),
  line('butter', '4 lb pack', 'store: Example Club'),
  line('Foil', null, null),
  line('eggs', '1 dozen', 'example market, next week'),
];
const trips = groceryTrips(lines);

check('one trip per store, biggest first; no-store lines last', () => {
  assert.deepEqual(trips.map((t) => t.store), ['Example Market', 'Example Club', null]);
  assert.equal(trips[0].items.length, 2, 'same line twice is one line; store case does not split a trip');
  assert.deepEqual(trips[1].items, ['4 lb pack butter']);
  assert.equal(storeOf('store: Corner Shop · organic'), 'Corner Shop', 'a "store:" note names any store');
  assert.equal(storeOf('ask for the ripe ones'), null);
});

check('carts to fill: loose lines ride with the biggest trip; a named store takes only its own lines', () => {
  const both = tripsToFill(trips);
  assert.deepEqual(both.map((t) => t.store), ['Example Market', 'Example Club']);
  assert.ok(both[0].items.includes('Foil'));
  assert.ok(!both[1].items.includes('Foil'));
  const club = tripsToFill(trips, 'example club');
  assert.equal(club.length, 1);
  assert.equal(club[0].store, 'Example Club');
  assert.ok(!club[0].items.includes('1 dozen eggs'));
  assert.equal(tripsToFill(trips, 'Another Store')[0].items.length, 4, 'a store not on the list gets every line');
  assert.deepEqual(tripsToFill([]), []);
  assert.deepEqual(tripsToFill([{ store: null, items: ['milk'] }]), [{ store: null, items: ['milk'] }]);
});

check('the job: right account, never checks out, never removes anything, one cart per store', () => {
  const both = tripsToFill(trips);
  for (const task of [instacartTripsTask(both), instacartTask(['milk'])]) {
    assert.match(task, /alex@example\.com/);
    assert.match(task, /Do NOT check out/);
    assert.match(task, /places the orders? themselves/);
    assert.doesNotMatch(task, /family groceries|grocery list|groceries list/i, 'must not re-trigger the list attachment');
  }
  assert.match(instacartTripsTask(both), /Cart 1, store: Example Market[\s\S]*Cart 2, store: Example Club/);
  assert.match(instacartTripsTask(both), /never remove anything/);
  assert.match(groceryListText(trips), /No store set:\n1\. Foil/);
});

check('website jobs get the list; tools find do_online by name; a waiting cart job is closed first', () => {
  const web = readFileSync('src/tools/web-task.ts', 'utf8');
  assert.ok(web.includes('The Family Groceries list as of now'));
  const cart = readFileSync('src/tools/instacart-cart.ts', 'utf8');
  assert.ok(cart.includes('closeWaitingCartJobs();'));
  for (const f of ['src/tools/instacart-cart.ts', 'src/tools/rides.ts']) assert.doesNotMatch(readFileSync(f, 'utf8'), /webTaskTools\[0\]/, `${f} picks do_online by name`);
});

check('carts only: nothing places an order', () => {
  assert.ok(ORDER_TOOLS.has('browser_reorder'));
  assert.match(CART_ONLY_LINE, /never places orders/);
  assert.doesNotMatch(readFileSync('src/tools/actions.ts', 'utf8'), /runBrowserReorder/);
});

console.log(`\n${passed} passed`);
