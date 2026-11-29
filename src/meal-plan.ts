// Monthly dinners and grocery trips. No model calls: the plan, the priced trips and every
// recalculation are deterministic, so a swap always moves the total the same way. Prices are
// estimates; pack counts are whole packs. The starter dinners are in src/meal-catalog.ts; the
// owner's own saved dinners sit next to them and plans lean on those. Nothing here buys
// anything: a trip goes on the Family Groceries list, and instacart_cart only fills carts.

import db, {
  addFamilyListItem,
  archiveFamilyListItem,
  createFamilyList,
  getFamilyListByName,
  listFamilyListItems,
  updateFamilyListItem,
} from './db.js';
import { CATALOG_INGREDIENTS, CATALOG_RECIPES, type MealIngredient, type MealRecipe } from './meal-catalog.js';
import { prepDone, prepLineId, type PrepCheckGroup } from './prep-checks.js';
import { localYmd } from './lib/time.js';

export type NightKind = 'cook' | 'leftovers' | 'out' | 'skip';

export interface MealSettings {
  servings: number;
  /** Dollars for the whole month. null = keep it cheap but no cap. */
  monthly_budget: number | null;
  /** The regular store, for weekly trips. '' = no store named (the trip is just "Groceries"). */
  store: string;
  /** A bulk (warehouse) store: what keeps is bought there, in its sizes, on the first trip. null = none. */
  bulk_store: string | null;
  /** 0 = Sunday. */
  cook_days: number[];
  leftovers_days: number[];
  shop_day: number;
  /** The day the week's prep list is for (cut, cook ahead, thaw the night before). */
  prep_day: number;
  /** Weeknight limit; Saturday and Sunday may run longer. */
  max_weeknight_minutes: number;
  meatless_per_week: number;
  allergies: string[];
  dislikes: string[];
  kid_friendly: boolean;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const dayOf = (raw: string | undefined, fallback: number) => {
  const n = DAY_NAMES.indexOf((raw ?? '').trim().toLowerCase().slice(0, 3));
  return n >= 0 ? n : fallback;
};

/** Generic starting settings; MEAL_PLAN_* env vars set the household's own, and meal_plan_settings changes them later. */
export function defaultSettings(env: NodeJS.ProcessEnv = process.env): MealSettings {
  const servings = Number(env.MEAL_PLAN_SERVINGS);
  const firstStore = (env.INSTACART_STORES ?? '').split(',').map((x) => x.trim()).find(Boolean) ?? '';
  return {
    servings: Number.isFinite(servings) && servings > 0 ? Math.round(servings) : 4,
    monthly_budget: null,
    store: env.MEAL_PLAN_STORE?.trim() || firstStore,
    bulk_store: null,
    cook_days: [0, 1, 2, 3, 4],
    leftovers_days: [5],
    shop_day: dayOf(env.MEAL_PLAN_SHOP_DAY, 6),
    prep_day: 0,
    max_weeknight_minutes: 40,
    meatless_per_week: 1,
    allergies: [],
    dislikes: [],
    kid_friendly: false,
  };
}

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS meal_settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meal_pantry (ingredient TEXT PRIMARY KEY, have INTEGER NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS meal_prices (ingredient TEXT PRIMARY KEY, price REAL NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS meal_custom_ingredients (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meal_custom_recipes (id TEXT PRIMARY KEY, value TEXT NOT NULL, source_url TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS meal_ratings (recipe_id TEXT PRIMARY KEY, rating INTEGER, hidden INTEGER NOT NULL DEFAULT 0, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS meal_on_hand (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient TEXT NOT NULL,
      amount REAL NOT NULL,
      location TEXT NOT NULL CHECK (location IN ('freezer','fridge','pantry')),
      counted TEXT NOT NULL,
      available_from TEXT
    );
    CREATE TABLE IF NOT EXISTS meal_trip_removed (date TEXT NOT NULL, store TEXT NOT NULL, ingredient TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (date, store, ingredient));
    CREATE TABLE IF NOT EXISTS meal_plans (month TEXT PRIMARY KEY, first_trip_floor TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS meal_plan_nights (
      month TEXT NOT NULL,
      date TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('cook','leftovers','out','skip')),
      recipe_id TEXT,
      PRIMARY KEY (month, date)
    );
  `);
  ready = true;
}

// --- dates (plain YYYY-MM-DD strings, read at noon UTC so no clock shift moves a day) ---

function toDate(date: string): Date { return new Date(`${date}T12:00:00Z`); }
export function addDays(date: string, days: number): string {
  const d = toDate(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function weekday(date: string): number { return toDate(date).getUTCDay(); }
function dayGap(a: string, b: string): number { return Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86400000); }
export function monthDates(month: string): string[] {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`Month must look like 2026-12, got "${month}".`);
  const out: string[] = [];
  for (let d = `${month}-01`; d.startsWith(month); d = addDays(d, 1)) out.push(d);
  return out;
}
function todayET(): string { return localYmd(); }
export function shortDate(date: string): string {
  return toDate(date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// --- settings, library ---

export function getSettings(): MealSettings {
  ensure();
  const row = db.prepare('SELECT value FROM meal_settings WHERE id = 1').get() as { value: string } | undefined;
  return { ...defaultSettings(), ...(row ? JSON.parse(row.value) : {}) };
}

export function updateSettings(patch: Partial<MealSettings>): MealSettings {
  const next = { ...getSettings(), ...patch };
  db.prepare('INSERT INTO meal_settings (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify(next));
  return next;
}

export function allIngredients(): Map<string, MealIngredient> {
  ensure();
  const map = new Map(CATALOG_INGREDIENTS.map((x) => [x.id, { ...x }]));
  if (getSettings().bulk_store) {
    for (const x of map.values()) if (x.bulk) Object.assign(x, x.bulk);
  }
  for (const row of db.prepare('SELECT value FROM meal_custom_ingredients').all() as Array<{ value: string }>) {
    const parsed = JSON.parse(row.value) as MealIngredient;
    map.set(parsed.id, parsed);
  }
  for (const row of db.prepare('SELECT ingredient, price FROM meal_prices').all() as Array<{ ingredient: string; price: number }>) {
    const hit = map.get(row.ingredient);
    if (hit) hit.price = row.price;
  }
  return map;
}

export function allRecipes(): MealRecipe[] {
  ensure();
  const custom = (db.prepare('SELECT value FROM meal_custom_recipes').all() as Array<{ value: string }>)
    .map((row) => JSON.parse(row.value) as MealRecipe);
  // The owner's own saved dinners are theirs: plans lean on them.
  return [...CATALOG_RECIPES, ...custom.map((x) => ({ ...x, home: true }))];
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Find an ingredient by id or name, for loose wording ("olive oil", "salmon"). */
export function findIngredient(query: string): MealIngredient | undefined {
  const q = query.trim().toLowerCase();
  const list = [...allIngredients().values()];
  return list.find((x) => x.id === q || x.id === slug(q) || x.name.toLowerCase() === q)
    ?? list.find((x) => x.name.toLowerCase().includes(q) || x.id.includes(slug(q)));
}

export function findRecipe(query: string): MealRecipe | undefined {
  const q = query.trim().toLowerCase();
  const list = allRecipes();
  return list.find((x) => x.id === q || x.id === slug(q) || x.name.toLowerCase() === q)
    ?? list.find((x) => x.name.toLowerCase().includes(q) || x.id.includes(slug(q)));
}

export function setPantry(ingredientIds: string[], have: boolean): void {
  ensure();
  const stmt = db.prepare(`INSERT INTO meal_pantry (ingredient, have) VALUES (?, ?)
    ON CONFLICT(ingredient) DO UPDATE SET have = excluded.have, updated_at = datetime('now')`);
  for (const id of ingredientIds) stmt.run(id, have ? 1 : 0);
}

/** What the owner said about one ingredient: 1 have it, 0 ran out, null never said (a staple counts as had). */
export function pantryState(ingredientId: string): 0 | 1 | null {
  ensure();
  const row = db.prepare('SELECT have FROM meal_pantry WHERE ingredient = ?').get(ingredientId) as { have: number } | undefined;
  return row ? (row.have === 1 ? 1 : 0) : null;
}

/** Puts back what pantryState read (Undo): null removes what they said, so a staple is a staple again. */
export function restorePantry(ingredientId: string, was: 0 | 1 | null): void {
  ensure();
  if (was === null) db.prepare('DELETE FROM meal_pantry WHERE ingredient = ?').run(ingredientId);
  else setPantry([ingredientId], was === 1);
}

/** Every pantry row the owner set, newest first. */
export function pantryRows(): Array<{ ingredient: string; have: boolean; updated_at: string }> {
  ensure();
  return (db.prepare('SELECT ingredient, have, updated_at FROM meal_pantry ORDER BY updated_at DESC, ingredient').all() as Array<{ ingredient: string; have: number; updated_at: string }>)
    .map((r) => ({ ...r, have: r.have === 1 }));
}

/**
 * Something that keeps (flour, cans, rice, spices): "Have it" means on hand until the owner says it ran out.
 * Fridge and freezer things (meat, dairy, produce, bread, frozen) are counted instead, so a later trip buys them again.
 */
export function keepsInPantry(item: Pick<MealIngredient, 'freeze' | 'shelfDays' | 'aisle'>): boolean {
  return !item.freeze && item.aisle !== 'Frozen' && item.shelfDays >= 90;
}

function pantryIds(ingredients: Map<string, MealIngredient>): Set<string> {
  ensure();
  const rows = db.prepare('SELECT ingredient, have FROM meal_pantry').all() as Array<{ ingredient: string; have: number }>;
  const said = new Map(rows.map((row) => [row.ingredient, row.have === 1]));
  const out = new Set<string>();
  for (const x of ingredients.values()) {
    if (said.get(x.id) ?? x.staple) out.add(x.id);
  }
  return out;
}

export function setPrice(ingredientId: string, price: number): void {
  ensure();
  db.prepare(`INSERT INTO meal_prices (ingredient, price) VALUES (?, ?)
    ON CONFLICT(ingredient) DO UPDATE SET price = excluded.price, updated_at = datetime('now')`).run(ingredientId, price);
}

export function rateRecipe(recipeId: string, rating: number | null, hidden?: boolean): void {
  ensure();
  db.prepare(`INSERT INTO meal_ratings (recipe_id, rating, hidden) VALUES (?, ?, ?)
    ON CONFLICT(recipe_id) DO UPDATE SET rating = COALESCE(excluded.rating, rating),
      hidden = ?, updated_at = datetime('now')`)
    .run(recipeId, rating, hidden ? 1 : 0, hidden === undefined
      ? (db.prepare('SELECT hidden FROM meal_ratings WHERE recipe_id = ?').get(recipeId) as { hidden: number } | undefined)?.hidden ?? 0
      : hidden ? 1 : 0);
}

function ratings(): Map<string, { rating: number | null; hidden: boolean }> {
  ensure();
  const rows = db.prepare('SELECT recipe_id, rating, hidden FROM meal_ratings').all() as Array<{ recipe_id: string; rating: number | null; hidden: number }>;
  return new Map(rows.map((row) => [row.recipe_id, { rating: row.rating, hidden: row.hidden === 1 }]));
}

// --- what's already in the house, with amounts ---

export type OnHandPlace = 'freezer' | 'fridge' | 'pantry';
export interface OnHandLot { id: number; ingredient: string; amount: number; location: OnHandPlace; counted: string; available_from: string | null }

export function listOnHand(): OnHandLot[] {
  ensure();
  return db.prepare('SELECT * FROM meal_on_hand ORDER BY ingredient, id').all() as OnHandLot[];
}

/** What the owner just counted: replaces what's in the house for this item. A delivery still on its way stays. */
export function setOnHand(ingredient: string, amount: number, location: OnHandPlace, today = todayET()): void {
  ensure();
  db.prepare('DELETE FROM meal_on_hand WHERE ingredient = ? AND (available_from IS NULL OR available_from <= ?)').run(ingredient, today);
  if (amount > 0) {
    db.prepare('INSERT INTO meal_on_hand (ingredient, amount, location, counted, available_from) VALUES (?, ?, ?, ?, NULL)')
      .run(ingredient, amount, location, today);
  }
}

/** Something arriving, on top of what's there. Returns the lot's id. */
export function addOnHand(ingredient: string, amount: number, location: OnHandPlace, availableFrom: string | null = null, today = todayET()): number {
  ensure();
  return Number(db.prepare('INSERT INTO meal_on_hand (ingredient, amount, location, counted, available_from) VALUES (?, ?, ?, ?, ?)')
    .run(ingredient, amount, location, today, availableFrom).lastInsertRowid);
}

export function deleteOnHandLots(ids: number[]): void {
  ensure();
  const stmt = db.prepare('DELETE FROM meal_on_hand WHERE id = ?');
  for (const id of ids) stmt.run(id);
}

/** Ran out: what's in the house for this item goes to none, and comes back as it was. A delivery on its way stays. */
export function takeOnHandInHouse(ingredient: string, today = todayET()): OnHandLot[] {
  ensure();
  const lots = db.prepare('SELECT * FROM meal_on_hand WHERE ingredient = ? AND (available_from IS NULL OR available_from <= ?)').all(ingredient, today) as OnHandLot[];
  deleteOnHandLots(lots.map((x) => x.id));
  return lots;
}

/** Undo of takeOnHandInHouse: the same lots, same ids. */
export function restoreOnHandLots(lots: OnHandLot[]): void {
  ensure();
  const stmt = db.prepare('INSERT OR REPLACE INTO meal_on_hand (id, ingredient, amount, location, counted, available_from) VALUES (?, ?, ?, ?, ?, ?)');
  for (const x of lots) stmt.run(x.id, x.ingredient, x.amount, x.location, x.counted, x.available_from);
}

// --- lines the owner took off one trip ("Remove from this trip") ---

export function removeFromTrip(trip: Pick<Trip, 'date' | 'store'>, ingredient: string): void {
  ensure();
  db.prepare('INSERT OR IGNORE INTO meal_trip_removed (date, store, ingredient) VALUES (?, ?, ?)').run(trip.date, trip.store, ingredient);
}

export function putBackOnTrip(trip: Pick<Trip, 'date' | 'store'>, ingredient: string): void {
  ensure();
  db.prepare('DELETE FROM meal_trip_removed WHERE date = ? AND store = ? AND ingredient = ?').run(trip.date, trip.store, ingredient);
}

function removedFromTrips(): Set<string> {
  ensure();
  const rows = db.prepare('SELECT date, store, ingredient FROM meal_trip_removed').all() as Array<{ date: string; store: string; ingredient: string }>;
  return new Set(rows.map((r) => `${r.date}|${r.store}|${r.ingredient}`));
}

/** Record one counted item. Food no recipe uses stays on the list, it just can't change the plan. */
export function countItem(name: string, amount: number, location?: OnHandPlace, today = todayET()): { known: boolean; id: string } {
  const ingredients = allIngredients();
  const hit = findIngredient(name);
  const id = hit?.id ?? name.trim().toLowerCase();
  setOnHand(id, amount, location ?? (hit ? (hit.freeze ? 'freezer' : 'fridge') : 'pantry'), today);
  return { known: Boolean(hit), id };
}

/** The lots as a working copy, drawn down as dinners use them. */
class Stock {
  private lots: OnHandLot[];
  constructor(private ingredients: Map<string, MealIngredient>) {
    this.lots = listOnHand().map((x) => ({ ...x }));
  }
  private usable(lot: OnHandLot, date: string): boolean {
    // A delivery can't feed the dinner on the day it arrives: it may come late, and it's frozen.
    const start = lot.available_from && lot.available_from > lot.counted ? addDays(lot.available_from, 1) : lot.counted;
    if (date < start) return false;
    if (lot.location === 'freezer') return true;
    return date <= addDays(start, this.ingredients.get(lot.ingredient)?.shelfDays ?? 7);
  }
  covers(id: string, date: string, amount: number): boolean {
    const have = this.lots.filter((x) => x.ingredient === id && this.usable(x, date)).reduce((sum, x) => sum + x.amount, 0);
    return have + 1e-6 >= amount;
  }
  /** Use what's there first; returns how much of the amount it covered. */
  take(id: string, date: string, amount: number): number {
    let left = amount;
    for (const lot of this.lots) {
      if (left <= 1e-6) break;
      if (lot.ingredient !== id || lot.amount <= 0 || !this.usable(lot, date)) continue;
      const used = Math.min(lot.amount, left);
      lot.amount -= used;
      left -= used;
    }
    return amount - left;
  }
  remaining(): Array<{ id: string; amount: number }> {
    const totals = new Map<string, number>();
    for (const lot of this.lots) if (lot.amount > 1e-6) totals.set(lot.ingredient, (totals.get(lot.ingredient) ?? 0) + lot.amount);
    return [...totals].map(([id, amount]) => ({ id, amount: Math.round(amount * 100) / 100 }));
  }
}

export interface NewRecipe {
  name: string;
  minutes: number;
  protein: string;
  cuisine?: string;
  kid?: boolean;
  steps: string[];
  ingredients: Array<{
    name: string;
    amount: number;
    /** Needed only for an ingredient the planner doesn't know yet. */
    unit?: string;
    aisle?: string;
    pack?: number;
    pack_label?: string;
    price?: number;
    shelf_days?: number;
    freeze?: boolean;
  }>;
  /** Servings the amounts make; scaled to the planner's 4. */
  servings?: number;
  source_url?: string;
}

/** Save a dinner the owner likes (their own recipe, or one from a link they shared). Refuses to guess a price silently: an unknown ingredient must come with its pack and price. */
export function addRecipe(input: NewRecipe): MealRecipe {
  ensure();
  const scale = 4 / (input.servings && input.servings > 0 ? input.servings : 4);
  const known = allIngredients();
  const pairs: Array<[string, number]> = [];
  const fresh: MealIngredient[] = [];
  for (const item of input.ingredients) {
    let hit = findIngredient(item.name);
    if (!hit) {
      if (!item.unit || !item.pack || item.price === undefined) {
        throw new Error(`"${item.name}" is new, so it needs unit, pack and price (an estimate is fine).`);
      }
      hit = {
        id: slug(item.name),
        name: item.name,
        aisle: item.aisle ?? 'Other',
        unit: item.unit,
        pack: item.pack,
        packLabel: item.pack_label ?? `${item.pack} ${item.unit}`,
        price: item.price,
        shelfDays: item.shelf_days ?? 7,
        ...(item.freeze ? { freeze: true } : {}),
      };
      if (!known.has(hit.id)) fresh.push(hit);
    }
    pairs.push([hit.id, Math.round(item.amount * scale * 100) / 100]);
  }
  const recipe: MealRecipe = {
    id: slug(input.name),
    name: input.name.trim(),
    minutes: input.minutes,
    protein: input.protein.toLowerCase(),
    cuisine: input.cuisine ?? 'Other',
    kid: input.kid ?? true,
    ingredients: pairs,
    steps: input.steps,
  };
  if (CATALOG_RECIPES.some((x) => x.id === recipe.id)) throw new Error(`A built-in recipe is already called "${recipe.name}". Rename this one.`);
  const save = db.transaction(() => {
    for (const x of fresh) {
      db.prepare('INSERT OR REPLACE INTO meal_custom_ingredients (id, value) VALUES (?, ?)').run(x.id, JSON.stringify(x));
    }
    db.prepare('INSERT OR REPLACE INTO meal_custom_recipes (id, value, source_url) VALUES (?, ?, ?)')
      .run(recipe.id, JSON.stringify(recipe), input.source_url ?? null);
  });
  save();
  return recipe;
}

// --- pricing: what the nights actually cost, in whole packs, by trip ---

export interface PlanNight { date: string; kind: NightKind; recipe_id: string | null }

export interface TripItem {
  id: string;
  name: string;
  aisle: string;
  packs: number;
  packLabel: string;
  cost: number;
  forDinners: string[];
}

export interface Trip { date: string; store: string; kind: 'stock-up' | 'fresh'; items: TripItem[]; total: number }

export interface Priced {
  trips: Trip[];
  total: number;
  /** Value of what the dinners actually use; total minus this is food left over. */
  usedValue: number;
  pantrySavings: number;
  costPerServing: Map<string, number>;
  /** On-hand food the plan never gets to, so it can be used or carried over. */
  unusedOnHand: Array<{ id: string; amount: number }>;
}

function amountsFor(recipe: MealRecipe, servings: number): Array<[string, number]> {
  return recipe.ingredients.map(([id, amount]) => [id, amount * servings / 4]);
}

/** Every shopping day from the first dinner on. The first trip can be before the month, never before `earliest`. */
function shoppingDays(firstDinner: string, lastDinner: string, shopDay: number, earliest: string): string[] {
  let first = firstDinner;
  while (weekday(first) !== shopDay) first = addDays(first, -1);
  const days: string[] = [first < earliest ? earliest : first];
  for (let d = addDays(first, 7); d <= lastDinner; d = addDays(d, 7)) {
    if (d > days[0]) days.push(d);
  }
  return days;
}

export function priceNights(nights: PlanNight[], settings: MealSettings, earliest = todayET()): Priced {
  const ingredients = allIngredients();
  const recipes = new Map(allRecipes().map((x) => [x.id, x]));
  const pantry = pantryIds(ingredients);
  const cooked = nights
    .filter((n) => n.kind === 'cook' && n.recipe_id && recipes.has(n.recipe_id))
    .sort((a, b) => a.date.localeCompare(b.date));
  const costPerServing = new Map<string, number>();
  const stock = new Stock(ingredients);
  if (!cooked.length) return { trips: [], total: 0, usedValue: 0, pantrySavings: 0, costPerServing, unusedOnHand: stock.remaining() };

  const days = shoppingDays(cooked[0].date, cooked[cooked.length - 1].date, settings.shop_day, earliest);
  const tripFor = (date: string): string => {
    let hit = days[0];
    for (const d of days) if (d <= date) hit = d;
    return hit;
  };

  const needs = new Map<string, Array<{ date: string; amount: number; recipe: string }>>();
  let usedValue = 0;
  let pantrySavings = 0;
  for (const night of cooked) {
    const recipe = recipes.get(night.recipe_id!)!;
    let dinnerCost = 0;
    for (const [id, amount] of amountsFor(recipe, settings.servings)) {
      const item = ingredients.get(id);
      if (!item) continue;
      const value = (amount / item.pack) * item.price;
      if (pantry.has(id)) { pantrySavings += value; continue; }
      const covered = stock.take(id, night.date, amount);
      pantrySavings += (covered / item.pack) * item.price;
      const short = amount - covered;
      if (short <= 1e-6) continue;
      dinnerCost += (short / item.pack) * item.price;
      if (!needs.has(id)) needs.set(id, []);
      needs.get(id)!.push({ date: night.date, amount: short, recipe: recipe.name });
    }
    usedValue += dinnerCost;
    costPerServing.set(night.date, Math.round((dinnerCost / settings.servings) * 100) / 100);
  }

  const storeOf = (item: MealIngredient): string => (settings.bulk_store && item.bulk ? settings.bulk_store : settings.store);
  const lines = new Map<string, Map<string, TripItem>>();
  const addLine = (tripDate: string, item: MealIngredient, packs: number, dinners: string[]) => {
    const key = `${tripDate}|${storeOf(item)}`;
    if (!lines.has(key)) lines.set(key, new Map());
    const trip = lines.get(key)!;
    const line = trip.get(item.id);
    if (line) {
      line.packs += packs;
      line.cost = Math.round(line.packs * item.price * 100) / 100;
      line.forDinners = [...new Set([...line.forDinners, ...dinners])];
    } else {
      trip.set(item.id, {
        id: item.id,
        name: item.name,
        aisle: item.aisle,
        packs,
        packLabel: item.packLabel,
        cost: Math.round(packs * item.price * 100) / 100,
        forDinners: [...new Set(dinners)],
      });
    }
  };

  for (const [id, list] of needs) {
    const item = ingredients.get(id)!;
    if (item.freeze || dayGap(days[0], list[list.length - 1].date) <= item.shelfDays) {
      // Lasts to its last dinner: one buy on the first trip.
      const total = list.reduce((sum, need) => sum + need.amount, 0);
      addLine(days[0], item, packsFor(total, item.pack), list.map((need) => need.recipe));
      continue;
    }
    // Fresh: use what's left of the last pack while it's still good, buy again otherwise.
    let left = 0;
    let goodUntil = '';
    for (const need of list) {
      if (left > 0 && goodUntil >= need.date) {
        const used = Math.min(left, need.amount);
        left -= used;
        const rest = need.amount - used;
        if (rest <= 1e-6) {
          addDinnerToLatest(lines, id, need.recipe);
          continue;
        }
        const trip = tripFor(need.date);
        const packs = packsFor(rest, item.pack);
        addLine(trip, item, packs, [need.recipe]);
        left = packs * item.pack - rest;
        goodUntil = addDays(trip, item.shelfDays);
        continue;
      }
      const trip = tripFor(need.date);
      const packs = packsFor(need.amount, item.pack);
      addLine(trip, item, packs, [need.recipe]);
      left = packs * item.pack - need.amount;
      goodUntil = addDays(trip, item.shelfDays);
    }
  }

  const removed = removedFromTrips();
  const trips: Trip[] = [...lines.keys()]
    .sort()
    .map((key) => {
      const [date, store] = key.split('|');
      const items = [...lines.get(key)!.values()]
        .filter((line) => !removed.has(`${key}|${line.id}`))
        .sort((a, b) => a.aisle.localeCompare(b.aisle) || a.name.localeCompare(b.name));
      return {
        date,
        store,
        kind: date === days[0] ? 'stock-up' as const : 'fresh' as const,
        items,
        total: Math.round(items.reduce((sum, line) => sum + line.cost, 0) * 100) / 100,
      };
    })
    .filter((t) => t.items.length > 0);

  return {
    trips,
    total: Math.round(trips.reduce((sum, t) => sum + t.total, 0) * 100) / 100,
    usedValue: Math.round(usedValue * 100) / 100,
    pantrySavings: Math.round(pantrySavings * 100) / 100,
    costPerServing,
    unusedOnHand: stock.remaining(),
  };
}

function packsFor(amount: number, pack: number): number {
  return Math.max(1, Math.ceil(amount / pack - 1e-6));
}

function addDinnerToLatest(lines: Map<string, Map<string, TripItem>>, id: string, dinner: string): void {
  const dates = [...lines.keys()].sort().reverse();
  for (const date of dates) {
    const line = lines.get(date)!.get(id);
    if (line) {
      if (!line.forDinners.includes(dinner)) line.forDinners.push(dinner);
      return;
    }
  }
}

// --- picking the month ---

function allowed(recipe: MealRecipe, settings: MealSettings, ingredients: Map<string, MealIngredient>, rated: ReturnType<typeof ratings>): boolean {
  if (rated.get(recipe.id)?.hidden) return false;
  if (settings.kid_friendly && !recipe.kid) return false;
  const blocked = [...settings.allergies, ...settings.dislikes].map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!blocked.length) return true;
  const haystack = [recipe.name, recipe.protein, recipe.cuisine, ...recipe.ingredients.flatMap(([id]) => {
    const item = ingredients.get(id);
    return item ? [item.name, ...(item.allergens ?? [])] : [id];
  })].join(' | ').toLowerCase();
  return !blocked.some((word) => haystack.includes(word));
}

function maxMinutes(date: string, settings: MealSettings): number {
  const day = weekday(date);
  return day === 0 || day === 6 ? 75 : settings.max_weeknight_minutes;
}

function jitter(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 1000) / 1000;
}

/** One-pack cost of a dinner for the pick, not counting what's on hand. */
function roughCost(recipe: MealRecipe, servings: number, ingredients: Map<string, MealIngredient>, pantry: Set<string>): number {
  let cost = 0;
  for (const [id, amount] of amountsFor(recipe, servings)) {
    const item = ingredients.get(id);
    if (item && !pantry.has(id)) cost += (amount / item.pack) * item.price;
  }
  return cost;
}

function pickNights(dates: string[], settings: MealSettings, seed: string, avoid: Set<string>, keep: PlanNight[] = []): PlanNight[] {
  const ingredients = allIngredients();
  const rated = ratings();
  const pantry = pantryIds(ingredients);
  const stock = new Stock(ingredients);
  for (const night of keep) {
    const recipe = allRecipes().find((x) => x.id === night.recipe_id);
    for (const [id, amount] of recipe ? amountsFor(recipe, settings.servings) : []) stock.take(id, night.date, amount);
  }
  const pool = allRecipes().filter((x) => allowed(x, settings, ingredients, rated));
  if (!pool.length) throw new Error('No dinners fit those allergies, dislikes and limits. Loosen them or add a recipe.');

  const cost = new Map(pool.map((x) => [x.id, roughCost(x, settings.servings, ingredients, pantry)]));
  const averageCost = [...cost.values()].reduce((a, b) => a + b, 0) / pool.length;
  const nights: PlanNight[] = [...keep];
  const used = new Map<string, string>();
  for (const night of keep) if (night.recipe_id) used.set(night.recipe_id, night.date);
  const recent: Array<{ date: string; recipe: MealRecipe }> = keep
    .filter((n) => n.recipe_id)
    .map((n) => ({ date: n.date, recipe: pool.find((x) => x.id === n.recipe_id) }))
    .filter((x): x is { date: string; recipe: MealRecipe } => Boolean(x.recipe));

  for (const date of dates) {
    const day = weekday(date);
    if (settings.leftovers_days.includes(day)) { nights.push({ date, kind: 'leftovers', recipe_id: null }); continue; }
    if (!settings.cook_days.includes(day)) { nights.push({ date, kind: 'out', recipe_id: null }); continue; }

    const week = recent.filter((x) => dayGap(x.date, date) < 7);
    const last = recent[recent.length - 1]?.recipe;
    const lastDate = recent[recent.length - 1]?.date;
    const meatlessThisWeek = week.filter((x) => x.recipe.protein === 'veg').length;
    const freshThisWeek = new Set(week.flatMap((x) => x.recipe.ingredients.map(([id]) => id))
      .filter((id) => (ingredients.get(id)?.shelfDays ?? 99) < 28 && !ingredients.get(id)?.freeze));
    let best: MealRecipe | null = null;
    let bestScore = -Infinity;
    for (const recipe of pool) {
      if (recipe.minutes > maxMinutes(date, settings)) continue;
      const usedOn = used.get(recipe.id);
      let score = jitter(`${seed}:${date}:${recipe.id}`) * 3;
      if (usedOn) {
        const gap = dayGap(usedOn, date);
        if (gap < 14) continue;
        score -= 60 - Math.min(gap, 30); // only when the pool runs out
      }
      if (avoid.has(recipe.id)) score -= 2;
      if (last && lastDate && dayGap(lastDate, date) <= 1 && recipe.protein === last.protein) score -= 12;
      if (last && lastDate && dayGap(lastDate, date) <= 1 && recipe.cuisine === last.cuisine) score -= 5;
      score -= week.filter((x) => x.recipe.protein === recipe.protein).length * 3;
      score -= week.filter((x) => x.recipe.cuisine === recipe.cuisine).length * 1.5;
      if (recipe.protein === 'veg' && meatlessThisWeek < settings.meatless_per_week) score += 5;
      if (recipe.protein === 'veg' && meatlessThisWeek >= settings.meatless_per_week) score -= 3;
      // Reuse what a fresh pack already bought this week.
      score += recipe.ingredients.filter(([id]) => freshThisWeek.has(id)).length * 1;
      score += ((rated.get(recipe.id)?.rating ?? 3) - 3) * 2;
      if (recipe.home) score += 6;
      // Eat down the freezer before buying more meat.
      for (const [id, amount] of amountsFor(recipe, settings.servings)) {
        const item = ingredients.get(id);
        if (!item?.freeze || pantry.has(id)) continue;
        score += stock.covers(id, date, amount) ? 8 : -4;
      }
      score -= ((cost.get(recipe.id) ?? averageCost) / averageCost - 1) * 4;
      if (score > bestScore) { bestScore = score; best = recipe; }
    }
    // Everything within 14 days already: take the least recent that fits the night.
    if (!best) {
      best = pool
        .filter((x) => x.minutes <= maxMinutes(date, settings))
        .sort((a, b) => (used.get(a.id) ?? '').localeCompare(used.get(b.id) ?? ''))[0] ?? pool[0];
    }
    nights.push({ date, kind: 'cook', recipe_id: best.id });
    for (const [id, amount] of amountsFor(best, settings.servings)) stock.take(id, date, amount);
    used.set(best.id, date);
    recent.push({ date, recipe: best });
  }
  return nights;
}

/** Trade dinners for cheaper ones, worst first, until the month fits or nothing helps. */
function fitBudget(nights: PlanNight[], settings: MealSettings, earliest: string, frozen: Set<string>): void {
  if (settings.monthly_budget === null) return;
  const ingredients = allIngredients();
  const rated = ratings();
  const pantry = pantryIds(ingredients);
  const pool = allRecipes().filter((x) => allowed(x, settings, ingredients, rated));
  const rough = (x: MealRecipe) => roughCost(x, settings.servings, ingredients, pantry);
  const byId = new Map(pool.map((x) => [x.id, x]));
  let total = priceNights(nights, settings, earliest).total;
  for (let round = 0; round < 60 && total > settings.monthly_budget; round++) {
    const movable = nights
      .filter((n) => n.kind === 'cook' && n.recipe_id && !frozen.has(n.date))
      .sort((a, b) => rough(byId.get(b.recipe_id!) ?? pool[0]) - rough(byId.get(a.recipe_id!) ?? pool[0]));
    let bestSaving = 0;
    let bestNight: PlanNight | null = null;
    let bestRecipe: string | null = null;
    for (const night of movable) {
      const original = night.recipe_id;
      const neighbors = nights.filter((n) => n.recipe_id && Math.abs(dayGap(n.date, night.date)) === 1)
        .map((n) => byId.get(n.recipe_id!)?.protein);
      const lastUsed = new Map<string, string[]>();
      for (const n of nights) {
        if (n.recipe_id && n !== night) lastUsed.set(n.recipe_id, [...(lastUsed.get(n.recipe_id) ?? []), n.date]);
      }
      const fits = pool
        .filter((x) => x.id !== original && x.minutes <= maxMinutes(night.date, settings) && !neighbors.includes(x.protein))
        .filter((x) => (lastUsed.get(x.id) ?? []).every((d) => Math.abs(dayGap(d, night.date)) >= 14))
        .sort((a, b) => rough(a) - rough(b));
      // The cheapest new dinners first, then the cheapest repeats two weeks apart.
      const options = [...fits.filter((x) => !lastUsed.has(x.id)).slice(0, 6), ...fits.filter((x) => lastUsed.has(x.id)).slice(0, 6)];
      for (const option of options) {
        night.recipe_id = option.id;
        const saving = total - priceNights(nights, settings, earliest).total;
        if (saving > bestSaving) { bestSaving = saving; bestNight = night; bestRecipe = option.id; }
      }
      night.recipe_id = original;
    }
    if (!bestNight || !bestRecipe) return;
    bestNight.recipe_id = bestRecipe;
    total -= bestSaving;
  }
}

// --- stored plans ---

export function planExists(month: string): boolean {
  ensure();
  return Boolean(db.prepare('SELECT 1 FROM meal_plans WHERE month = ?').get(month));
}

export function loadNights(month: string): PlanNight[] {
  ensure();
  return db.prepare('SELECT date, kind, recipe_id FROM meal_plan_nights WHERE month = ? ORDER BY date').all(month) as PlanNight[];
}

/** The first trip's earliest date, set when the plan is built, so later views keep the same trips. */
function tripFloor(month: string, nights: PlanNight[], today: string): string {
  const row = db.prepare('SELECT first_trip_floor FROM meal_plans WHERE month = ?').get(month) as { first_trip_floor: string | null } | undefined;
  if (row?.first_trip_floor) return row.first_trip_floor;
  const first = nights[0]?.date ?? today;
  return first < today ? first : today;
}

function saveNights(month: string, nights: PlanNight[]): void {
  const write = db.transaction(() => {
    db.prepare(`INSERT INTO meal_plans (month) VALUES (?)
      ON CONFLICT(month) DO UPDATE SET updated_at = datetime('now')`).run(month);
    db.prepare('DELETE FROM meal_plan_nights WHERE month = ?').run(month);
    const stmt = db.prepare('INSERT INTO meal_plan_nights (month, date, kind, recipe_id) VALUES (?, ?, ?, ?)');
    for (const night of nights) stmt.run(month, night.date, night.kind, night.recipe_id);
  });
  write();
}

function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export interface BuildOptions {
  month: string;
  /** Nights with no dinner at home (trips, games, dinners out). */
  skip_dates?: string[];
  /** Replaces only from this date on; earlier nights stay. Defaults to today. */
  from?: string;
  today?: string;
  seed?: string;
}

export function buildPlan(options: BuildOptions): { nights: PlanNight[]; priced: Priced; settings: MealSettings } {
  ensure();
  const settings = getSettings();
  const today = options.today ?? todayET();
  const dates = monthDates(options.month);
  const from = options.from && options.from > today ? options.from : today;
  const skip = new Set(options.skip_dates ?? []);
  const existing = loadNights(options.month);
  const kept = existing.filter((n) => n.date < from);
  const open = dates.filter((d) => d >= from && !skip.has(d));
  const skipped = dates.filter((d) => d >= from && skip.has(d)).map((date) => ({ date, kind: 'skip' as const, recipe_id: null }));
  const avoid = new Set(loadNights(previousMonth(options.month)).map((n) => n.recipe_id).filter((x): x is string => Boolean(x)));
  const seed = options.seed ?? options.month;
  const nights = [...pickNights(open, settings, seed, avoid, kept), ...skipped].sort((a, b) => a.date.localeCompare(b.date));
  // A rebuild keeps the floor of the plan it extends; a fresh plan can't shop before today.
  const earliest = kept.length ? tripFloor(options.month, kept, today) : today;
  fitBudget(nights, settings, earliest, new Set(kept.map((n) => n.date)));
  saveNights(options.month, nights);
  db.prepare('UPDATE meal_plans SET first_trip_floor = ? WHERE month = ?').run(earliest, options.month);
  return { nights, priced: priceNights(nights, settings, earliest), settings };
}

export function priceMonth(month: string, today = todayET()): Priced {
  const nights = loadNights(month);
  // Trips already past still count; only a plan made mid-month starts late.
  return priceNights(nights, getSettings(), tripFloor(month, nights, today));
}

export function monthOf(date: string): string { return date.slice(0, 7); }

/** Dinners that could replace this night, each with what the month total does. Nothing is saved. */
export function swapOptions(date: string, limit = 6, today = todayET()): Array<{ recipe: MealRecipe; delta: number }> {
  const month = monthOf(date);
  const nights = loadNights(month);
  const night = nights.find((n) => n.date === date);
  if (!night) throw new Error(`No plan for ${date}. Build ${month} first.`);
  const settings = getSettings();
  const ingredients = allIngredients();
  const rated = ratings();
  const inUse = new Set(nights.filter((n) => n.recipe_id).map((n) => n.recipe_id));
  const earliest = tripFloor(month, nights, today);
  const base = priceNights(nights, settings, earliest).total;
  const original = { kind: night.kind, recipe_id: night.recipe_id };
  const out: Array<{ recipe: MealRecipe; delta: number }> = [];
  for (const recipe of allRecipes()) {
    if (recipe.id === original.recipe_id || inUse.has(recipe.id)) continue;
    if (!allowed(recipe, settings, ingredients, rated) || recipe.minutes > maxMinutes(date, settings)) continue;
    night.kind = 'cook';
    night.recipe_id = recipe.id;
    out.push({ recipe, delta: Math.round((priceNights(nights, settings, earliest).total - base) * 100) / 100 });
  }
  night.kind = original.kind;
  night.recipe_id = original.recipe_id;
  return out.sort((a, b) => a.delta - b.delta).slice(0, limit);
}

export function setNight(date: string, kind: NightKind, recipeId: string | null = null): PlanNight[] {
  const month = monthOf(date);
  const nights = loadNights(month);
  const night = nights.find((n) => n.date === date);
  if (!night) throw new Error(`No plan for ${date}. Build ${month} first.`);
  night.kind = kind;
  night.recipe_id = kind === 'cook' ? recipeId : null;
  saveNights(month, nights);
  return nights;
}

/** Move a dinner to another night; whatever was there takes the old night. */
export function moveNight(from: string, to: string): PlanNight[] {
  const month = monthOf(from);
  if (monthOf(to) !== month) throw new Error('Move within the same month.');
  const nights = loadNights(month);
  const a = nights.find((n) => n.date === from);
  const b = nights.find((n) => n.date === to);
  if (!a || !b) throw new Error(`No plan for ${!a ? from : to}.`);
  const held = { kind: a.kind, recipe_id: a.recipe_id };
  a.kind = b.kind;
  a.recipe_id = b.recipe_id;
  b.kind = held.kind;
  b.recipe_id = held.recipe_id;
  saveNights(month, nights);
  return nights;
}

/** What a change added to a trip that has already happened, so no upcoming trip will buy it. */
export function missedOnPastTrips(before: Priced, after: Priced, today = todayET()): TripItem[] {
  const out: TripItem[] = [];
  for (const trip of after.trips) {
    if (trip.date >= today) continue;
    const was = before.trips.find((t) => t.date === trip.date && t.store === trip.store);
    for (const line of trip.items) {
      const packs = line.packs - (was?.items.find((x) => x.id === line.id)?.packs ?? 0);
      if (packs > 0) out.push({ ...line, packs });
    }
  }
  return out;
}

// --- the family Groceries list ---

/** Who the assistant's own list changes are recorded as. */
const WHO = 'assistant';

const MARKER = (trip: Pick<Trip, 'date' | 'store'>) => `meal plan ${trip.date} @${trip.store || '-'}`;
/** The notes prefix that ties a Groceries line to its trip. */
export const tripMarker = MARKER;
/** This Groceries line belongs to that trip (its notes start with the trip's marker). */
export function onTrip(notes: string | null | undefined, trip: Pick<Trip, 'date' | 'store'>): boolean {
  const marker = MARKER(trip);
  return Boolean(notes && (notes === marker || notes.startsWith(`${marker} ·`)));
}
/** The trip's store as people say it: its name, or "Groceries" when no store is set. */
export function storeLabel(store: string | null | undefined): string {
  return store?.trim() || 'Groceries';
}

/** The Family Groceries list (seeded with the database; made again if someone deleted it). */
function groceriesList(): { id: number } {
  return getFamilyListByName('Groceries') ?? { id: createFamilyList('Groceries', WHO) };
}

// Words that only describe a cut, color or form: "Onions" by hand covers "yellow onions", "Milk"
// covers "whole milk". Anything else changes the thing: "Milk" doesn't cover "coconut milk", and
// "Butter" doesn't cover "peanut butter".
const PLAIN_WORDS = new Set(['boneless', 'skinless', 'bone-in', 'lean', 'whole', 'plain', 'fresh', 'baby', 'large', 'small', 'grated', 'shredded', 'sliced', 'crumbled', 'peeled', 'yellow', 'red', 'green', 'white', 'gold', 'firm', 'mild', 'greek', 'diced']);
const wordsOf = (text: string) => text.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z\- ]/g, ' ').split(/\s+/).filter(Boolean)
  .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

/** A line someone added by hand that already covers this trip line: the same words, or the same with only plain words in front. */
export function handAddedMatch<T extends { text: string }>(lineName: string, items: T[]): T | undefined {
  const line = wordsOf(lineName);
  return items.find((x) => {
    const theirs = wordsOf(x.text);
    if (!theirs.length || theirs.length > line.length) return false;
    const front = line.slice(0, line.length - theirs.length);
    return line.slice(front.length).join(' ') === theirs.join(' ') && front.every((w) => PLAIN_WORDS.has(w));
  });
}

/**
 * Put one trip on the Family Groceries list. Run it again after a swap and the list follows: new lines added, changed packs updated, dropped lines removed. A line someone already added by hand stays theirs. A line already checked off (bought) stays bought: it isn't added again, changed or removed.
 * A line the owner marked Have it (a keep on hand) or took off this trip is never put back, even from a Trip read before they did.
 */
export function pushTripToGroceries(trip: Trip): { added: number; updated: number; removed: number; alreadyThere: string[] } {
  const list = groceriesList();
  const pantry = pantryIds(allIngredients());
  const offTrip = removedFromTrips();
  const held = (id: string) => pantry.has(id) || offTrip.has(`${trip.date}|${trip.store}|${id}`);
  const open = listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 });
  const marker = MARKER(trip);
  const bought = new Set(listFamilyListItems({ list_id: list.id, status: 'completed', limit: 500 })
    .filter((x) => onTrip(x.notes, trip)).map((x) => x.text.toLowerCase()));
  const ours = new Map(open.filter((x) => onTrip(x.notes, trip)).map((x) => [x.text.toLowerCase(), x]));
  const others = open.filter((x) => !onTrip(x.notes, trip));
  const seen = new Set<string>();
  let added = 0;
  let updated = 0;
  const alreadyThere: string[] = [];
  const apply = db.transaction(() => {
    for (const line of trip.items) {
      if (held(line.id)) continue;
      const text = line.name;
      const key = text.toLowerCase();
      seen.add(key);
      if (bought.has(key) && !ours.has(key)) continue;
      const quantity = `${line.packs} × ${line.packLabel}`;
      // "store: X" is how src/lib/grocery-trips.ts (and so instacart_cart) knows which cart the line goes in.
      const notes = `${marker}${trip.store ? ` · store: ${trip.store}` : ''} · ~$${line.cost.toFixed(2)} · ${line.forDinners.join(', ')}`.slice(0, 480);
      const mine = ours.get(key);
      if (mine) {
        if (mine.quantity !== quantity || mine.notes !== notes) {
          updateFamilyListItem(mine.id, { quantity, notes, due_date: trip.date, updated_by_user_id: WHO });
          updated++;
        }
        continue;
      }
      const handAdded = handAddedMatch(text, others);
      if (handAdded) { alreadyThere.push(handAdded.text); continue; }
      addFamilyListItem({ list_id: list.id, text, quantity, notes, due_date: trip.date, created_by_user_id: WHO });
      added++;
    }
    let removed = 0;
    for (const [key, item] of ours) {
      if (!seen.has(key)) { archiveFamilyListItem(item.id, WHO); removed++; }
    }
    return removed;
  });
  const removed = apply();
  return { added, updated, removed, alreadyThere };
}

/** Plain lines on Groceries outside any trip, such as what a late swap needs. An open line of the same name stays as it is. */
export function addGroceryLines(lines: string[], dueDate?: string): number {
  const list = groceriesList();
  const open = new Set(listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 }).map((x) => x.text.toLowerCase()));
  let added = 0;
  for (const line of lines.map((x) => x.trim()).filter(Boolean)) {
    if (open.has(line.toLowerCase())) continue;
    addFamilyListItem({ list_id: list.id, text: line, notes: 'meal plan', due_date: dueDate ?? null, created_by_user_id: WHO });
    open.add(line.toLowerCase());
    added++;
  }
  return added;
}

/** One line for the Family morning update (tonight, what to thaw, prep day), or null when no plan covers the day. */
export function tonightLine(date: string): string | null {
  ensure();
  const nights = loadNights(monthOf(date));
  const tonight = nights.find((n) => n.date === date);
  const parts: string[] = [];
  if (tonight?.kind === 'cook' && tonight.recipe_id) {
    const recipe = allRecipes().find((x) => x.id === tonight.recipe_id);
    if (recipe) parts.push(`Dinner tonight: ${recipe.name} (${recipe.minutes} min)`);
  } else if (tonight?.kind === 'leftovers') {
    parts.push('Dinner tonight: leftovers');
  }
  const tomorrow = addDays(date, 1);
  const next = monthOf(tomorrow) === monthOf(date) ? nights.find((n) => n.date === tomorrow) : loadNights(monthOf(tomorrow)).find((n) => n.date === tomorrow);
  if (next?.kind === 'cook' && next.recipe_id) {
    const recipe = allRecipes().find((x) => x.id === next.recipe_id);
    const ingredients = allIngredients();
    const pantry = pantryIds(ingredients);
    const thaw = recipe?.ingredients
      .map(([id]) => ingredients.get(id))
      .filter((x): x is MealIngredient => Boolean(x?.freeze) && !pantry.has(x!.id))
      .map((x) => x.name) ?? [];
    if (thaw.length) parts.push(`Thaw for tomorrow: ${thaw.join(', ')}`);
  }
  if (weekday(date) === getSettings().prep_day) {
    const prep = weekPrep(date, nights);
    const done = prepDone(date);
    const all = (['cook', 'chop', 'ahead'] as const).flatMap((g) => prep[g].map((text) => ({ text, done: done.has(prepLineId(g, text)) })));
    const tasks = all.filter((x) => !x.done).map((x) => x.text);
    const left = tasks.length < all.length ? ' left' : '';
    if (tasks.length) parts.push(`Prep today: ${tasks.length} ${tasks.length === 1 ? 'thing' : 'things'}${left}, starting with ${tasks[0].toLowerCase()}`);
  }
  return parts.length ? parts.join('. ') : null;
}

// --- the week's prep day ---

export interface WeekPrep {
  /** The prep day (YYYY-MM-DD). */
  day: string;
  /** The night before: from freezer to fridge, for the prep day and the day after. */
  thaw: string[];
  cook: string[];
  chop: string[];
  ahead: string[];
  /** Later dinners, too far out for food cut or cooked on prep day to stay good. */
  onTheDay: string[];
  /** Dinners that need a delivery arriving after the prep day. */
  waiting: string[];
}

// Cut vegetables and cooked rice keep about 3 days past prep day in the fridge.
const PREP_DAYS = 3;
const RAW_AHEAD_DAYS = 2;

/** The next prep day on or after this date. */
export function nextPrepDay(from = todayET()): string {
  const target = getSettings().prep_day;
  let d = from;
  while (weekday(d) !== target) d = addDays(d, 1);
  return d;
}

export function weekPrep(prepDay: string, known?: PlanNight[]): WeekPrep {
  ensure();
  const settings = getSettings();
  const ingredients = allIngredients();
  const pantry = pantryIds(ingredients);
  const recipes = new Map(allRecipes().map((x) => [x.id, x]));
  const dates = Array.from({ length: 7 }, (_, n) => addDays(prepDay, n));
  const nights = dates.flatMap((d) => {
    const inMonth = known && monthOf(d) === monthOf(prepDay) ? known : loadNights(monthOf(d));
    const night = inMonth.find((n) => n.date === d);
    return night?.kind === 'cook' && night.recipe_id && recipes.has(night.recipe_id) ? [night] : [];
  });
  const day = (date: string) => shortDate(date).split(',')[0];
  const thaw: string[] = [];
  const ahead: string[] = [];
  const onTheDay: string[] = [];
  const chopTotals = new Map<string, { amount: number; days: Set<string> }>();
  const rice: { cups: number; days: string[] } = { cups: 0, days: [] };
  const lots = listOnHand();
  const inHouse = new Map<string, number>();
  for (const lot of lots) if (!lot.available_from || lot.available_from <= prepDay) inHouse.set(lot.ingredient, (inHouse.get(lot.ingredient) ?? 0) + lot.amount);
  const waiting: string[] = [];
  for (const night of nights) {
    const recipe = recipes.get(night.recipe_id!)!;
    const gap = dayGap(prepDay, night.date);
    const needsDelivery = amountsFor(recipe, settings.servings).filter(([id, amount]) => {
      const arriving = lots.some((x) => x.ingredient === id && x.available_from && x.available_from > prepDay && x.available_from < night.date);
      const short = arriving && (inHouse.get(id) ?? 0) + 1e-6 < amount;
      if (!short) inHouse.set(id, (inHouse.get(id) ?? 0) - amount);
      return short;
    }).map(([id]) => id);
    if (needsDelivery.length) { waiting.push(`${day(night.date)}: ${recipe.name}`); continue; }
    if (gap > PREP_DAYS) { onTheDay.push(`${day(night.date)}: ${recipe.name}`); continue; }
    for (const [id, amount] of amountsFor(recipe, settings.servings)) {
      const item = ingredients.get(id);
      if (!item) continue;
      const setUpOnPrepDay = Boolean(recipe.ahead && recipe.aheadRaw && gap === RAW_AHEAD_DAYS);
      if (item.freeze && !pantry.has(id) && (gap <= 1 || setUpOnPrepDay)) thaw.push(`${item.name} for ${day(night.date)} (${recipe.name})`);
      if (id === 'rice') { rice.cups += amount; rice.days.push(day(night.date)); }
      if (item.prep) {
        const line = chopTotals.get(id) ?? { amount: 0, days: new Set<string>() };
        line.amount += amount;
        line.days.add(day(night.date));
        chopTotals.set(id, line);
      }
    }
    if (recipe.ahead && gap >= 1 && (!recipe.aheadRaw || gap <= RAW_AHEAD_DAYS)) ahead.push(`${day(night.date)}, ${recipe.name}: ${recipe.ahead}`);
  }
  const cook = rice.days.length >= 2 ? [`Cook ${Math.round(rice.cups * 10) / 10} cups of dry rice for ${rice.days.join(', ')}`] : [];
  const chop = [...chopTotals].map(([id, line]) => {
    const item = ingredients.get(id)!;
    const verb = item.prep!.charAt(0).toUpperCase() + item.prep!.slice(1);
    const unit = item.unit === 'each' ? '' : item.unit === 'clove' ? ' cloves' : ` ${item.unit}`;
    return `${verb} ${Math.round(line.amount * 10) / 10}${unit} ${item.name} for ${[...line.days].join(', ')}`;
  });
  return { day: prepDay, thaw, cook, chop, ahead, onTheDay, waiting };
}

/** Every checkable line of a prep list, with its group. */
export function prepLines(prep: WeekPrep): Array<{ group: PrepCheckGroup; text: string }> {
  return (['thaw', 'cook', 'chop', 'ahead'] as const).flatMap((group) => prep[group].map((text) => ({ group, text })));
}

export function formatPrep(prep: WeekPrep): string {
  const done = prepDone(prep.day);
  const mark = (group: PrepCheckGroup | null, x: string) => (group && done.has(prepLineId(group, x)) ? `${x} (done)` : x);
  const section = (title: string, lines: string[], group: PrepCheckGroup | null = null) => (lines.length ? [title, ...lines.map((x) => `- ${mark(group, x)}`), ''] : []);
  const body = [
    ...section('The night before, move to the fridge:', prep.thaw, 'thaw'),
    ...section('Cook:', prep.cook, 'cook'),
    ...section('Chop and store:', prep.chop, 'chop'),
    ...section('Set up dinners:', prep.ahead, 'ahead'),
    ...section('Do on the day, too far out to keep:', prep.onTheDay),
    ...section('Uses food still on its way, so nothing to do yet:', prep.waiting),
  ];
  return [`Prep for ${shortDate(prep.day)}`, '', ...(body.length ? body : ['Nothing to prep. No dinners planned this week.'])].join('\n').trim();
}

// --- text views ---

export function formatRecipe(recipe: MealRecipe, servings: number): string {
  const ingredients = allIngredients();
  const lines = amountsFor(recipe, servings).map(([id, amount]) => {
    const item = ingredients.get(id);
    return `- ${Math.round(amount * 100) / 100} ${item?.unit ?? ''} ${item?.name ?? id}`.replace(/\s+/g, ' ');
  });
  return [`${recipe.name} · ${recipe.minutes} min · serves ${servings}`, ...lines, '', ...recipe.steps.map((s, n) => `${n + 1}. ${s}`)].join('\n');
}

function storeTotals(priced: Priced): string {
  const totals = new Map<string, number>();
  for (const trip of priced.trips) totals.set(trip.store, (totals.get(trip.store) ?? 0) + trip.total);
  return totals.size ? ` (${[...totals].map(([store, total]) => `${storeLabel(store)} ~$${total.toFixed(2)}`).join(', ')})` : '';
}

export function formatPlan(month: string, priced = priceMonth(month), from?: string, to?: string): string {
  const settings = getSettings();
  const recipes = new Map(allRecipes().map((x) => [x.id, x]));
  const nights = loadNights(month).filter((n) => (!from || n.date >= from) && (!to || n.date <= to));
  const lines = nights.map((n) => {
    const label = shortDate(n.date);
    if (n.kind === 'cook' && n.recipe_id) {
      const recipe = recipes.get(n.recipe_id);
      const cost = priced.costPerServing.get(n.date);
      return `${label}: ${recipe?.name ?? n.recipe_id} · ${recipe?.minutes ?? '?'} min${cost !== undefined ? ` · ~$${cost.toFixed(2)}/serving` : ''}`;
    }
    return `${label}: ${n.kind === 'leftovers' ? 'leftovers' : n.kind === 'out' ? 'out or open' : 'skipped'}`;
  });
  const dinners = loadNights(month).filter((n) => n.kind === 'cook').length;
  const left = Math.max(0, priced.total - priced.usedValue);
  const budget = settings.monthly_budget;
  const money = [
    `${dinners} dinners, about $${priced.total.toFixed(2)} to buy${storeTotals(priced)} (estimate, whole packs).`,
    budget !== null ? (priced.total <= budget ? `$${(budget - priced.total).toFixed(2)} under your $${budget} budget.` : `$${(priced.total - budget).toFixed(2)} OVER your $${budget} budget; no cheaper mix fit.`) : '',
    `Food left over in packs: about $${left.toFixed(2)}.`,
    priced.pantrySavings > 0 ? `On hand saves about $${priced.pantrySavings.toFixed(2)}.` : '',
  ].filter(Boolean).join(' ');
  const trips = priced.trips.map((t) => `${shortDate(t.date)}: ${storeLabel(t.store)} ${t.kind === 'stock-up' ? 'stock-up' : 'fresh'} trip, ${t.items.length} items, ~$${t.total.toFixed(2)}`);
  const ingredients = allIngredients();
  const unused = priced.unusedOnHand.map((x) => {
    const item = ingredients.get(x.id);
    return `${x.amount} ${item?.unit ?? ''} ${item?.name ?? x.id}`.replace(/\s+/g, ' ');
  });
  return [money, '', ...lines, '', 'Shopping:', ...trips, ...(unused.length ? ['', `Still on hand after this plan: ${unused.join(', ')}.`] : [])].join('\n');
}

export function formatTrip(trip: Trip): string {
  const aisles = new Map<string, TripItem[]>();
  for (const item of trip.items) {
    if (!aisles.has(item.aisle)) aisles.set(item.aisle, []);
    aisles.get(item.aisle)!.push(item);
  }
  const body = [...aisles.entries()].flatMap(([aisle, items]) => [
    aisle,
    ...items.map((x) => `- ${x.name}: ${x.packs} × ${x.packLabel} · ~$${x.cost.toFixed(2)}`),
    '',
  ]);
  return [`${shortDate(trip.date)} ${storeLabel(trip.store)} ${trip.kind === 'stock-up' ? 'stock-up' : 'fresh'} trip · ~$${trip.total.toFixed(2)} (estimate)`, '', ...body].join('\n').trim();
}
