// Month planner (src/meal-plan.ts): whole-pack pricing, trips, budget, pantry, swaps, prep day,
// the Groceries list staying in step with the plan, the owner's own saved dinners, forget.
// Isolated DB; no model or network.
//   npm run test:meal-plans
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-meals-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.MEAL_PLAN_STORE = 'Example Market';
delete process.env.MEAL_PLAN_SERVINGS;
delete process.env.MEAL_PLAN_SHOP_DAY;

const dbm = await import('../src/db.js');
const m = await import('../src/meal-plan.js');
const { CATALOG_INGREDIENTS, CATALOG_RECIPES } = await import('../src/meal-catalog.js');
const prepChecks = await import('../src/prep-checks.js');
const forget = await import('../src/memory/forget.js');

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const TODAY = '2026-11-03';
const MONTH = '2026-12';
const db = dbm.default;
function reset() {
  for (const t of ['meal_settings', 'meal_pantry', 'meal_prices', 'meal_custom_ingredients', 'meal_custom_recipes', 'meal_ratings', 'meal_plans', 'meal_plan_nights', 'meal_on_hand', 'meal_trip_removed']) {
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec('DELETE FROM family_list_items');
}
m.getSettings();
prepChecks.prepDone('2000-01-02');

check('every recipe ingredient exists and every recipe has steps', () => {
  const ids = new Set(CATALOG_INGREDIENTS.map((x) => x.id));
  assert.equal(ids.size, CATALOG_INGREDIENTS.length);
  const recipeIds = new Set(CATALOG_RECIPES.map((x) => x.id));
  assert.equal(recipeIds.size, CATALOG_RECIPES.length);
  for (const r of CATALOG_RECIPES) {
    assert.ok(r.steps.length > 0, r.id);
    for (const [id, amount] of r.ingredients) {
      assert.ok(ids.has(id), `${r.id} uses unknown ${id}`);
      assert.ok(amount > 0, `${r.id} ${id}`);
    }
  }
});

check('generic defaults: the store comes from the owner\'s setting, nothing else assumed', () => {
  reset();
  const s = m.getSettings();
  assert.equal(s.store, 'Example Market');
  assert.equal(s.bulk_store, null);
  assert.equal(s.servings, 4);
  assert.equal(s.kid_friendly, false);
  assert.deepEqual(s.allergies, []);
  const env = { INSTACART_STORES: 'Corner Shop, Example Club' } as NodeJS.ProcessEnv;
  assert.equal(m.defaultSettings(env).store, 'Corner Shop', 'no MEAL_PLAN_STORE: the first Instacart store');
  assert.equal(m.defaultSettings({} as NodeJS.ProcessEnv).store, '', 'none set: no store named');
  assert.equal(m.defaultSettings({ MEAL_PLAN_SERVINGS: '2', MEAL_PLAN_SHOP_DAY: 'Sunday' } as NodeJS.ProcessEnv).servings, 2);
  assert.equal(m.defaultSettings({ MEAL_PLAN_SHOP_DAY: 'Sunday' } as NodeJS.ProcessEnv).shop_day, 0);
  assert.equal(m.storeLabel(''), 'Groceries');
});

check('a month: dinners on cook days, leftovers on Friday, nothing repeats', () => {
  reset();
  const { nights } = m.buildPlan({ month: MONTH, today: TODAY });
  assert.equal(nights.length, 31);
  for (const n of nights) {
    const day = m.weekday(n.date);
    if (day === 5) assert.equal(n.kind, 'leftovers');
    else if (day === 6) assert.equal(n.kind, 'out');
    else { assert.equal(n.kind, 'cook'); assert.ok(n.recipe_id); }
  }
  const cooks = nights.filter((n) => n.recipe_id).map((n) => n.recipe_id);
  assert.equal(new Set(cooks).size, cooks.length, 'no dinner twice with a full catalog to pick from');
});

check('no protein two cooked nights in a row, and weeknights stay under the limit', () => {
  const nights = m.loadNights(MONTH);
  const recipes = new Map(CATALOG_RECIPES.map((x) => [x.id, x]));
  let prev: { date: string; protein: string } | null = null;
  for (const n of nights) {
    if (!n.recipe_id) { prev = null; continue; }
    const r = recipes.get(n.recipe_id)!;
    if (prev) assert.notEqual(r.protein, prev.protein, `${prev.date} and ${n.date}`);
    prev = { date: n.date, protein: r.protein };
    const day = m.weekday(n.date);
    if (day !== 0 && day !== 6) assert.ok(r.minutes <= 40, `${r.name} on a weeknight`);
  }
});

check('same month and seed gives the same plan; a new variation differs', () => {
  reset();
  const a = m.buildPlan({ month: MONTH, today: TODAY }).nights.map((n) => n.recipe_id);
  const b = m.buildPlan({ month: MONTH, today: TODAY }).nights.map((n) => n.recipe_id);
  assert.deepEqual(a, b);
  const c = m.buildPlan({ month: MONTH, today: TODAY, seed: 'again' }).nights.map((n) => n.recipe_id);
  assert.notDeepEqual(a, c);
});

check('whole packs: 1.25 lb needs a whole pack, and two dinners share one', () => {
  reset();
  const nights = [
    { date: '2026-12-07', kind: 'cook' as const, recipe_id: 'turkey-tacos' },
    { date: '2026-12-08', kind: 'cook' as const, recipe_id: 'fish-tacos' },
  ];
  const priced = m.priceNights(nights, m.getSettings(), TODAY);
  const lines = priced.trips.flatMap((t) => t.items);
  assert.equal(lines.find((x) => x.id === 'ground-turkey')!.packs, 2, '1.25 lb of 1 lb packs');
  const tortilla = lines.find((x) => x.id === 'tortilla')!;
  assert.equal(tortilla.packs, 2, '16 tortillas across 10-packs');
  assert.deepEqual(tortilla.forDinners.sort(), ['Fish tacos with lime slaw', 'Turkey tacos']);
  assert.ok(priced.total >= priced.usedValue, 'packs cost at least what the dinners use');
});

check('freezer and pantry goods buy once on the first trip; fresh buys weekly', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const { trips } = m.priceMonth(MONTH, TODAY);
  assert.equal(trips[0].kind, 'stock-up');
  assert.ok(trips.length >= 4, `${trips.length} trips`);
  assert.equal(trips[0].date, '2026-11-28', 'the Saturday before Dec 1');
  assert.ok(trips.every((t) => t.store === 'Example Market'));
  const ingredients = new Map(CATALOG_INGREDIENTS.map((x) => [x.id, x]));
  for (const trip of trips.slice(1)) {
    for (const line of trip.items) {
      const item = ingredients.get(line.id)!;
      assert.ok(!item.freeze && item.shelfDays < 34, `${line.name} on a fresh trip`);
    }
  }
  assert.ok(trips[0].items.some((x) => ingredients.get(x.id)!.freeze));
});

check('fresh goods are never bought so early they spoil before the dinner', () => {
  const nights = m.loadNights(MONTH);
  const { trips } = m.priceMonth(MONTH, TODAY);
  const recipes = new Map(CATALOG_RECIPES.map((x) => [x.id, x]));
  const ingredients = new Map(CATALOG_INGREDIENTS.map((x) => [x.id, x]));
  for (const n of nights) {
    if (!n.recipe_id) continue;
    for (const [id] of recipes.get(n.recipe_id)!.ingredients) {
      const item = ingredients.get(id)!;
      if (item.freeze || item.staple) continue;
      const shop = [...trips].reverse().find((t) => t.date <= n.date && t.items.some((x) => x.id === id))!;
      const gap = (Date.parse(n.date) - Date.parse(shop.date)) / 86400000;
      assert.ok(gap <= item.shelfDays, `${item.name} waits ${gap} days for ${n.date}, keeps ${item.shelfDays}`);
    }
  }
});

check('every item a dinner needs lands on some trip', () => {
  const { trips } = m.priceMonth(MONTH, TODAY);
  const bought = new Set(trips.flatMap((t) => t.items.map((x) => x.id)));
  const ingredients = new Map(CATALOG_INGREDIENTS.map((x) => [x.id, x]));
  const recipes = new Map(CATALOG_RECIPES.map((x) => [x.id, x]));
  for (const n of m.loadNights(MONTH)) {
    if (!n.recipe_id) continue;
    for (const [id] of recipes.get(n.recipe_id)!.ingredients) {
      if (!ingredients.get(id)!.staple) assert.ok(bought.has(id), `${id} for ${n.date}`);
    }
  }
});

check('a plan built today never schedules a trip in the past', () => {
  reset();
  m.buildPlan({ month: '2026-11', today: '2026-11-10' });
  assert.equal(m.loadNights('2026-11')[0].date, '2026-11-10');
  assert.ok(m.priceMonth('2026-11', '2026-11-10').trips[0].date >= '2026-11-10');
});

check('skip dates carry no dinner and no groceries', () => {
  reset();
  const { nights, priced } = m.buildPlan({ month: MONTH, today: TODAY, skip_dates: ['2026-12-14', '2026-12-15'] });
  assert.equal(nights.find((n) => n.date === '2026-12-14')!.kind, 'skip');
  assert.equal(nights.find((n) => n.date === '2026-12-15')!.recipe_id, null);
  assert.ok(priced.total > 0);
});

check('rebuilding keeps nights already past', () => {
  reset();
  const first = m.buildPlan({ month: '2026-11', today: '2026-11-03' }).nights;
  const again = m.buildPlan({ month: '2026-11', today: '2026-11-16', seed: 'redo' }).nights;
  for (const night of first.filter((n) => n.date < '2026-11-16')) assert.deepEqual(again.find((n) => n.date === night.date), night);
});

check('a budget pulls the month down and says plainly when it cannot fit', () => {
  reset();
  const free = m.buildPlan({ month: MONTH, today: TODAY }).priced.total;
  m.updateSettings({ monthly_budget: Math.round(free * 0.9) });
  const fit = m.buildPlan({ month: MONTH, today: TODAY }).priced.total;
  assert.ok(fit < free, `${fit} vs ${free}`);
  m.updateSettings({ monthly_budget: 20 });
  m.buildPlan({ month: MONTH, today: TODAY });
  assert.match(m.formatPlan(MONTH, m.priceMonth(MONTH, TODAY)), /OVER your \$20 budget/);
});

check('pantry: marked on hand comes off the bill, stays off, and comes back when out', () => {
  reset();
  const before = m.buildPlan({ month: MONTH, today: TODAY }).priced;
  assert.ok(before.trips.some((t) => t.items.some((x) => x.id === 'rice')));
  m.setPantry(['rice'], true);
  const on = m.priceMonth(MONTH, TODAY);
  assert.ok(!on.trips.some((t) => t.items.some((x) => x.id === 'rice')));
  assert.ok(on.total < before.total);
  assert.ok(on.pantrySavings > before.pantrySavings);
  m.setPantry(['rice'], false);
  assert.equal(m.priceMonth(MONTH, TODAY).total, before.total);
});

check('swap: options quote a real change, nothing saves until chosen, and the total follows', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const date = m.loadNights(MONTH).find((n) => n.kind === 'cook')!.date;
  const before = m.loadNights(MONTH);
  const base = m.priceMonth(MONTH, TODAY).total;
  const options = m.swapOptions(date, 3, TODAY);
  assert.ok(options.length > 0);
  assert.deepEqual(m.loadNights(MONTH), before, 'looking changes nothing');
  m.setNight(date, 'cook', options[0].recipe.id);
  assert.equal(Math.round((m.priceMonth(MONTH, TODAY).total - base) * 100) / 100, options[0].delta);
});

check('leftovers night takes its groceries off; move swaps two nights', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const base = m.priceMonth(MONTH, TODAY).total;
  const cooks = m.loadNights(MONTH).filter((n) => n.kind === 'cook');
  const [a, b] = [cooks[0], cooks[1]];
  m.moveNight(a.date, b.date);
  const after = m.loadNights(MONTH);
  assert.equal(after.find((n) => n.date === a.date)!.recipe_id, b.recipe_id);
  assert.equal(after.find((n) => n.date === b.date)!.recipe_id, a.recipe_id);
  m.setNight(cooks[2].date, 'leftovers');
  assert.ok(m.priceMonth(MONTH, TODAY).total < base);
});

check('allergies and dislikes keep those dinners out, hidden ones too', () => {
  reset();
  m.updateSettings({ allergies: ['peanut', 'shellfish'], dislikes: ['cilantro', 'pork'] });
  m.rateRecipe('fish-tacos', null, true);
  m.buildPlan({ month: MONTH, today: TODAY });
  const used = m.loadNights(MONTH).map((n) => n.recipe_id).filter(Boolean);
  for (const out of ['chicken-stir-fry', 'shrimp-pasta', 'shrimp-fried-rice', 'chana-masala', 'pork-chops', 'sausage-penne', 'pork-fried-rice', 'fish-tacos']) {
    assert.ok(!used.includes(out), out);
  }
});

check('an impossible filter says so instead of planning nothing', () => {
  reset();
  m.updateSettings({ dislikes: ['salt', 'rice', 'tortilla', 'onion', 'spaghetti', 'penne', 'noodle', 'egg', 'bun', 'potato', 'bread', 'garlic'] });
  assert.throws(() => m.buildPlan({ month: MONTH, today: TODAY }), /No dinners fit/);
});

check('kid-friendly only, when the owner turns it on, filters by the recipe flag', () => {
  reset();
  m.updateSettings({ kid_friendly: true });
  assert.ok(m.buildPlan({ month: MONTH, today: TODAY }).nights.some((n) => n.kind === 'cook'));
});

check('a saved dinner scales to 4 servings, reuses ingredients, needs a price for new ones, and plans lean on it', () => {
  reset();
  assert.throws(() => m.addRecipe({
    name: 'Mystery', minutes: 20, protein: 'veg', steps: ['Cook.'],
    ingredients: [{ name: 'dragon fruit', amount: 1 }],
  }), /needs unit, pack and price/);
  const saved = m.addRecipe({
    name: 'Alex Rivera potato hash', minutes: 30, protein: 'veg', servings: 2, steps: ['Cook.'],
    source_url: 'https://example.com/hash',
    ingredients: [
      { name: 'gold potatoes', amount: 1 },
      { name: 'hash seasoning', amount: 2, unit: 'tsp', pack: 30, price: 4.5, shelf_days: 365 },
    ],
  });
  assert.deepEqual(saved.ingredients[0], ['potato', 2]);
  assert.deepEqual(saved.ingredients[1], ['hash-seasoning', 4]);
  assert.equal(m.findRecipe('potato hash')!.id, 'alex-rivera-potato-hash');
  assert.equal(m.allRecipes().find((x) => x.id === saved.id)!.home, true, 'a saved dinner is the owner\'s own');
  const priced = m.priceNights([{ date: '2026-12-07', kind: 'cook', recipe_id: saved.id }], m.getSettings(), TODAY);
  assert.ok(priced.trips[0].items.some((x) => x.id === 'hash-seasoning'));
  m.buildPlan({ month: MONTH, today: TODAY });
  assert.ok(m.loadNights(MONTH).some((n) => n.recipe_id === saved.id), 'the owner\'s own dinner gets planned');
  assert.throws(() => m.addRecipe({ name: 'Turkey tacos', minutes: 20, protein: 'turkey', steps: ['x'], ingredients: [{ name: 'ground turkey', amount: 1 }] }), /already called/);
});

check('forget takes a saved dinner, its ingredient, its rating and the nights that used it', () => {
  const plan = forget.forgetPlan({ phrase: 'Alex Rivera' });
  assert.ok((plan.mealKeys ?? []).includes('recipe:alex-rivera-potato-hash'));
  assert.match(forget.forgetCounts(plan), /meal plan entr/);
  m.rateRecipe('alex-rivera-potato-hash', 5);
  forget.applyForget(plan);
  assert.equal(m.findRecipe('potato hash'), undefined);
  assert.ok(!m.loadNights(MONTH).some((n) => n.recipe_id === 'alex-rivera-potato-hash'));
  assert.doesNotMatch(m.formatPlan(MONTH), /alex-rivera|Alex Rivera/i);
  const p2 = forget.forgetPlan({ phrase: 'hash seasoning' });
  assert.ok((p2.mealKeys ?? []).includes('ingredient:hash-seasoning'));
  forget.applyForget(p2);
  assert.equal(m.allIngredients().get('hash-seasoning'), undefined);
});

check('a corrected price changes every plan after it', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const base = m.priceMonth(MONTH, TODAY).total;
  const line = m.priceMonth(MONTH, TODAY).trips[0].items[0];
  m.setPrice(line.id, 500);
  assert.ok(m.priceMonth(MONTH, TODAY).total > base + 100);
});

check('Groceries: one trip goes on with its store, a re-push is a no-op, a smaller trip removes', () => {
  reset();
  const list = dbm.getFamilyListByName('Groceries')!;
  m.buildPlan({ month: MONTH, today: TODAY });
  const trip = m.priceMonth(MONTH, TODAY).trips[1];
  const first = m.pushTripToGroceries(trip);
  assert.equal(first.added, trip.items.length);
  const open = dbm.listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 });
  assert.equal(open.length, trip.items.length);
  assert.ok(open.every((x) => x.due_date === trip.date));
  assert.ok(open.every((x) => /store: Example Market/.test(x.notes ?? '')), 'the line says its store, so the cart knows it');
  assert.ok(open.every((x) => x.created_by_user_id === 'assistant'));
  const again = m.pushTripToGroceries(trip);
  assert.deepEqual([again.added, again.updated, again.removed], [0, 0, 0]);
  const third = m.pushTripToGroceries({ ...trip, items: trip.items.slice(1) });
  assert.equal(third.removed, 1);
});

check('Groceries: lines added by hand are left alone and not doubled', () => {
  reset();
  const list = dbm.getFamilyListByName('Groceries')!;
  dbm.addFamilyListItem({ list_id: list.id, text: 'Onions', created_by_user_id: 'owner' });
  dbm.addFamilyListItem({ list_id: list.id, text: 'Birthday candles', created_by_user_id: 'partner' });
  const trip = {
    date: '2026-12-05', store: 'Example Market', kind: 'fresh' as const, total: 6,
    items: [
      { id: 'onion', name: 'yellow onions', aisle: 'Produce', packs: 1, packLabel: '3 lb bag', cost: 3.5, forDinners: ['Dal'] },
      { id: 'carrot', name: 'carrots', aisle: 'Produce', packs: 1, packLabel: '2 lb bag', cost: 2.5, forDinners: ['Dal'] },
    ],
  };
  const r = m.pushTripToGroceries(trip);
  assert.deepEqual(r.alreadyThere, ['Onions']);
  assert.equal(r.added, 1);
  m.pushTripToGroceries({ ...trip, total: 0, items: [] });
  const after = dbm.listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 }).map((x) => x.text);
  assert.ok(after.includes('Onions') && after.includes('Birthday candles') && !after.includes('carrots'));
});

check('two trips on the same day at two stores never touch each other on Groceries', () => {
  reset();
  m.updateSettings({ bulk_store: 'Example Club' });
  const { priced } = m.buildPlan({ month: MONTH, today: TODAY });
  const bulk = priced.trips.filter((t) => t.store === 'Example Club');
  const regular = priced.trips.filter((t) => t.store === 'Example Market');
  assert.equal(bulk.length, 1, 'one bulk run');
  assert.ok(regular.length >= 4, 'weekly regular trips');
  assert.equal(bulk[0].date, regular[0].date, 'both on the first shopping day');
  assert.equal(bulk[0].items.find((x) => x.id === 'rice')?.packLabel, '25 lb bag');
  assert.ok(!regular.some((t) => t.items.some((x) => x.id === 'rice')));
  m.pushTripToGroceries(regular[0]);
  const list = dbm.getFamilyListByName('Groceries')!;
  const count = dbm.listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 }).length;
  m.pushTripToGroceries(bulk[0]);
  const open = dbm.listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 });
  assert.ok(open.length > count, 'bulk lines added, regular lines kept');
  assert.equal(m.pushTripToGroceries(regular[0]).removed, 0);
});

check('no store set: the trip is just Groceries and its lines carry no store', () => {
  reset();
  m.updateSettings({ store: '' });
  m.buildPlan({ month: MONTH, today: TODAY });
  const trip = m.priceMonth(MONTH, TODAY).trips[0];
  assert.equal(trip.store, '');
  assert.match(m.formatTrip(trip), /Groceries stock-up trip/);
  m.pushTripToGroceries(trip);
  const open = dbm.listFamilyListItems({ list_id: dbm.getFamilyListByName('Groceries')!.id, status: 'open', limit: 500 });
  assert.ok(open.length > 0 && open.every((x) => !/store:/.test(x.notes ?? '')));
});

check('a hand-added line covers a trip line only when it is the same food', () => {
  const hand = (text: string) => [{ text }];
  assert.ok(m.handAddedMatch('yellow onions', hand('Onions')));
  assert.ok(m.handAddedMatch('whole milk', hand('Milk')));
  assert.ok(m.handAddedMatch('boneless chicken thighs', hand('chicken thigh')));
  assert.equal(m.handAddedMatch('coconut milk', hand('Milk')), undefined);
  assert.equal(m.handAddedMatch('peanut butter', hand('butter')), undefined);
  assert.equal(m.handAddedMatch('crushed tomatoes', hand('tomatoes')), undefined);
});

check('a swap after the stock-up trip names what no upcoming trip will buy', () => {
  reset();
  const nights = [
    { date: '2026-12-07', kind: 'cook' as const, recipe_id: 'dal-rice' },
    { date: '2026-12-16', kind: 'cook' as const, recipe_id: 'mac-and-cheese' },
  ];
  const settings = m.getSettings();
  const before = m.priceNights(nights, settings, '2026-12-01');
  const after = m.priceNights([nights[0], { ...nights[1], recipe_id: 'salmon-rice-broccoli' }], settings, '2026-12-01');
  const missed = m.missedOnPastTrips(before, after, '2026-12-15');
  assert.ok(missed.some((x) => x.id === 'salmon'), 'bought on the past stock-up trip, so missed');
  assert.ok(!missed.some((x) => x.id === 'broccoli'), 'fresh goes on the coming trip');
  assert.deepEqual(m.missedOnPastTrips(before, after, '2026-11-01'), []);
});

check('extra lines go on Groceries once', () => {
  reset();
  assert.equal(m.addGroceryLines(['salmon fillets', 'Salmon fillets', ' ']), 1);
  assert.equal(m.addGroceryLines(['salmon fillets']), 0);
});

check('the family morning line names dinner and what to thaw', () => {
  reset();
  db.prepare(`INSERT INTO meal_plans (month) VALUES ('2026-12')`).run();
  const ins = db.prepare(`INSERT INTO meal_plan_nights (month, date, kind, recipe_id) VALUES ('2026-12', ?, ?, ?)`);
  ins.run('2026-12-08', 'cook', 'dal-rice');
  ins.run('2026-12-09', 'cook', 'fish-tacos');
  ins.run('2026-12-10', 'leftovers', null);
  assert.equal(m.tonightLine('2026-12-08'), 'Dinner tonight: Red lentil dal with rice (30 min). Thaw for tomorrow: white fish fillets');
  assert.equal(m.tonightLine('2026-12-10'), 'Dinner tonight: leftovers');
  assert.equal(m.tonightLine('2026-12-20'), null);
  assert.equal(m.tonightLine('2027-03-20'), null);
});

check('the plan text says it is an estimate and shows the trips', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const text = m.formatPlan(MONTH, m.priceMonth(MONTH, TODAY));
  assert.match(text, /estimate, whole packs/);
  assert.match(text, /Example Market stock-up trip/);
  assert.match(text, /fresh trip/);
  assert.match(m.formatTrip(m.priceMonth(MONTH, TODAY).trips[0]), /Meat & seafood/);
});

check('on-hand food comes off the list, but not before it arrives', () => {
  reset();
  const nights = [{ date: '2026-11-10', kind: 'cook' as const, recipe_id: 'beef-tacos' }, { date: '2026-11-20', kind: 'cook' as const, recipe_id: 'beef-bolognese' }];
  const bought = () => m.priceNights(nights, m.getSettings(), TODAY).trips.flatMap((t) => t.items).find((x) => x.id === 'ground-beef')?.packs ?? 0;
  assert.equal(bought(), 2, '1 lb and 1 lb, nothing on hand');
  m.addOnHand('ground-beef', 3, 'freezer', '2026-11-15', TODAY);
  assert.equal(bought(), 1, 'the Nov 10 dinner is before the delivery, so it still buys');
  m.addOnHand('ground-beef', 1, 'freezer', null, TODAY);
  assert.equal(bought(), 0);
  assert.equal(m.priceNights(nights, m.getSettings(), TODAY).unusedOnHand.find((x) => x.id === 'ground-beef')?.amount, 2);
});

check('a count replaces what was in the house, keeps food on its way, and skips dinners before the count', () => {
  reset();
  m.addOnHand('ground-beef', 4, 'freezer', null, TODAY);
  m.addOnHand('ground-beef', 5, 'freezer', '2026-11-15', TODAY);
  m.setOnHand('ground-beef', 1, 'freezer', '2026-11-05');
  assert.deepEqual(m.listOnHand().map((x) => x.amount).sort(), [1, 5]);
  const line = m.priceNights([{ date: '2026-11-04', kind: 'cook' as const, recipe_id: 'beef-tacos' }], m.getSettings(), TODAY).trips[0].items.find((x) => x.id === 'ground-beef');
  assert.equal(line?.packs, 1, 'counted Nov 5, so Nov 4 could not have used it');
  m.setOnHand('ground-beef', 0, 'freezer', '2026-11-05');
  assert.deepEqual(m.listOnHand().map((x) => x.amount), [5]);
});

check('a fridge item that would go off by the dinner does not count', () => {
  reset();
  m.addOnHand('spinach', 10, 'fridge', null, TODAY);
  const spinach = (date: string) => m.priceNights([{ date, kind: 'cook' as const, recipe_id: 'dal-rice' }], m.getSettings(), TODAY).trips.flatMap((t) => t.items).some((x) => x.id === 'spinach');
  assert.equal(spinach('2026-11-08'), false);
  assert.equal(spinach('2026-11-30'), true);
});

check('counting: a known name lands on its ingredient, and food no recipe uses stays listed', () => {
  reset();
  assert.deepEqual(m.countItem('salmon', 2, undefined, TODAY), { known: true, id: 'salmon' });
  assert.deepEqual(m.countItem('Frozen Dumplings', 2, undefined, TODAY), { known: false, id: 'frozen dumplings' });
  const lots = m.listOnHand();
  assert.equal(lots.find((x) => x.ingredient === 'salmon')?.location, 'freezer');
  assert.equal(lots.find((x) => x.ingredient === 'frozen dumplings')?.location, 'pantry');
  const { priced } = m.buildPlan({ month: '2026-11', from: '2026-11-08', today: TODAY });
  assert.ok(priced.unusedOnHand.some((x) => x.id === 'frozen dumplings'));
  assert.ok(m.formatPlan('2026-11', priced).includes('frozen dumplings'));
});

check('a plan starting next Sunday shops the Saturday before, and that holds once the day has passed', () => {
  reset();
  const { priced } = m.buildPlan({ month: '2026-11', from: '2026-11-08', today: TODAY });
  assert.equal(priced.trips[0].date, '2026-11-07');
  assert.equal(m.priceMonth('2026-11', '2026-11-20').trips[0].date, '2026-11-07');
  assert.equal(m.loadNights('2026-11')[0].date, '2026-11-08');
});

check('prep day: thaw for two days, cut for three, set up raw meat at most two days out', () => {
  reset();
  db.prepare(`INSERT INTO meal_plans (month) VALUES ('2026-11')`).run();
  const ins = db.prepare(`INSERT INTO meal_plan_nights (month, date, kind, recipe_id) VALUES ('2026-11', ?, ?, ?)`);
  ins.run('2026-11-08', 'cook', 'beef-tacos');
  ins.run('2026-11-09', 'cook', 'honey-garlic-drumsticks');
  ins.run('2026-11-10', 'cook', 'turkey-meatballs');
  ins.run('2026-11-11', 'cook', 'chana-masala');
  ins.run('2026-11-12', 'cook', 'chicken-shawarma-bowls');
  const prep = m.weekPrep('2026-11-08');
  assert.ok(prep.thaw.some((x) => x.includes('ground beef')));
  assert.ok(prep.thaw.some((x) => x.includes('drumsticks')));
  assert.ok(prep.thaw.some((x) => x.includes('ground turkey')), 'Tuesday meatballs get rolled on prep day, so they thaw the night before');
  assert.equal(prep.cook.length, 1);
  assert.match(prep.cook[0], /Cook 3 cups of dry rice/);
  assert.ok(prep.chop.some((x) => x.startsWith('Dice') && x.includes('onions')));
  assert.ok(prep.ahead.some((x) => x.includes('Turkey meatballs')));
  assert.ok(prep.ahead.some((x) => x.includes('Chickpea curry')));
  assert.deepEqual(prep.onTheDay, ['Thu: Chicken shawarma bowls'], 'Thursday is too far out');
  assert.match(m.formatPrep(prep), /The night before, move to the fridge/);
  assert.match(m.tonightLine('2026-11-08')!, /Prep today: \d+ things, starting with cook 3 cups/);
  assert.doesNotMatch(m.tonightLine('2026-11-09')!, /Prep today/);
  assert.equal(m.nextPrepDay('2026-11-05'), '2026-11-08');
});

check('prep lines check off by their words and stay checked; a rewritten line starts fresh', () => {
  const prep = m.weekPrep('2026-11-08');
  const rice = m.prepLines(prep).find((l) => l.group === 'cook')!;
  prepChecks.setPrepCheck('2026-11-08', prepChecks.prepLineId(rice.group, rice.text), rice.text, true, 'owner');
  assert.match(m.formatPrep(prep), /rice for [^\n]*\(done\)/);
  assert.match(m.tonightLine('2026-11-08')!, /left, starting with/);
  assert.notEqual(prepChecks.prepLineId('chop', 'Dice 3 yellow onions'), prepChecks.prepLineId('chop', 'Dice 4 yellow onions'));
  m.updateSettings({ prep_day: 1 });
  assert.doesNotMatch(m.tonightLine('2026-11-08') ?? '', /Prep today/, 'another prep day: Sunday has no prep line');
});

check('Have it picks pantry or a count: keeps stay on hand, fridge and freezer food is counted', () => {
  const ing = m.allIngredients();
  for (const id of ['flour', 'crushed-tomato', 'rice', 'olive-oil', 'salt']) assert.equal(m.keepsInPantry(ing.get(id)!), true, id);
  for (const id of ['chicken-thigh', 'salmon', 'milk', 'egg', 'spinach', 'bread', 'peas', 'butter']) assert.equal(m.keepsInPantry(ing.get(id)!), false, id);
});

check('pantry state: what the owner said, and back to never said (a staple is a staple again)', () => {
  reset();
  assert.equal(m.pantryState('salt'), null);
  m.setPantry(['salt'], false);
  assert.equal(m.pantryState('salt'), 0);
  m.restorePantry('salt', null);
  assert.equal(m.pantryState('salt'), null);
  m.setPantry(['flour'], true);
  assert.deepEqual(m.pantryRows().map((r) => [r.ingredient, r.have]), [['flour', true]]);
});

check('on-hand lots: ran out takes what is in the house (not food on its way), restore puts back the same rows', () => {
  reset();
  const a = m.addOnHand('ground-beef', 2, 'freezer', null, TODAY);
  const b = m.addOnHand('ground-beef', 1, 'freezer', '2026-11-20', TODAY);
  assert.ok(a > 0 && b > a);
  const taken = m.takeOnHandInHouse('ground-beef', TODAY);
  assert.deepEqual(taken.map((x) => x.id), [a]);
  m.restoreOnHandLots(taken);
  assert.deepEqual(m.listOnHand().map((x) => x.id).sort(), [a, b].sort());
});

check('off this trip: only that trip loses the line and its cost; put back restores it', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const before = m.priceMonth(MONTH, TODAY);
  const twice = before.trips[0].items.find((x) => before.trips.slice(1).some((t) => t.items.some((y) => y.id === x.id)))!;
  assert.ok(twice, 'some fresh line is bought on more than one trip');
  const first = before.trips[0];
  m.removeFromTrip(first, twice.id);
  const after = m.priceMonth(MONTH, TODAY);
  assert.equal(after.trips[0].items.some((x) => x.id === twice.id), false);
  assert.equal(Math.round((first.total - after.trips[0].total) * 100) / 100, twice.cost);
  m.putBackOnTrip(first, twice.id);
  assert.equal(m.priceMonth(MONTH, TODAY).trips[0].total, first.total);
});

check('a re-push from an old trip never puts back a line marked have or taken off the trip', () => {
  reset();
  m.buildPlan({ month: MONTH, today: TODAY });
  const trip = m.priceMonth(MONTH, TODAY).trips[0];
  m.pushTripToGroceries(trip);
  const keep = trip.items.find((x) => m.keepsInPantry(m.allIngredients().get(x.id)!))!;
  const other = trip.items.find((x) => x.id !== keep.id)!;
  m.setPantry([keep.id], true);
  m.removeFromTrip(trip, other.id);
  const r = m.pushTripToGroceries(trip);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 2);
  assert.equal(m.pushTripToGroceries(trip).added, 0, 'and again');
});

console.log(`\n${passed} passed`);
