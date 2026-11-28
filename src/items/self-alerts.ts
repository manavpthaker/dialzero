// The assistant's own self-checks as standing items: its own trouble is one entry on the list per check, not a new
// decision for the owner every time a check runs. Each check is one item owned by the assistant, keyed
// assistant:<check> (no old row behind it: a native item, src/items/open-work.ts nativeOpenItems):
//   - a red report opens it (or reopens it), and later reports update it in place (evidence, never a second item);
//   - it needs the owner (needs_you, action_kind unblock) only when only they can fix it: billing or credits, a
//     sign-in, or a hands-on fix on this Mac (disk space, power, a cable). Otherwise it waits on the assistant's own
//     list (waiting): "what are you working on?" shows it, the check-ins don't;
//   - a green check closes it, with the green report as its evidence (by rule: the assistant closes only with evidence);
//   - an excuse (a red that was the check's own flaw, capability-health excuse) keeps it off the owner's list 24 hours;
//   - red for 24 hours escalates it to the owner: "<its title> since Nov 22", same item (a 15-minute wake step);
//   - the owner's own "stop" holds for that red run; once the check has been green, a new red opens it again.
// Reporters: capability-health record(), the watchdog's checks, the disk watch. Their texts are unchanged (the
// watchdog still texts once when broken and once when fixed); the item is the list entry, not a new text.
// Alerts are not work that acts: nothing here asks the actor guard (src/items/actor-guard.ts), and closing an alert
// never stops a check or its text. SELF_ALERT_ITEMS=off (or ITEMS_ENABLED=false) files nothing. No model calls.
import db from '../db.js';
import { getTimezone } from '../config.js';
import { registerItemKind } from '../jobs.js';
import { applyCommand } from './apply.js';
import { itemsOn } from './follow-hook.js';
import { ensureItems, itemByKey, OPEN_STATES, type ItemRow, type ItemState } from './store.js';
import { registerWakeStep } from './wake.js';

export const EXCUSE_MS = 24 * 3_600_000;
export const ESCALATE_MS = 24 * 3_600_000;
export const on = () => itemsOn() && !['false', '0', 'off', 'no'].includes((process.env.SELF_ALERT_ITEMS ?? '').trim().toLowerCase());

// Only the owner can fix these. Everything else is the assistant's to fix or wait out.
const OWNER_FIX = /\b(billing|credits?|out of credit|payment|card declined|invoice|subscription|plan limit|sign(?:ed)?[- ]?(?:in|out)|log(?:ged)?[- ]?(?:in|out)|password|2fa|verification|re-?auth|expired token|token expired|this mac|disk|free space|free up space|gb free|power|unplug|plug in|cable|usb|restart the mac)\b/i;
export const ownerFix = (detail: string): boolean => OWNER_FIX.test(detail);

const SOURCE = 'self-alert';
let seq = 0;
const BY = 'assistant' as const;
export const alertKey = (check: string) => `assistant:${check}`;
const lastExcuse = (it: ItemRow) => (db.prepare("SELECT at FROM item_events WHERE item_id = ? AND type = 'excused' ORDER BY seq DESC LIMIT 1").get(it.id) as { at: string } | undefined)?.at;
/** The newest report on the item: "red: …", "still red: …" or "green: …". */
const lastReport = (it: ItemRow) => (db.prepare("SELECT reason FROM item_events WHERE item_id = ? AND type IN ('evidence', 'created') ORDER BY seq DESC LIMIT 1").get(it.id) as { reason: string } | undefined)?.reason ?? '';
const redWords = (s: string) => s.replace(/^(still )?red: /, '');

export interface Report {
  check: string; title: string; ok: boolean; detail: string; at?: string; ref?: string;
  /** The check knows it's the owner's step, whatever the words say. */
  owners?: boolean;
}

/** A disk fix reads as one plain line with what to do: "Free up space on this Mac: 4.1 GB free, needs 5". */
export function plainTitle(check: string, title: string, detail: string): string {
  if (/^(?:watchdog:)?disk$/i.test(check) || /\bGB free\b/i.test(detail)) {
    const m = /([\d.]+)\s*GB free.*?(?:wants?|needs?|under)\s*([\d.]+)/i.exec(detail);
    return m ? `Free up space on this Mac: ${m[1].replace(/\.$/, '')} GB free, needs ${m[2].replace(/\.$/, '')}` : 'Free up space on this Mac';
  }
  return title;
}

/** One report from a check: red opens or updates its item, green closes it. Returns the item id, if any. Never throws. */
export function report(r0: Report): string | null {
  try { return reportInner(r0); } catch (err) { console.error(`[self-alert] ${r0.check}:`, err instanceof Error ? err.message : err); return null; }
}

function reportInner(r0: Report): string | null {
  if (!on()) return null;
  ensureItems();
  const r = r0.ok ? r0 : { ...r0, title: plainTitle(r0.check, r0.title, r0.detail).slice(0, 200) };
  const at = r.at ?? new Date().toISOString();
  const ref = r.ref ?? `selfalert:${r.check}:${at}:${++seq}`;
  const k = alertKey(r.check);
  let it = itemByKey(k);
  const base = { by: BY, source: SOURCE, at };
  if (r.ok) {
    if (!it) return null;
    if (OPEN_STATES.includes(it.state)) {
      applyCommand({ type: 'add_evidence', item: it.id, ref, role: 'closure', reason: `green: ${r.detail || 'working again'}`.slice(0, 300), ...base, sourceKey: `${ref}:green` });
      applyCommand({ type: 'set_state', item: it.id, to: 'done', evidence: ref, reason: `the check turned green: ${r.detail || 'working again'}`.slice(0, 300), ...base, sourceKey: `${ref}:done` });
    } else if ((it.state === 'dropped' || it.state === 'dismissed') && !lastReport(it).startsWith('green:')) {
      // The owner stopped it: kept closed, but noted green, so the next red is a new problem and opens it again.
      applyCommand({ type: 'add_evidence', item: it.id, ref, role: 'closure', reason: `green: ${r.detail || 'working again'}`.slice(0, 300), ...base, sourceKey: `${ref}:green` });
    }
    return it.id;
  }
  const owners = r.owners === true || ownerFix(`${r.title} ${r.detail}`);
  const ex = it ? lastExcuse(it) : undefined;
  const excused = !!ex && Date.parse(at) - Date.parse(ex) < EXCUSE_MS;
  // Once escalated (red 24 hours), it stays on the owner's list while it's red, unless excused.
  const escalated = !!it && escalatedTitle(it.title) && it.state === 'needs_you';
  const to: ItemState = (owners || escalated) && !excused ? 'needs_you' : 'waiting';
  const detail = r.detail.replace(/\s+/g, ' ').trim().slice(0, 280);
  if (!it) {
    const made = applyCommand({ type: 'create', key: k, kind: 'alert', title: r.title, state: to, owner: 'assistant', origin: ref, actionKind: to === 'needs_you' ? 'unblock' : null, reason: `red: ${detail}`, ...base, sourceKey: `${ref}:open` });
    if (!made.item) return null;
    applyCommand({ type: 'add_duty', item: made.item, kind: 'primary', label: r.title.slice(0, 120), slots: { proof: 'the check turning green', check: r.check }, reason: 'a self-check closes when it is green', ...base, sourceKey: `${k}:duty` });
    return made.item;
  }
  const last = lastReport(it);
  const sameRed = !last.startsWith('green:') && redWords(last) === detail;
  if (OPEN_STATES.includes(it.state) && sameRed && (it.state === to || it.state === 'snoozed')) return it.id;
  // The owner dropped it: closed for this red run (a new wording is only evidence). Green since then: a new run.
  const ownerClosed = it.state === 'dropped' || it.state === 'dismissed';
  if (ownerClosed && !last.startsWith('green:')) {
    if (!sameRed) applyCommand({ type: 'add_evidence', item: it.id, ref, role: 'update', reason: `still red: ${detail}`, ...base, sourceKey: `${ref}:update` });
    return it.id;
  }
  const reopening = !OPEN_STATES.includes(it.state);
  // Updates in place: the report is evidence, the title follows the newest wording (an escalated title holds while
  // it stays red), the state follows the rule.
  if (!sameRed || reopening) applyCommand({ type: 'add_evidence', item: it.id, ref, role: 'update', reason: `${reopening ? 'red' : 'still red'}: ${detail}`, ...base, sourceKey: `${ref}:update` });
  if (it.title !== r.title && (reopening || !escalatedTitle(it.title))) applyCommand({ type: 'set_title', item: it.id, title: r.title, reason: 'newest report', ...base, sourceKey: `${ref}:title` });
  // The owner snoozed it: it sleeps until their snooze is up (src/items/wake.ts), with the newest report on it.
  if (it.state === 'snoozed') return it.id;
  if (reopening) { applyCommand({ type: 'set_state', item: it.id, to: 'needs_you', reason: `red again: ${detail}`, ...base, sourceKey: `${ref}:reopen` }); it = itemByKey(k)!; }
  if (it.state !== to) applyCommand({ type: 'set_state', item: it.id, to, reason: to === 'needs_you' ? 'only the owner can fix this' : excused ? 'excused for 24 hours' : "the assistant's to fix", ...base, sourceKey: `${ref}:state:${to}` });
  setActionKind(it.id, to, `${ref}:kind`, at);
  return it.id;
}

/** needs_you is the owner's unblock; waiting on the assistant asks nothing of them. */
function setActionKind(itemId: string, to: ItemState, sourceKey: string, at: string): void {
  applyCommand({ type: 'set_action_kind', item: itemId, actionKind: to === 'needs_you' ? 'unblock' : null, by: BY, reason: to === 'needs_you' ? 'the owner unblocks it' : "the assistant's own", source: SOURCE, sourceKey, at });
}

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: getTimezone(), month: 'short', day: 'numeric' });
/** When this red run began: the item's creation, or its latest reopen. */
const redSince = (it: ItemRow) => (db.prepare("SELECT at FROM item_events WHERE item_id = ? AND type IN ('created', 'reopened') ORDER BY seq DESC LIMIT 1").get(it.id) as { at: string } | undefined)?.at ?? it.created_at;

/** An escalated item's title: "<check title> since Nov 22". */
export const escalatedTitle = (t: string): boolean => / since [A-Z][a-z]{2} \d{1,2}$/.test(t);

/**
 * A red that stays on the assistant's own list for 24 hours goes to the owner: "<its title> since Nov 22", on the same
 * item, unless an excuse is active. A wake step (every 15 minutes). Returns the items moved.
 */
export function escalateStale(nowMs = Date.now()): string[] {
  if (!on()) return [];
  ensureItems();
  const rows = db.prepare("SELECT * FROM items WHERE kind = 'alert' AND idempotency_key LIKE 'assistant:%' AND state = 'waiting'").all() as ItemRow[];
  const out: string[] = [];
  for (const it of rows) {
    const since = redSince(it);
    if (nowMs - Date.parse(since) < ESCALATE_MS) continue;
    const ex = lastExcuse(it);
    if (ex && nowMs - Date.parse(ex) < EXCUSE_MS) continue;
    const what = it.title.replace(/ since [A-Z][a-z]{2} \d{1,2}$/, '').replace(/\s+is\s+(stuck|failing|down|broken|red)\b/i, ' $1');
    const own = what.charAt(0).toUpperCase() + what.slice(1);
    const at = new Date(nowMs).toISOString();
    const base = { item: it.id, by: BY, source: SOURCE, at };
    // Keyed by the red run and its latest excuse: an excuse that ran out escalates it again.
    const run = `escalate:${it.id}:${since}:${ex ?? ''}`;
    applyCommand({ type: 'set_title', title: `${own} since ${day(since)}`.slice(0, 200), reason: 'red for 24 hours', ...base, sourceKey: `${run}:title` });
    if (applyCommand({ type: 'set_state', to: 'needs_you', reason: 'red for 24 hours: the assistant could not fix it', ...base, sourceKey: run }).changed) {
      setActionKind(it.id, 'needs_you', `${run}:kind`, at);
      out.push(it.id);
    }
  }
  return out;
}

/** The owner's (or a rule's) excuse: the red was the check's own flaw. Off their list for 24 hours. */
export function excuseAlert(check: string, why: string, by: 'owner' | 'rule' = 'owner', at = new Date().toISOString()): boolean {
  if (!on()) return false;
  ensureItems();
  const it = itemByKey(alertKey(check));
  if (!it) return false;
  db.prepare("INSERT OR IGNORE INTO item_events (item_id, type, by, reason, data, at, source, source_event_key) VALUES (?, 'excused', ?, ?, NULL, ?, ?, ?)")
    .run(it.id, by, why.slice(0, 300), at, SOURCE, `excuse:${it.id}:${at}`);
  if (it.state === 'needs_you') {
    applyCommand({ type: 'set_state', item: it.id, to: 'waiting', reason: `excused for 24 hours: ${why}`.slice(0, 300), by: BY, source: SOURCE, sourceKey: `excuse-move:${it.id}:${at}`, at });
    setActionKind(it.id, 'waiting', `excuse-kind:${it.id}:${at}`, at);
  }
  return true;
}

/** Is this item one of the self-checks (and which)? */
export function checkOf(it: Pick<ItemRow, 'kind' | 'idempotency_key'>): string | null {
  return it.kind === 'alert' ? /^assistant:(.+)$/.exec(it.idempotency_key)?.[1] ?? null : null;
}

/** The list line: one plain fix line. The owner's: what's wrong and the fix; the assistant's own: what's wrong. */
export function alertLine(it: ItemRow): string {
  const title = it.title.charAt(0).toUpperCase() + it.title.slice(1);
  if (it.state !== 'needs_you' || /\bGB free\b/.test(title) || escalatedTitle(title)) return title;
  const detail = redWords((db.prepare("SELECT reason FROM item_events WHERE item_id = ? AND type IN ('evidence', 'created') AND reason LIKE '%red: %' ORDER BY seq DESC LIMIT 1").get(it.id) as { reason: string } | undefined)?.reason ?? '');
  return detail && !title.includes(detail) ? `${title}: ${detail}` : title;
}

registerItemKind('alert', {
  line: alertLine,
  // A text stands in for a "Fixed it" button: nothing is re-run on the owner's word; the next green check closes it.
  answer: () => "Noted. Tell them in one line that it closes by itself once its check passes again (the checks run every few minutes to once a day). Don't mark it done.",
});
registerWakeStep('self-alerts', (now) => { const up = escalateStale(now); if (up.length) console.log(`[self-alert] ${up.length} red for 24 hours, now on the owner's list`); });
