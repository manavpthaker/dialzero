// Meal plan tools (`meals` key in the meals module, owner admin/DM). The planner itself is
// src/meal-plan.ts and makes no model calls. Nothing here buys anything: a trip goes on the
// Family Groceries list, and instacart_cart (next_trip) only fills carts and stops before checkout.

import type { ToolDef, ToolContext } from './index.js';
import { ownersOwnTurn } from '../lib/turn-origin.js';

/** The Family Groceries list is shared: only the owner's own live message changes it from here. */
const NOT_OWNER = 'Only the owner\'s own message can change the Groceries list.';
import {
  addGroceryLines,
  addOnHand,
  addRecipe,
  allIngredients,
  buildPlan,
  findIngredient,
  findRecipe,
  formatPlan,
  formatPrep,
  formatRecipe,
  formatTrip,
  getSettings,
  nextPrepDay,
  prepLines,
  listOnHand,
  missedOnPastTrips,
  monthDates,
  monthOf,
  moveNight,
  planExists,
  priceMonth,
  pushTripToGroceries,
  rateRecipe,
  setNight,
  countItem,
  setPantry,
  setPrice,
  shortDate,
  storeLabel,
  swapOptions,
  updateSettings,
  weekPrep,
  type MealSettings,
  type NewRecipe,
  type OnHandPlace,
  type Priced,
  type Trip,
} from '../meal-plan.js';
import { following, markHave, ranOut, removeLine, undoLast, whatWeHave } from '../meal-groceries.js';
import { prepLineId, setPrepCheck } from '../prep-checks.js';
import { localYmd } from '../lib/time.js';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function dayNumbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.map((x) => DAYS.indexOf(String(x).trim().toLowerCase().slice(0, 3)));
  if (out.includes(-1)) throw new Error('Days must be names like mon, tue, wed.');
  return out;
}

function monthInput(input: Record<string, unknown>): string {
  const month = String(input.month ?? '').trim();
  monthDates(month);
  return month;
}

function tripFor(month: string, date?: string, store?: string): Trip {
  const { trips } = priceMonth(month);
  if (!trips.length) throw new Error(`${month} has no dinners that need shopping.`);
  const atStore = (t: Trip) => !store || t.store.toLowerCase() === store.trim().toLowerCase();
  const names = trips.map((t) => `${t.date} ${storeLabel(t.store)}`).join(', ');
  if (date) {
    const hit = trips.find((t) => t.date === date && atStore(t));
    if (!hit) throw new Error(`No trip on ${date}${store ? ` at ${store}` : ''}. Trips: ${names}.`);
    return hit;
  }
  const today = localYmd();
  const matching = trips.filter(atStore);
  if (!matching.length) throw new Error(`No ${store} trips. Trips: ${names}.`);
  return matching.find((t) => t.date >= today) ?? matching[matching.length - 1];
}

/** A change can need something from a trip already done; say so, since no upcoming trip will buy it. */
function newlyMissed(before: Priced, month: string): string {
  const missed = missedOnPastTrips(before, priceMonth(month));
  if (!missed.length) return '';
  const names = missed.map((x) => `${x.name} (${x.packs} × ${x.packLabel})`).join(', ');
  return ` Not on any upcoming trip, unless it's already in the house: ${names}. Ask the owner, then use meal_plan_to_groceries with also, or meal_pantry if they have it.`;
}

export const mealPlanTools: ToolDef[] = [
  {
    definition: {
      name: 'meal_plan_settings',
      description: 'See or change what meal plans are built around: servings, monthly budget in dollars (null for none), store, a bulk store (null for none), which days the household cooks, which are leftovers, shopping day, prep day, weeknight minutes, meatless nights a week, allergies, dislikes, kid-friendly only. Dietary settings are word filters, not an allergy guarantee: say so when someone relies on one. Call with nothing to see them.',
      input_schema: {
        type: 'object' as const,
        properties: {
          servings: { type: 'number' },
          monthly_budget: { type: ['number', 'null'] },
          store: { type: 'string', description: 'The regular store the owner named, e.g. "Example Market". Empty for none.' },
          bulk_store: { type: ['string', 'null'], description: 'A warehouse store the owner named, where what keeps is bought in bulk on the first trip. null for none.' },
          cook_days: { type: 'array', items: { type: 'string' }, description: 'e.g. ["sun","mon","tue"]' },
          leftovers_days: { type: 'array', items: { type: 'string' } },
          shop_day: { type: 'string', description: 'e.g. "sat"' },
          prep_day: { type: 'string', description: 'The day the week\'s prep list is for, e.g. "sun".' },
          max_weeknight_minutes: { type: 'number' },
          meatless_per_week: { type: 'number' },
          allergies: { type: 'array', items: { type: 'string' } },
          dislikes: { type: 'array', items: { type: 'string' } },
          kid_friendly: { type: 'boolean' },
        },
      },
    },
    handler: async (input) => {
      const patch: Partial<MealSettings> = {};
      for (const key of ['servings', 'monthly_budget', 'store', 'bulk_store', 'max_weeknight_minutes', 'meatless_per_week', 'allergies', 'dislikes', 'kid_friendly'] as const) {
        if (input[key] !== undefined) (patch as Record<string, unknown>)[key] = input[key];
      }
      const cook = dayNumbers(input.cook_days);
      if (cook) patch.cook_days = cook;
      const leftovers = dayNumbers(input.leftovers_days);
      if (leftovers) patch.leftovers_days = leftovers;
      const shop = dayNumbers(input.shop_day === undefined ? undefined : [input.shop_day]);
      if (shop) patch.shop_day = shop[0];
      const prep = dayNumbers(input.prep_day === undefined ? undefined : [input.prep_day]);
      if (prep) patch.prep_day = prep[0];
      const s = Object.keys(patch).length ? updateSettings(patch) : getSettings();
      return [
        `Serves ${s.servings}. Budget: ${s.monthly_budget === null ? 'none set' : `$${s.monthly_budget} a month`}. Store: ${s.store || 'none named'}${s.bulk_store ? `, plus ${s.bulk_store} for bulk` : ''}.`,
        `Cooks: ${s.cook_days.map((d) => DAYS[d]).join(', ')}. Leftovers: ${s.leftovers_days.map((d) => DAYS[d]).join(', ') || 'none'}. Shops: ${DAYS[s.shop_day]}. Prep day: ${DAYS[s.prep_day]}.`,
        `Weeknights up to ${s.max_weeknight_minutes} min. ${s.meatless_per_week} meatless a week. Kid-friendly only: ${s.kid_friendly ? 'yes' : 'no'}.`,
        `Allergies: ${s.allergies.join(', ') || 'none set'}. Dislikes: ${s.dislikes.join(', ') || 'none set'}.`,
      ].join('\n');
    },
  },
  {
    definition: {
      name: 'meal_plan_build',
      description: 'Build a month of dinners and its grocery trips: one stock-up trip for what keeps or freezes, then a weekly fresh trip. USE WHEN the owner asks to plan meals or groceries for a month. First read their calendar (and the Family calendar, if there is one) for that month and pass every night nobody is home for dinner (travel, dinners out) as skip_dates. If the month already has a plan, set replace true only when they asked to redo it; nights before today stay. Show them the result; don\'t put anything on the Groceries list until they say so.',
      input_schema: {
        type: 'object' as const,
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          skip_dates: { type: 'array', items: { type: 'string' }, description: 'YYYY-MM-DD nights with no dinner at home.' },
          from: { type: 'string', description: 'Start from this date instead of today (YYYY-MM-DD).' },
          replace: { type: 'boolean' },
          variation: { type: 'string', description: 'Any word gives a different mix for the same month, for "try another".' },
        },
        required: ['month'],
      },
    },
    handler: async (input) => {
      const month = monthInput(input);
      if (planExists(month) && input.replace !== true) {
        return `${month} already has a plan. It stays unless the owner asks to redo it (then replace: true).\n\n${formatPlan(month)}`;
      }
      const { priced } = buildPlan({
        month,
        skip_dates: Array.isArray(input.skip_dates) ? input.skip_dates.map(String) : [],
        ...(typeof input.from === 'string' ? { from: input.from } : {}),
        ...(typeof input.variation === 'string' ? { seed: `${month}:${input.variation}` } : {}),
      });
      return formatPlan(month, priced);
    },
  },
  {
    definition: {
      name: 'meal_plan_show',
      description: 'Show a month\'s dinners, cost and shopping trips, or just a date range ("this week").',
      input_schema: {
        type: 'object' as const,
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          from: { type: 'string' },
          to: { type: 'string' },
        },
        required: ['month'],
      },
    },
    handler: async (input) => {
      const month = monthInput(input);
      if (!planExists(month)) return `No plan for ${month} yet.`;
      return formatPlan(month, undefined, input.from as string | undefined, input.to as string | undefined);
    },
  },
  {
    definition: {
      name: 'meal_plan_swap',
      description: 'Change one night. With no recipe it lists options and what each does to the month total, saving nothing. With recipe it makes the change and returns the new total; a trip already on the Groceries list follows by itself.',
      input_schema: {
        type: 'object' as const,
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD' },
          recipe: { type: 'string', description: 'Dinner id or name.' },
        },
        required: ['date'],
      },
    },
    handler: async (input) => {
      const date = String(input.date);
      if (typeof input.recipe === 'string' && input.recipe.trim()) {
        const recipe = findRecipe(input.recipe);
        if (!recipe) return `No dinner matches "${input.recipe}".`;
        const before = priceMonth(monthOf(date));
        following(() => setNight(date, 'cook', recipe.id));
        const priced = priceMonth(monthOf(date));
        return `${shortDate(date)} is now ${recipe.name}. Month total about $${priced.total.toFixed(2)}.${newlyMissed(before, monthOf(date))}`;
      }
      const options = swapOptions(date);
      if (!options.length) return 'Nothing else fits that night. Loosen the settings or add a recipe.';
      return options.map(({ recipe, delta }) =>
        `${recipe.name} (${recipe.id}) · ${recipe.minutes} min · ${delta > 0 ? `+$${delta.toFixed(2)}` : delta < 0 ? `-$${Math.abs(delta).toFixed(2)}` : 'same'} on the month`,
      ).join('\n');
    },
  },
  {
    definition: {
      name: 'meal_plan_night',
      description: 'Mark a night as leftovers, out, or skip so its groceries come off, put a dinner back, or move a dinner to another night (move_to).',
      input_schema: {
        type: 'object' as const,
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD' },
          kind: { type: 'string', enum: ['leftovers', 'out', 'skip'] },
          move_to: { type: 'string', description: 'YYYY-MM-DD; swaps the two nights.' },
        },
        required: ['date'],
      },
    },
    handler: async (input) => {
      const date = String(input.date);
      if (typeof input.move_to === 'string') {
        const to = input.move_to;
        following(() => moveNight(date, to));
        return `Swapped ${shortDate(date)} and ${shortDate(input.move_to)}. Month total about $${priceMonth(monthOf(date)).total.toFixed(2)}.`;
      }
      if (input.kind !== 'leftovers' && input.kind !== 'out' && input.kind !== 'skip') return 'Give kind (leftovers, out, skip) or move_to.';
      const kind = input.kind;
      following(() => setNight(date, kind));
      return `${shortDate(date)} is ${input.kind}. Month total about $${priceMonth(monthOf(date)).total.toFixed(2)}.`;
    },
  },
  {
    definition: {
      name: 'meal_plan_trip',
      description: 'Show one shopping trip by aisle with packs and estimated prices. No date = the next trip. For an Instacart cart: pass as_items true and give the lines to instacart_cart as items, which stops before checkout.',
      input_schema: {
        type: 'object' as const,
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          date: { type: 'string', description: 'The trip date.' },
          store: { type: 'string', description: 'Which store, when two shop the same day.' },
          as_items: { type: 'boolean' },
        },
        required: ['month'],
      },
    },
    handler: async (input) => {
      const trip = tripFor(monthInput(input), input.date as string | undefined, input.store as string | undefined);
      if (input.as_items === true) return trip.items.map((x) => `${x.packs} × ${x.packLabel} ${x.name}`).join('\n');
      return formatTrip(trip);
    },
  },
  {
    definition: {
      name: 'meal_plan_to_groceries',
      description: 'Put one trip on the Family Groceries list, which everyone in the Family chat can see. Only when the owner asks. One trip at a time, so the list never holds a whole month. Safe to run again: the list follows the plan. For a cart, use instacart_cart with next_trip instead (it puts the trip on Groceries first).',
      input_schema: {
        type: 'object' as const,
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          date: { type: 'string', description: 'The trip date. No date = the next trip.' },
          store: { type: 'string', description: 'Which store, when two shop the same day.' },
          also: { type: 'array', items: { type: 'string' }, description: 'Extra lines to add, such as what a late swap needs.' },
        },
        required: ['month'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      if (!ownersOwnTurn(context)) return NOT_OWNER;
      const also = Array.isArray(input.also) ? input.also.map(String) : [];
      if (also.length && !input.date) {
        const added = addGroceryLines(also);
        return `${added} added to Groceries.`;
      }
      const trip = tripFor(monthInput(input), input.date as string | undefined, input.store as string | undefined);
      if (also.length) addGroceryLines(also, trip.date);
      const r = pushTripToGroceries(trip);
      const held = r.alreadyThere.length ? ` Already on the list by hand, left alone: ${r.alreadyThere.join(', ')}.` : '';
      return `${shortDate(trip.date)} ${storeLabel(trip.store)} trip on Groceries: ${r.added} added, ${r.updated} updated, ${r.removed} removed.${held} About $${trip.total.toFixed(2)}.`;
    },
  },
  {
    definition: {
      name: 'meal_recipe',
      description: 'Show a dinner\'s ingredients and steps, scaled to the household.',
      input_schema: {
        type: 'object' as const,
        properties: { recipe: { type: 'string' }, servings: { type: 'number' } },
        required: ['recipe'],
      },
    },
    handler: async (input) => {
      const recipe = findRecipe(String(input.recipe));
      if (!recipe) return `No dinner matches "${input.recipe}".`;
      const servings = typeof input.servings === 'number' && input.servings > 0 ? input.servings : getSettings().servings;
      return formatRecipe(recipe, servings);
    },
  },
  {
    definition: {
      name: 'meal_recipe_add',
      description: 'Save a dinner the owner likes so plans can use it (plans lean on their own saved dinners): their own recipe, or one from a link they shared (read it with fetch_url first). Use plain ingredient names; a new ingredient needs unit, pack, and an estimated price. Say which values you estimated. Keep only what the source supports; never invent steps.',
      input_schema: {
        type: 'object' as const,
        properties: {
          name: { type: 'string' },
          minutes: { type: 'number' },
          protein: { type: 'string', description: 'chicken, beef, turkey, pork, fish, shrimp, or veg' },
          cuisine: { type: 'string' },
          kid: { type: 'boolean' },
          servings: { type: 'number', description: 'Servings the amounts make.' },
          source_url: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          ingredients: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                amount: { type: 'number' },
                unit: { type: 'string' },
                aisle: { type: 'string' },
                pack: { type: 'number', description: 'How much one pack holds, in unit.' },
                pack_label: { type: 'string' },
                price: { type: 'number' },
                shelf_days: { type: 'number' },
                freeze: { type: 'boolean' },
              },
              required: ['name', 'amount'],
            },
          },
        },
        required: ['name', 'minutes', 'protein', 'steps', 'ingredients'],
      },
    },
    handler: async (input) => {
      const recipe = addRecipe(input as unknown as NewRecipe);
      return `Saved ${recipe.name} (${recipe.id}). Plans can use it now.`;
    },
  },
  {
    definition: {
      name: 'meal_rate',
      description: 'Rate a dinner 1 to 5 so plans favor it or avoid it; hide true means never plan it again, hide false brings it back.',
      input_schema: {
        type: 'object' as const,
        properties: { recipe: { type: 'string' }, rating: { type: 'number' }, hide: { type: 'boolean' } },
        required: ['recipe'],
      },
    },
    handler: async (input) => {
      const recipe = findRecipe(String(input.recipe));
      if (!recipe) return `No dinner matches "${input.recipe}".`;
      const rating = typeof input.rating === 'number' ? Math.min(5, Math.max(1, Math.round(input.rating))) : null;
      rateRecipe(recipe.id, rating, typeof input.hide === 'boolean' ? input.hide : undefined);
      return `${recipe.name}: ${rating ? `rated ${rating}. ` : ''}${input.hide === true ? 'Hidden from plans.' : input.hide === false ? 'Back in plans.' : ''}`.trim();
    },
  },
  {
    definition: {
      name: 'meal_pantry',
      description: 'Mark what the house already has so it comes off the lists and stays off, or what ran out so it comes back. Basic spices, salt, pepper and sugar start as on hand.',
      input_schema: {
        type: 'object' as const,
        properties: {
          have: { type: 'array', items: { type: 'string' } },
          out_of: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    handler: async (input) => {
      const unknown: string[] = [];
      const resolve = (names: unknown): string[] => (Array.isArray(names) ? names : []).flatMap((name) => {
        const hit = findIngredient(String(name));
        if (!hit) unknown.push(String(name));
        return hit ? [hit.id] : [];
      });
      const have = resolve(input.have);
      const out = resolve(input.out_of);
      following(() => { setPantry(have, true); setPantry(out, false); });
      const missed = unknown.length ? ` Not used by any recipe, so nothing to do: ${unknown.join(', ')}.` : '';
      return `Pantry: ${have.length} on hand, ${out.length} out.${missed}`;
    },
  },
  {
    definition: {
      name: 'meal_on_hand',
      description: 'What is in the freezer, fridge and pantry, with amounts. Plans use it first, so it comes off the shopping lists. Use count for what the owner just counted (replaces that item), or arriving for food on its way (a delivery) with arrives for its date. No arguments lists what is there. Amounts are in the recipe unit (lb for meat, each for eggs and whole chickens). Food no recipe uses stays on the list but does not change the plan.',
      input_schema: {
        type: 'object' as const,
        properties: {
          count: {
            type: 'array',
            items: {
              type: 'object',
              properties: { item: { type: 'string' }, amount: { type: 'number' }, location: { type: 'string', enum: ['freezer', 'fridge', 'pantry'] } },
              required: ['item', 'amount'],
            },
          },
          arriving: {
            type: 'array',
            items: {
              type: 'object',
              properties: { item: { type: 'string' }, amount: { type: 'number' }, location: { type: 'string', enum: ['freezer', 'fridge', 'pantry'] } },
              required: ['item', 'amount'],
            },
          },
          arrives: { type: 'string', description: 'YYYY-MM-DD the arriving food comes.' },
        },
      },
    },
    handler: async (input) => {
      const ingredients = allIngredients();
      const notes: string[] = [];
      for (const row of Array.isArray(input.count) ? input.count as Array<Record<string, unknown>> : []) {
        const { known } = countItem(String(row.item), Number(row.amount), row.location as OnHandPlace | undefined);
        if (!known) notes.push(`Kept on the list, but no recipe uses it yet: ${row.item}.`);
      }
      const arriving = Array.isArray(input.arriving) ? input.arriving as Array<Record<string, unknown>> : [];
      if (arriving.length) {
        if (typeof input.arrives !== 'string') return 'Give the date it arrives as well (arrives).';
        for (const row of arriving) {
          const hit = findIngredient(String(row.item));
          const id = hit?.id ?? String(row.item).trim().toLowerCase();
          const where = (row.location as OnHandPlace | undefined) ?? (hit?.freeze ? 'freezer' : hit ? 'fridge' : 'pantry');
          addOnHand(id, Number(row.amount), where, input.arrives);
          if (!hit) notes.push(`Kept on the list, but no recipe uses it yet: ${row.item}.`);
        }
        notes.push(`Arriving ${shortDate(input.arrives)}: ${arriving.map((x) => `${x.amount} ${x.item}`).join(', ')}.`);
      }
      const lots = listOnHand();
      const list = lots.map((x) => {
        const item = ingredients.get(x.ingredient);
        const when = x.available_from && x.available_from > x.counted ? `, arrives ${shortDate(x.available_from)}` : '';
        return `- ${x.amount} ${item?.unit ?? ''} ${item?.name ?? x.ingredient} (${x.location}${when})`.replace(/\s+/g, ' ');
      });
      return [...notes, lots.length ? 'On hand:' : 'Nothing counted yet.', ...list, lots.length ? 'A plan built before this count does not change its dinners. Rebuild from the next open night (meal_plan_build with replace) if the owner wants them to use it.' : ''].filter(Boolean).join('\n');
    },
  },
  {
    definition: {
      name: 'meal_prep',
      description: 'The week\'s prep list for the plan: what to thaw the night before, rice to cook, vegetables to cut, dinners to set up, and which dinners are too far out to prep. USE WHEN the owner asks what to prep. No date = the next prep day. done / undone check lines off by their words ("chopped the onions" → done ["onions"]).',
      input_schema: {
        type: 'object' as const,
        properties: {
          day: { type: 'string', description: 'YYYY-MM-DD of the prep day.' },
          done: { type: 'array', items: { type: 'string' }, description: 'Words from the lines they did.' },
          undone: { type: 'array', items: { type: 'string' }, description: 'Words from lines to put back.' },
        },
      },
    },
    handler: async (input, context) => {
      const day = typeof input.day === 'string' && /^\d{4}-\d\d-\d\d$/.test(input.day) ? input.day : nextPrepDay();
      const prep = weekPrep(day);
      const lines = prepLines(prep);
      const notes: string[] = [];
      for (const [field, done] of [['done', true], ['undone', false]] as const) {
        for (const words of Array.isArray(input[field]) ? (input[field] as unknown[]).map(String) : []) {
          const w = words.trim().toLowerCase();
          const hits = w ? lines.filter((l) => l.text.toLowerCase().includes(w)) : [];
          if (!hits.length) { notes.push(`No prep line matches "${words}".`); continue; }
          for (const l of hits) setPrepCheck(day, prepLineId(l.group, l.text), l.text, done, context?.userId ?? 'owner');
        }
      }
      return [...notes, formatPrep(prep)].join('\n');
    },
  },
  {
    definition: {
      name: 'meal_groceries',
      description: 'The plan\'s trips, by the owner\'s words: have ("we have rice": off the trips, kept on hand), off_trip ("skip the milk this week": off that one trip only), ran_out ("we\'re out of olive oil": back on the trips), undo (puts the last of those back), what_we_have (what the planner thinks is in the house). A trip already on Groceries follows. Nothing here buys anything.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['have', 'off_trip', 'ran_out', 'undo', 'what_we_have'] },
          item: { type: 'string', description: 'The food, in their words.' },
          date: { type: 'string', description: 'The trip date, when they named one.' },
          store: { type: 'string', description: 'The store, when two shop the same day.' },
        },
        required: ['action'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      if (input.action !== 'what_we_have' && !ownersOwnTurn(context)) return NOT_OWNER;
      const item = typeof input.item === 'string' ? input.item.trim() : '';
      const opts = { ...(typeof input.date === 'string' ? { date: input.date } : {}), ...(typeof input.store === 'string' ? { store: input.store } : {}) };
      switch (input.action) {
        case 'have': return item ? markHave(item, opts) : 'Which item?';
        case 'off_trip': return item ? removeLine(item, opts) : 'Which item?';
        case 'ran_out': return item ? ranOut(item) : 'Which item?';
        case 'undo': return undoLast();
        case 'what_we_have': return whatWeHave();
        default: return 'Give action: have, off_trip, ran_out, undo or what_we_have.';
      }
    },
  },
  {
    definition: {
      name: 'meal_price',
      description: 'Correct what one pack costs, from a receipt, a cart or the owner\'s word. Every plan uses it from then on.',
      input_schema: {
        type: 'object' as const,
        properties: { ingredient: { type: 'string' }, price: { type: 'number', description: 'Dollars for one pack.' } },
        required: ['ingredient', 'price'],
      },
    },
    handler: async (input) => {
      const item = findIngredient(String(input.ingredient));
      if (!item) return `No ingredient matches "${input.ingredient}".`;
      const price = Number(input.price);
      if (!(price > 0)) return 'Price must be above zero.';
      following(() => setPrice(item.id, price));
      return `${item.name} (${item.packLabel}) is now $${price.toFixed(2)}.`;
    },
  },
];
