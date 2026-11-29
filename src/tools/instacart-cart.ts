// instacart_cart (registered under `web-booking`, admin/DM only): fill the
// owner's Instacart carts in their Chrome from a list of items or the Family
// Groceries list, one cart per store, and stop before checkout. The assistant
// only builds carts; the owner places the order. A thin wrapper over do_online,
// so it runs on the same website-job machinery: run-now on the owner's words (or
// a Family request they OK'd), the browser lock, the payment guard, "keep going
// until done", and the result by text. Instacart's own API needs a business
// application, so this is the Chrome route.

import type { ToolDef, ToolContext } from './index.js';
import { doOnlineTool } from './web-task.js';
import { groceryTrips, openGroceryLines, type GroceryTrip } from '../lib/grocery-trips.js';
import { openItems, finishJob } from '../jobs.js';
import { markActionStopped, getJob } from '../db.js';

/** With INSTACART_ACCOUNT_EMAIL set, the job checks it's signed in as that account before adding anything. */
function accountCheck(): string {
  const account = process.env.INSTACART_ACCOUNT_EMAIL?.trim();
  return account
    ? `First open https://www.instacart.com/store/account and read the email shown. It must be ${account}. If it is another account or nobody is signed in, stop and say which.`
    : 'First check someone is signed in (the account menu shows a name or email). If nobody is, stop and say so.';
}
const CART_RULES = `Read each product's name before adding it: it must be the plain grocery item, not a dessert, a prepared food, or a flavored or spicy version. Leave anything else already in the cart alone and never remove anything; it may be the owner's or someone else's in the household.`;
const STOP_NOTE = 'Stop before checkout. Never press Place order, Checkout, or Pay.';

export function instacartTask(items: string[], store?: string, notes?: string): string {
  const list = items.map((it, i) => `${i + 1}. ${it}`).join('\n');
  return [
    `Fill the owner's Instacart cart. Do NOT check out, place the order, or change payment, address or delivery settings. The owner places the order themselves.`,
    accountCheck(),
    CART_RULES,
    store ? `Store: ${store} (switch to it if another store is selected).` : 'Store: keep the store that is already selected; if none is, use the one from their most recent order.',
    `For each item: search it; prefer a match from "Buy it again" or their past orders; otherwise the closest plain match in a normal size. Set the quantity if one is given. If it's already in the cart, leave it. If an item can't be found, note it and move on.`,
    `When done, open the cart and report: items added, the cart subtotal shown, items not found, and any choices you guessed at (e.g. "picked 2% milk, half gallon").`,
    notes ? `Also: ${notes}` : '',
    `Items:\n${list}`,
  ].filter(Boolean).join('\n');
}

/** Several stores in one job: two jobs on one site would fight over the browser, so the second is refused. */
export function instacartTripsTask(trips: GroceryTrip[], notes?: string): string {
  return [
    `Fill ${trips.length} separate Instacart carts, one per store, finishing each before the next. Do NOT check out, place an order, or change payment, address or delivery settings. The owner places the orders themselves.`,
    accountCheck(),
    CART_RULES,
    `For each item: search it in that store; prefer a match from "Buy it again" or their past orders; otherwise the closest plain match in a normal size. Set the quantity if one is given. If it's already in that store's cart, leave it. If an item can't be found, note it and move on.`,
    `When done, open each cart and report per store: items added, the cart subtotal shown, items not found, and any choices you guessed at.`,
    notes ? `Also: ${notes}` : '',
    ...trips.map((t, i) => `Cart ${i + 1}, store: ${t.store}\n${t.items.map((it, n) => `${n + 1}. ${it}`).join('\n')}`),
  ].filter(Boolean).join('\n');
}

/** The carts to fill from the list: lines with no store ride with the biggest trip; a named store takes only its lines. */
export function tripsToFill(all: GroceryTrip[], store?: string): GroceryTrip[] {
  const named = all.filter((t) => t.store);
  const loose = all.find((t) => !t.store)?.items ?? [];
  if (store) {
    const hit = named.find((t) => t.store!.toLowerCase() === store.toLowerCase());
    if (!hit) return [{ store, items: all.flatMap((t) => t.items) }];
    return [{ store: hit.store, items: [...hit.items, ...loose] }];
  }
  if (!named.length) return loose.length ? [{ store: null, items: loose }] : [];
  return named.map((t, i) => (i === 0 ? { ...t, items: [...t.items, ...loose] } : t));
}

export const instacartCartTools: ToolDef[] = [
  {
    definition: {
      name: 'instacart_cart',
      description: `Put groceries in the owner's Instacart cart in their Chrome, stopping before checkout (they check out themselves). USE WHEN they say "put X on Instacart", "add the groceries to my cart", "order the grocery list" (you only fill the cart; you never place the order, so never say a payment or approval is coming). Call it ONCE: from_family_list with no store fills one cart per store on the list in a single job. items = what to add (with quantities if given), or from_family_list true to use the open items on the Family Groceries list, or next_trip true to take the meal plan's next trip (it goes on Groceries first). owner_request = their exact words (or the exact words of a Family request they approved), so it runs now. The result (added / not found / subtotal) comes back by text.`,
      input_schema: {
        type: 'object' as const,
        properties: {
          owner_request: { type: 'string', description: "Their exact words asking for it (or the approved Family request's exact words)." },
          items: { type: 'array', items: { type: 'string' }, description: 'Items with optional quantity, e.g. "2 gallons milk".' },
          from_family_list: { type: 'boolean', description: 'Use the open items on the Family Groceries list.' },
          store: { type: 'string', description: 'Store name if they named one, e.g. "the corner market". With from_family_list it takes only that store\'s lines.' },
          notes: { type: 'string', description: 'Anything else they said, e.g. "organic if it\'s not much more".' },
          next_trip: { type: 'boolean', description: "The meal plan's next trip: it goes on Groceries, then one cart per store." },
        },
      },
    },
    handler: async (input, context?: ToolContext) => {
      let items = Array.isArray(input.items) ? input.items.map((x) => String(x).trim()).filter(Boolean) : [];
      const store = typeof input.store === 'string' && input.store.trim() ? input.store.trim() : undefined;
      const notes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : undefined;
      if (input.next_trip === true) {
        // The meal plan's next trip goes on Groceries first, so the cart and the list agree.
        const { nextTripForCart } = await import('../meal-groceries.js');
        const next = nextTripForCart();
        if ('error' in next) return next.error;
        return buildCartsForTrip(next.date, next.stores, input, context, notes);
      }
      let cartStore = store;
      if (input.from_family_list === true) {
        const trips = tripsToFill(groceryTrips(openGroceryLines()), store);
        if (trips.length > 1) {
          trips[0] = { ...trips[0], items: [...new Set([...trips[0].items, ...items])] };
          if (trips.some((t) => t.items.length > 60)) return 'That is more than 60 items for one store; split it.';
          return startCart(input, context, instacartTripsTask(trips, notes));
        }
        if (trips.length === 1) { items = [...new Set([...items, ...trips[0].items])]; cartStore = trips[0].store ?? store; }
      }
      if (!items.length) return 'Nothing to add: give items, or use from_family_list when the Groceries list has open items.';
      if (items.length > 60) return 'That is more than 60 items; split it.';
      return startCart(input, context, instacartTask(items, cartStore, notes));
    },
  },
];

/** The carts for one trip day: that day's Groceries lines at its stores, plus lines with no store. */
export function cartsForTrip(date: string, stores: string[], now = new Date()): GroceryTrip[] {
  const wanted = new Set(stores.map((s) => s.toLowerCase()));
  return tripsToFill(groceryTrips(openGroceryLines(now, date)).filter((t) => !t.store || !wanted.size || wanted.has(t.store.toLowerCase())));
}

/**
 * The meal plan's trip into Instacart carts, one job, through the same do_online path (the owner's
 * own words start it; carts only, the owner places the order).
 */
export async function buildCartsForTrip(date: string, stores: string[], input: Record<string, unknown>, context: ToolContext | undefined, notes?: string): Promise<string> {
  const trips = cartsForTrip(date, stores);
  if (!trips.length) return 'Nothing left to add for this trip.';
  if (trips.some((t) => t.items.length > 60)) return 'That is more than 60 items for one store; split it.';
  if (openItems().some((i) => i.key.startsWith('job:') && i.status === 'working' && /instacart/i.test(i.title))) return 'Already building the Instacart carts.';
  const task = trips.length > 1 ? instacartTripsTask(trips, notes) : instacartTask(trips[0].items, trips[0].store ?? undefined, notes);
  return startCart(input, context, task);
}

/** A cart job left waiting on an old answer would take this request as its answer, and may carry an old checkout. */
export function closeWaitingCartJobs(): number {
  let closed = 0;
  for (const i of openItems()) {
    if (!i.key.startsWith('job:') || i.status !== 'waiting_on_you' || !/instacart/i.test(i.title)) continue;
    const job = getJob(Number(i.key.split(':')[1]));
    if (!job) continue;
    const actionId = Number(job.ref?.split(':')[1]);
    if (Number.isFinite(actionId) && actionId > 0) markActionStopped(actionId, 'replaced by a new cart run');
    finishJob(job.id, 'stopped', 'Replaced by a new cart run.');
    closed++;
  }
  return closed;
}

async function startCart(input: Record<string, unknown>, context: ToolContext | undefined, task: string): Promise<string> {
  closeWaitingCartJobs();
  return doOnlineTool().handler({
    ...(typeof input.owner_request === 'string' ? { owner_request: input.owner_request } : {}),
    task,
    site: 'https://www.instacart.com',
    notes: STOP_NOTE,
  }, context) as Promise<string>;
}
