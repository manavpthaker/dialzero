// The owner stops one piece of the assistant's work, and all of it stops.
//
// A thing on the owner's list (one item, src/items/) can have several pieces under it: a task with two calls and a
// website job, a proposal with the call it started. Stopping the item itself already stops every piece
// (src/items/close.ts). But "stop the call to the hardware store" names one piece; before this, that piece stopped
// and the thing it was for stayed open, so the rest kept going (the next call, the job). Now when the OWNER stops a
// piece (stop_job, by text), the item it belongs to is dropped as their stop, and every other piece under it stops
// with it, logged so "undo that" puts it all back. A call that gives up, a job that finishes or anything the
// assistant closes on its own never cascades.
//
// One exception: a cart add is one step of a shopping task. The owner's stop ends that step only; the task and its
// other work stay open.
// ITEMS_ENABLED=false: a stop stops only the piece named, as before.
import { getJob } from './db.js';
import { itemsOn } from './items/follow-hook.js';

const CART_KINDS = new Set(['instacart_cart', 'browser_reorder', 'site_order']);
const CART_WORDS = /\b(cart|bag|basket|checkout|check out)\b/i;
const OWNER_STOP = { by: 'owner' as const, source: 'owner-stop', ownWords: true };

/** The open item this piece of work belongs to as one of its pieces (not its own item), or null. */
async function parentOf(ref: string): Promise<{ id: string; title: string; legacy_ref: string | null } | null> {
  if (!itemsOn()) return null;
  const store = await import('./items/store.js');
  const it = store.itemForRef(ref);
  if (!it || !store.isOpenState(it.state) || it.legacy_ref === ref) return null;
  return it;
}

/** A cart add that is one step of a bigger task (its item stands for a task): the owner's stop ends that step only. */
export function stepOnly(ref: string, parent: { legacy_ref: string | null } | null): boolean {
  const [kind, idStr] = ref.split(':');
  if (kind !== 'job' || !parent?.legacy_ref?.startsWith('task:')) return false;
  const j = getJob(Number(idStr));
  return !!j && (CART_KINDS.has(j.kind) || CART_WORDS.test(j.title));
}

/**
 * The owner stopped `ref` (a job or a call): drop the item it was a piece of, so everything else under it stops too.
 * A cart step stops only itself. `statusBefore` (the piece's own status before the stop) lets "undo that" bring the
 * piece back too, waiting on the owner. Returns the line to add to the stop's reply ('' when nothing more happened).
 * Never throws.
 */
export async function ownerStoppedWork(ref: string, statusBefore?: string | null): Promise<string> {
  try {
    const parent = await parentOf(ref);
    if (!parent) return '';
    const title = parent.title.replace(/\.$/, '');
    if (stepOnly(ref, parent)) return ` "${title}" stays open.`;
    const { dropItem } = await import('./items/close.js');
    const r = dropItem(parent.id, { ...OWNER_STOP, reason: `the owner stopped ${ref.replace(':', ' #')}, so the rest of it stopped too` }, { evidence: ref, skipRefs: [ref], ...(statusBefore ? { rowBefore: { ref, status: statusBefore } } : {}) });
    return r.changed ? ` That was part of "${title}", so I've stopped all of it (say "undo that" to bring it back).` : '';
  } catch (err) {
    console.error(`[owner-stop] could not stop the rest of ${ref}:`, err instanceof Error ? err.message : err);
    return '';
  }
}
