// The meal plan's trips on the Family Groceries list, by text (no app page). Plain code, no model:
//   - a trip already on Groceries follows every plan change (a swap, a night off, Have it), so the
//     list never disagrees with the plan;
//   - "we have rice" / "take the milk off this trip" / "we ran out of olive oil", each undoable once
//     ("undo that" → meal_groceries undo);
//   - "what do we have": the pantry keeps, the basics assumed on hand, and counted food;
//   - the next trip, put on Groceries and handed to instacart_cart (next_trip), which only fills carts.

import {
  archiveFamilyListItem,
  getFamilyListByName,
  getMemory,
  listFamilyListItems,
  restoreFamilyListItem,
  setMemory,
  type FamilyListItem,
} from './db.js';
import {
  addDays,
  addOnHand,
  allIngredients,
  deleteOnHandLots,
  findIngredient,
  handAddedMatch,
  keepsInPantry,
  listOnHand,
  monthOf,
  onTrip,
  pantryRows,
  pantryState,
  planExists,
  priceMonth,
  pushTripToGroceries,
  putBackOnTrip,
  removeFromTrip,
  restoreOnHandLots,
  restorePantry,
  setPantry,
  shortDate,
  storeLabel,
  takeOnHandInHouse,
  type OnHandLot,
  type OnHandPlace,
  type Priced,
  type Trip,
} from './meal-plan.js';
import { localYmd } from './lib/time.js';

const WHO = 'assistant';
const UNDO_GROUP = 'meals';
const UNDO_KEY = 'last_change';
const money = (n: number) => `$${n.toFixed(2)}`;
const todayLocal = () => localYmd();

/** This month and next, priced, for the months that have a plan. */
export function pricedMonths(today = todayLocal()): Map<string, Priced> {
  const out = new Map<string, Priced>();
  for (const m of [monthOf(today), monthOf(addDays(`${monthOf(today)}-28`, 7))]) if (planExists(m)) out.set(m, priceMonth(m, today));
  return out;
}

/** Trips from today on, in date order. */
export function upcomingTrips(today = todayLocal()): Trip[] {
  return [...pricedMonths(today).values()].flatMap((p) => p.trips).filter((t) => t.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date) || a.store.localeCompare(b.store));
}

function groceriesItems(): FamilyListItem[] {
  const list = getFamilyListByName('Groceries');
  if (!list) return [];
  return [
    ...listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 }),
    ...listFamilyListItems({ list_id: list.id, status: 'completed', limit: 500 }),
  ];
}

/** This trip has been put on Groceries (some line of it is there, open or bought). */
export function tripOnList(trip: Pick<Trip, 'date' | 'store'>): boolean {
  return groceriesItems().some((x) => onTrip(x.notes, trip));
}

/** After a plan change, every upcoming trip already on Groceries follows it. */
function followPlan(before: Priced, after: Priced, today: string): void {
  for (const old of before.trips) {
    if (old.date < today || !tripOnList(old)) continue;
    const now = after.trips.find((t) => t.date === old.date && t.store === old.store) ?? { ...old, items: [], total: 0 };
    pushTripToGroceries(now);
  }
}

/** Run a plan change, then bring every trip already on Groceries in line with it. */
export function following(change: () => void, today = todayLocal()): Map<string, Priced> {
  const before = pricedMonths(today);
  change();
  const after = pricedMonths(today);
  for (const [m, was] of before) followPlan(was, after.get(m) ?? { ...was, trips: [] }, today);
  return after;
}

/** The open Groceries line a trip line is (its own, or one added by hand). */
function openItemFor(trip: Trip, name: string): FamilyListItem | undefined {
  const list = getFamilyListByName('Groceries');
  if (!list) return undefined;
  const open = listFamilyListItems({ list_id: list.id, status: 'open', limit: 500 });
  return open.find((x) => onTrip(x.notes, trip) && x.text.toLowerCase() === name.toLowerCase())
    ?? handAddedMatch(name, open.filter((x) => !onTrip(x.notes, trip)));
}

/** The first upcoming trip that buys this item (or the one on `date`). */
function findTripLine(name: string, today: string, date?: string, store?: string): { trip: Trip; line: Trip['items'][number] } | { error: string } {
  const item = findIngredient(name);
  if (!item) return { error: `Nothing on the plan's trips matches "${name}".` };
  const trips = upcomingTrips(today).filter((t) => (!date || t.date === date) && (!store || t.store.toLowerCase() === store.trim().toLowerCase()));
  for (const trip of trips) {
    const line = trip.items.find((x) => x.id === item.id);
    if (line) return { trip, line };
  }
  return { error: `${item.name} isn't on ${date ? `the ${shortDate(date)} trip` : 'any upcoming trip'}.` };
}

interface Undo {
  kind: 'have' | 'remove' | 'ranout';
  name: string;
  ingredient: string;
  items?: number[];
  pantry?: 0 | 1 | null;
  lots?: number[];
  restore?: OnHandLot[];
  trip?: { date: string; store: string };
}

function saveUndo(u: Undo): void { setMemory(UNDO_GROUP, UNDO_KEY, JSON.stringify(u)); }

function tripTotal(after: Map<string, Priced>, trip: Pick<Trip, 'date' | 'store'>): number {
  return after.get(monthOf(trip.date))?.trips.find((t) => t.date === trip.date && t.store === trip.store)?.total ?? 0;
}

/** "We have it": a keep goes in the pantry until it runs out; fridge and freezer food is counted from the trip day. */
export function markHave(name: string, opts: { date?: string; store?: string; today?: string } = {}): string {
  const today = opts.today ?? todayLocal();
  const hit = findTripLine(name, today, opts.date, opts.store);
  if ('error' in hit) {
    // Not on a trip: still worth knowing for later plans.
    const item = findIngredient(name);
    if (!item) return hit.error;
    const undo: Undo = { kind: 'have', name: item.name, ingredient: item.id, pantry: pantryState(item.id) };
    following(() => setPantry([item.id], true), today);
    saveUndo(undo);
    return `Noted: ${item.name} is on hand. It stays off the trips until you say it ran out.`;
  }
  const { trip, line } = hit;
  const item = allIngredients().get(line.id)!;
  const undo: Undo = { kind: 'have', name: line.name, ingredient: line.id, items: [] };
  const after = following(() => {
    const open = openItemFor(trip, line.name);
    if (open && archiveFamilyListItem(open.id, WHO)) undo.items!.push(open.id);
    if (keepsInPantry(item)) {
      undo.pantry = pantryState(line.id);
      setPantry([line.id], true);
    } else {
      const where: OnHandPlace = item.freeze || item.aisle === 'Frozen' ? 'freezer' : item.aisle === 'Bread & tortillas' ? 'pantry' : 'fridge';
      undo.lots = [addOnHand(line.id, line.packs * item.pack, where, null, trip.date > today ? trip.date : today)];
    }
  }, today);
  saveUndo(undo);
  return `Have it: ${line.name}. ${shortDate(trip.date)} ${storeLabel(trip.store)} trip now about ${money(tripTotal(after, trip))}.`;
}

/** Off this one trip only (the other trips keep it). */
export function removeLine(name: string, opts: { date?: string; store?: string; today?: string } = {}): string {
  const today = opts.today ?? todayLocal();
  const hit = findTripLine(name, today, opts.date, opts.store);
  if ('error' in hit) return hit.error;
  const { trip, line } = hit;
  const undo: Undo = { kind: 'remove', name: line.name, ingredient: line.id, trip: { date: trip.date, store: trip.store }, items: [] };
  const after = following(() => {
    const open = openItemFor(trip, line.name);
    if (open && archiveFamilyListItem(open.id, WHO)) undo.items!.push(open.id);
    removeFromTrip(trip, line.id);
  }, today);
  saveUndo(undo);
  return `Off the ${shortDate(trip.date)} ${storeLabel(trip.store)} trip: ${line.name}. That trip is now about ${money(tripTotal(after, trip))}.`;
}

/** Ran out: back on the trips that need it. */
export function ranOut(name: string, today = todayLocal()): string {
  const item = findIngredient(name);
  if (!item) return `Nothing on the plan matches "${name}".`;
  const undo: Undo = { kind: 'ranout', name: item.name, ingredient: item.id };
  following(() => {
    const said = pantryState(item.id);
    if (said === 1 || (said === null && item.staple)) { undo.pantry = said; setPantry([item.id], false); }
    const lots = takeOnHandInHouse(item.id, today);
    if (lots.length) undo.restore = lots;
  }, today);
  saveUndo(undo);
  return `Ran out: ${item.name}. It's back on the trips that need it.`;
}

/** Puts the last Have it / off this trip / ran out back as it was. Once. */
export function undoLast(today = todayLocal()): string {
  const raw = getMemory(UNDO_GROUP, UNDO_KEY);
  if (!raw) return 'Nothing to put back.';
  let u: Undo;
  try { u = JSON.parse(raw) as Undo; } catch { return 'Nothing to put back.'; }
  following(() => {
    for (const id of u.items ?? []) restoreFamilyListItem(id, WHO);
    if ('pantry' in u && (u.pantry === 0 || u.pantry === 1 || u.pantry === null)) restorePantry(u.ingredient, u.pantry);
    deleteOnHandLots(u.lots ?? []);
    if (u.restore?.length) restoreOnHandLots(u.restore);
    if (u.trip) putBackOnTrip(u.trip, u.ingredient);
  }, today);
  setMemory(UNDO_GROUP, UNDO_KEY, '');
  if (u.kind === 'ranout') return `Back on hand: ${u.name}.`;
  return `Back on the trip: ${u.name}.`;
}

/** What the house has, as the planner sees it: what the owner said they have, the basics it assumes, counted food. */
export function whatWeHave(today = todayLocal()): string {
  const ingredients = allIngredients();
  const name = (id: string) => ingredients.get(id)?.name ?? id;
  const said = new Map(pantryRows().map((r) => [r.ingredient, r]));
  const lines: string[] = [];
  const have = [...said.values()].filter((r) => r.have).map((r) => name(r.ingredient));
  if (have.length) lines.push(`You said you have: ${have.join(', ')}.`);
  const basics = [...ingredients.values()].filter((x) => x.staple && !said.has(x.id)).map((x) => x.name).sort();
  if (basics.length) lines.push(`Assumed on hand: ${basics.join(', ')}.`);
  const counted = listOnHand().filter((x) => x.amount > 1e-6).map((x) => {
    const unit = ingredients.get(x.ingredient)?.unit;
    const amount = `${Math.round(x.amount * 10) / 10}${unit && unit !== 'each' ? ` ${unit}` : ''}`;
    const when = x.available_from && x.available_from > today ? `, arriving ${shortDate(x.available_from)}` : `, since ${shortDate(x.counted)}`;
    return `- ${amount} ${name(x.ingredient)} (${x.location}${when})`;
  });
  if (counted.length) lines.push('Counted:', ...counted);
  return lines.length ? lines.join('\n') : 'Nothing noted yet.';
}

/**
 * The next shopping day's trips, put on Groceries (each one that isn't there yet) so the carts read
 * the real list. Returns the date and its stores, or a line saying why not.
 */
export function nextTripForCart(today = todayLocal()): { date: string; stores: string[] } | { error: string } {
  const upcoming = upcomingTrips(today);
  if (!upcoming.length) return { error: 'No meal plan trip coming up. Build a plan first (meal_plan_build).' };
  const date = upcoming[0].date;
  const trips = upcoming.filter((t) => t.date === date);
  for (const t of trips) if (!tripOnList(t)) pushTripToGroceries(t);
  return { date, stores: trips.map((t) => t.store).filter(Boolean) };
}
