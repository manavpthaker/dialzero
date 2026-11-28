// The open lines on the Family Groceries list, split by store. A line names its store in its notes
// ("store: Example Market", or a name from INSTACART_STORES), so one list can hold two shopping trips.
import { listFamilyListItems, type FamilyListItem } from '../db.js';
import { localYmd } from './time.js';

export interface GroceryTrip { store: string | null; items: string[] }

type Line = Pick<FamilyListItem, 'text' | 'quantity' | 'notes'>;

/** The stores the owner shops at (INSTACART_STORES, comma list), matched anywhere in a line's notes. */
function knownStores(): string[] {
  return (process.env.INSTACART_STORES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function storeOf(notes: string | null | undefined): string | null {
  if (!notes) return null;
  for (const s of knownStores()) if (new RegExp(`\\b${esc(s)}\\b`, 'i').test(notes)) return s;
  return notes.match(/\bstore:\s*([^·,;\n]+?)\s*(?:[·,;\n]|$)/i)?.[1]?.trim() || null;
}

/** One trip per store, biggest first. Lines with no store are a trip of their own (store null), last. */
export function groceryTrips(lines: Line[]): GroceryTrip[] {
  const byStore = new Map<string, GroceryTrip>();
  const none: GroceryTrip = { store: null, items: [] };
  for (const l of lines) {
    const named = storeOf(l.notes);
    const trip = named ? byStore.get(named.toLowerCase()) ?? { store: named, items: [] } : none;
    if (named) byStore.set(named.toLowerCase(), trip);
    const item = l.quantity ? `${l.quantity} ${l.text}` : l.text;
    if (!trip.items.includes(item)) trip.items.push(item);
  }
  const trips = [...byStore.values()].sort((a, b) => b.items.length - a.items.length);
  return none.items.length ? [...trips, none] : trips;
}

/** Open Groceries lines for a shop now: a line due more than 3 days out waits for that trip, unless `through` names it. */
export function openGroceryLines(now = new Date(), through?: string): FamilyListItem[] {
  const cutoff = through ?? localYmd(new Date(now.getTime() + 3 * 86_400_000));
  return listFamilyListItems({ status: 'open', limit: 500 }).filter((it) => /grocer/i.test(it.list_name) && (!it.due_date || it.due_date <= cutoff));
}

/** The list written out for a website job, which can't open it itself. */
export function groceryListText(trips: GroceryTrip[]): string {
  return trips.map((t) => `${t.store ?? 'No store set'}:\n${t.items.map((it, i) => `${i + 1}. ${it}`).join('\n')}`).join('\n\n');
}
