// The row half of "one close": an old row (a task, job, action, call or email loop) opened or closed in its own engine,
// so its item follows (src/items/close.ts). A registry with no imports, so db.ts can call it without loading the items
// graph before its own tables exist. close.ts registers itself when it loads; a row moved before that waits for it.

/** Who moved a row. `ownWords`: the assistant acting on the owner's own words. `from`: the row's status before the move. */
export interface RowWho { by: 'owner' | 'assistant' | 'rule'; source: string; reason?: string; ownWords?: boolean; from?: string }
/** follow: false when close.ts itself writes the row (the item moved first). */
export interface RowOpts { who?: RowWho; follow?: boolean }

/** ITEMS_ENABLED=false turns the one list off: rows and readers behave exactly as before the items store. */
export function itemsOn(): boolean {
  const v = (process.env.ITEMS_ENABLED ?? '').trim().toLowerCase();
  return !['false', '0', 'off', 'no'].includes(v);
}

type Handler = (ref: string, who: RowWho | undefined) => void;
let handler: Handler | null = null;
const waiting: Array<[string, RowWho | undefined]> = [];
let loading = false;
function load(): void {
  if (loading) return;
  loading = true;
  void import('./close.js').catch((err) => { loading = false; console.error('[items] could not load close.ts:', err); });
}

export function onRowMoved(fn: Handler): void {
  handler = fn;
  for (const [ref, who] of waiting.splice(0)) { try { fn(ref, who); } catch (err) { console.error('[items] follow failed for', ref, err); } }
}
/** Who the next move of this row is by, when the engine that moves it doesn't know (the owner's "stop" runs the
 *  website job's own stop, which closes the row). Taken by that row's next move, or dropped after a minute. */
const nextWho = new Map<string, { who: RowWho; at: number }>();
export function setNextWho(ref: string, who: RowWho): void { nextWho.set(ref, { who, at: Date.now() }); }
function takeNextWho(ref: string): RowWho | undefined {
  const w = nextWho.get(ref);
  nextWho.delete(ref);
  return w && Date.now() - w.at < 60_000 ? w.who : undefined;
}
/** An old row's open/closed status changed. Never throws. */
export function rowMoved(ref: string, who?: RowWho): void {
  if (!itemsOn()) return;
  const set = takeNextWho(ref);
  if (set) who = { ...set, ...(who?.from ? { from: who.from } : {}) };
  if (handler) { try { handler(ref, who); } catch (err) { console.error('[items] follow failed for', ref, err); } return; }
  waiting.push([ref, who]);
  load();
}

/** An item's state moved through applyCommand: its old rows follow. */
export interface ItemMove { by: 'owner' | 'assistant' | 'rule'; reason: string; source: string; sourceKey: string; ownWords?: boolean; type: string; [k: string]: unknown }
type ItemHandler = (item: string, from: string, to: string, c: ItemMove) => void;
let itemHandler: ItemHandler | null = null;
const itemWaiting: Array<[string, string, string, ItemMove]> = [];
export function onItemMoved(fn: ItemHandler): void {
  itemHandler = fn;
  for (const a of itemWaiting.splice(0)) { try { fn(...a); } catch (err) { console.error('[items] item follow failed for', a[0], err); } }
}
export function itemMoved(item: string, from: string, to: string, c: ItemMove): void {
  if (itemHandler) { try { itemHandler(item, from, to, c); } catch (err) { console.error('[items] item follow failed for', item, err); } return; }
  itemWaiting.push([item, from, to, c]);
  load();
}

/** A task was snoozed on its row (snooze_task): its item snoozes too, so the readers hide it the same way. */
type SnoozeHandler = (ref: string, untilIso: string, who: RowWho | undefined) => void;
let snoozeHandler: SnoozeHandler | null = null;
const snoozeWaiting: Array<[string, string, RowWho | undefined]> = [];
export function onRowSnoozed(fn: SnoozeHandler): void {
  snoozeHandler = fn;
  for (const a of snoozeWaiting.splice(0)) { try { fn(...a); } catch (err) { console.error('[items] snooze follow failed for', a[0], err); } }
}
export function rowSnoozed(ref: string, untilIso: string, who?: RowWho): void {
  if (!itemsOn()) return;
  if (snoozeHandler) { try { snoozeHandler(ref, untilIso, who); } catch (err) { console.error('[items] snooze follow failed for', ref, err); } return; }
  snoozeWaiting.push([ref, untilIso, who]);
  load();
}
