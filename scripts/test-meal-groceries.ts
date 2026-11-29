// The meal plan's trips on Groceries by text (src/meal-groceries.ts) and the next trip into
// Instacart carts (instacart_cart next_trip): the list follows the plan, have / off this trip /
// ran out / undo, what we have, and carts only through the do_online path. Isolated DB, no network.
//   npm run test:meal-groceries
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-meal-groceries-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.MEAL_PLAN_STORE = 'Example Market';
process.env.INSTACART_STORES = 'Example Market, Example Club';

await import('../src/tools/index.js');
const dbm = await import('../src/db.js');
const m = await import('../src/meal-plan.js');
const g = await import('../src/meal-groceries.js');
const { cartsForTrip, instacartCartTools } = await import('../src/tools/instacart-cart.js');
const { mealPlanTools } = await import('../src/tools/meal-plans.js');
const { localYmd } = await import('../src/lib/time.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`ok - ${name}`); };
const db = dbm.default;
const TODAY = '2026-11-03';
const MONTH = '2026-12';
const list = () => dbm.getFamilyListByName('Groceries')!;
const open = () => dbm.listFamilyListItems({ list_id: list().id, status: 'open', limit: 500 });
function reset() {
  for (const t of ['meal_settings', 'meal_pantry', 'meal_prices', 'meal_custom_ingredients', 'meal_custom_recipes', 'meal_ratings', 'meal_plans', 'meal_plan_nights', 'meal_on_hand', 'meal_trip_removed']) db.exec(`DELETE FROM ${t}`);
  db.exec('DELETE FROM family_list_items');
}
m.getSettings();

await check('a trip already on Groceries follows a swap; one that is not stays off', async () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const trips = m.priceMonth(MONTH, TODAY).trips;
  const fresh = trips[1];
  m.pushTripToGroceries(fresh);
  assert.ok(g.tripOnList(fresh));
  assert.ok(!g.tripOnList(trips[2]));
  // Turn the week's dinners into leftovers: that trip's lines come off the list by themselves.
  const week = m.loadNights(MONTH).filter((n) => n.kind === 'cook' && n.date >= fresh.date && n.date < m.addDays(fresh.date, 7));
  g.following(() => { for (const n of week) m.setNight(n.date, 'leftovers'); }, TODAY);
  assert.equal(open().filter((x) => m.onTrip(x.notes, fresh)).length, 0);
  assert.ok(!open().some((x) => m.onTrip(x.notes, trips[2])), 'a trip never put on the list is not added');
});

await check('have it: a keep goes in the pantry, comes off the trip and the list; undo puts it back', async () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const trip = m.priceMonth(MONTH, TODAY).trips[0];
  m.pushTripToGroceries(trip);
  assert.ok(trip.items.some((x) => x.id === 'rice'));
  const line = g.markHave('rice', { today: TODAY });
  assert.match(line, /^Have it: long-grain rice\. Sat, Nov 28 Example Market trip now about \$/);
  assert.equal(m.pantryState('rice'), 1);
  assert.ok(!open().some((x) => x.text === 'long-grain rice'));
  assert.match(g.undoLast(TODAY), /Back on the trip: long-grain rice/);
  assert.equal(m.pantryState('rice'), null);
  assert.ok(open().some((x) => x.text === 'long-grain rice'));
  assert.equal(g.undoLast(TODAY), 'Nothing to put back.', 'undo works once');
});

await check('have it on fridge food counts it from the trip day; off this trip leaves the other trips alone', async () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const before = m.priceMonth(MONTH, TODAY);
  const twice = before.trips[0].items.find((x) => before.trips.slice(1).some((t) => t.items.some((y) => y.id === x.id)))!;
  m.pushTripToGroceries(before.trips[0]);
  const msg = g.removeLine(twice.name, { today: TODAY, date: before.trips[0].date });
  assert.match(msg, /^Off the Sat, Nov 28 Example Market trip:/);
  const after = m.priceMonth(MONTH, TODAY);
  assert.ok(!after.trips[0].items.some((x) => x.id === twice.id));
  assert.ok(after.trips.slice(1).some((t) => t.items.some((x) => x.id === twice.id)), 'later trips still buy it');
  assert.ok(!open().some((x) => x.text === twice.name && m.onTrip(x.notes, before.trips[0])));
  g.undoLast(TODAY);
  assert.ok(m.priceMonth(MONTH, TODAY).trips[0].items.some((x) => x.id === twice.id));
  const fridge = before.trips[0].items.find((x) => { const it = m.allIngredients().get(x.id)!; return !m.keepsInPantry(it) && !it.freeze && it.aisle !== 'Bread & tortillas'; })!;
  g.markHave(fridge.name, { today: TODAY });
  assert.ok(m.listOnHand().some((x) => x.ingredient === fridge.id && x.location === 'fridge' && x.counted === before.trips[0].date), 'in the house from the trip day');
});

await check('ran out: a staple and counted food come back onto the trips; unknown words say so', async () => {
  reset();
  m.addOnHand('ground-beef', 2, 'freezer', null, TODAY);
  assert.match(g.ranOut('salt', TODAY), /^Ran out: salt/);
  assert.equal(m.pantryState('salt'), 0);
  g.ranOut('ground beef', TODAY);
  assert.equal(m.listOnHand().length, 0);
  assert.match(g.undoLast(TODAY), /Back on hand: lean ground beef/);
  assert.equal(m.listOnHand().length, 1);
  assert.match(g.ranOut('dragon fruit', TODAY), /Nothing on the plan matches/);
  assert.match(g.markHave('dragon fruit', { today: TODAY }), /Nothing on the plan's trips matches/);
});

await check('what we have: what the owner said, the assumed basics, counted food', async () => {
  reset();
  m.setPantry(['flour'], true);
  m.addOnHand('salmon', 1.5, 'freezer', null, TODAY);
  m.addOnHand('ground-beef', 1, 'freezer', '2026-11-20', TODAY);
  const text = g.whatWeHave(TODAY);
  assert.match(text, /You said you have: all-purpose flour/);
  assert.match(text, /Assumed on hand: .*salt/);
  assert.match(text, /1\.5 lb salmon fillets \(freezer, since/);
  assert.match(text, /lean ground beef \(freezer, arriving/);
});

await check('the next trip goes on Groceries once, then into carts by store (that day\'s lines only)', async () => {
  reset();
  m.updateSettings({ bulk_store: 'Example Club' });
  m.buildPlan({ month: MONTH, today: TODAY });
  dbm.addFamilyListItem({ list_id: list().id, text: 'paper towels', notes: null, due_date: null, created_by_user_id: 'owner' });
  const next = g.nextTripForCart(TODAY);
  assert.ok(!('error' in next));
  if ('error' in next) return;
  assert.equal(next.date, '2026-11-28');
  assert.deepEqual(next.stores.sort(), ['Example Club', 'Example Market']);
  const count = open().length;
  g.nextTripForCart(TODAY);
  assert.equal(open().length, count, 'a second ask adds nothing');
  const carts = cartsForTrip(next.date, next.stores, new Date('2026-11-27T12:00:00Z'));
  assert.deepEqual(carts.map((c) => c.store).sort(), ['Example Club', 'Example Market']);
  assert.ok(carts.some((c) => c.items.includes('paper towels')), 'a loose line rides with the biggest cart');
  assert.equal(g.nextTripForCart('2027-06-01').hasOwnProperty('error'), true, 'no plan then: says so');
});

await check('instacart_cart next_trip: carts only, through do_online, and never started without the owner\'s own words', async () => {
  reset();
  const tool = instacartCartTools.find((t) => t.definition.name === 'instacart_cart')!;
  assert.ok('next_trip' in (tool.definition.input_schema.properties as Record<string, unknown>));
  assert.match(String(await tool.handler({ next_trip: true })), /No meal plan trip coming up/);
  const today = localYmd();
  const month = today.slice(0, 7);
  m.buildPlan({ month, today, from: today });
  m.buildPlan({ month: m.monthOf(m.addDays(`${month}-28`, 7)), today });
  const wb = await import('../src/web-booking.js');
  let browserRuns = 0;
  wb.setBookingDeps({ isConnected: () => true, runBrowser: async () => { browserRuns++; return '{"status":"done","summary":"x"}'; }, notify: async () => {}, withLock: async (_l: unknown, fn: () => Promise<unknown>) => fn(), timeoutMs: 2000 } as never);
  const out = String(await tool.handler({ next_trip: true }));
  assert.equal(browserRuns, 0, 'nothing ran in Chrome');
  assert.ok(open().length > 0, 'the trip went on Groceries first');
  const action = db.prepare("SELECT status, payload_json FROM actions WHERE tool_name = 'web_task' ORDER BY id DESC LIMIT 1").get() as { status: string; payload_json: string } | undefined;
  assert.ok(action, `staged, not run: ${out.slice(0, 120)}`);
  assert.equal(action!.status, 'proposed', 'no owner words: it waits for their go');
  assert.match(action!.payload_json, /instacart\.com/);
  assert.match(action!.payload_json, /Do NOT check out/);
});

await check('meal tools: settings by text, every tool there, owner-neutral wording', async () => {
  reset();
  const tool = (name: string) => mealPlanTools.find((t) => t.definition.name === name)!;
  const s = String(await tool('meal_plan_settings').handler({ servings: 2, store: 'Corner Shop', prep_day: 'mon' }));
  assert.match(s, /Serves 2\. .*Store: Corner Shop/);
  assert.match(s, /Prep day: mon/);
  assert.equal(m.getSettings().prep_day, 1);
  const names = mealPlanTools.map((t) => t.definition.name);
  for (const n of ['meal_plan_build', 'meal_plan_swap', 'meal_plan_to_groceries', 'meal_prep', 'meal_groceries', 'meal_recipe_add', 'meal_on_hand']) assert.ok(names.includes(n), n);
  for (const t of mealPlanTools) assert.doesNotMatch(JSON.stringify(t.definition), /\b(he|his|him)\b/i, `${t.definition.name} says the owner, not he`);
  assert.match(String(await tool('meal_groceries').handler({ action: 'have', item: 'rice' }, { groupKey: 'admin', userId: 'owner', systemAuthored: true } as never)), /Only the owner/, 'the assistant\'s own run never changes the shared list');
  assert.match(String(await tool('meal_plan_to_groceries').handler({ month: '2026-12' })), /Only the owner/);
  const what = String(await tool('meal_groceries').handler({ action: 'what_we_have' }));
  assert.match(what, /Assumed on hand/);
});

console.log(`\n${passed} passed`);
