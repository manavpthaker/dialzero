// Every clock has a reader. The items loop (core start key `items`): the mirror every minute (old rows become items,
// src/items/mirror.ts) and, every 15 minutes, no model:
//   - a snooze wakes at its time;
//   - a waiting item comes back on its check-back day ("<what> · nothing came back since Nov 19");
//   - a new question on a snoozed item wakes it, so an ask is never hidden.
// Every move goes through applyCommand as source 'wake'. Other parts add their own 15-minute steps (registerWakeStep):
// the closer (src/items/closer.ts, AUTO_CLOSE) closes loops whose outcome happened.
import db from '../db.js';
import { applyCommand } from './apply.js';
import { itemsOn } from './follow-hook.js';
import { ensureItems, type ItemRow } from './store.js';

export const WAKE_EVERY_MS = 15 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ms = (t: string | null | undefined) => { if (!t) return NaN; return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`); };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function lastStateEvent(item: string): { reason: string; source: string; at: string } | undefined {
  return db.prepare("SELECT reason, source, at FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(item) as { reason: string; source: string; at: string } | undefined;
}
const back = (it: ItemRow) => (it.owner === 'assistant' ? 'waiting' : 'needs_you');

/** The item's own name, short: its title's first clause. */
export function ownWords(it: Pick<ItemRow, 'title'>): string {
  const t = it.title.split(/[.!?;]\s|\s[—–-]\s/)[0].trim();
  const c = t.charAt(0).toUpperCase() + t.slice(1);
  return c.length > 48 ? `${c.slice(0, 47).replace(/\s+\S*$/, '')}…` : c;
}
export const CHECK_BACK = 'nothing came back since';
export function checkBackLine(it: Pick<ItemRow, 'title'>, since: number): string {
  const d = new Date(since);
  return `${ownWords(it)} · ${CHECK_BACK} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export interface WakeResult { snoozes: number; checkBacks: number; asks: number }

export function wakeTick(now = Date.now()): WakeResult {
  ensureItems();
  const out: WakeResult = { snoozes: 0, checkBacks: 0, asks: 0 };
  const stamp = iso(now);
  // A new question on a snoozed item: its job's ask is newer than the snooze.
  const asked = db.prepare(`SELECT DISTINCT i.*, j.id AS job_id, j.ask AS job_ask FROM items i JOIN item_evidence e ON e.item_id = i.id
    JOIN jobs j ON (e.ref = 'job:' || j.id) WHERE i.state = 'snoozed' AND j.status = 'waiting_on_you' AND j.ask IS NOT NULL`).all() as Array<ItemRow & { job_id: number; job_ask: string }>;
  for (const it of asked) {
    const snoozedAt = ms(lastStateEvent(it.id)?.at);
    const row = db.prepare("SELECT at FROM job_journal WHERE job_id = ? AND type = 'ask' ORDER BY id DESC LIMIT 1").get(it.job_id) as { at: string } | undefined;
    const askAt = ms(row?.at);
    if (!(askAt > snoozedAt)) continue;
    if (applyCommand({ type: 'set_state', item: it.id, to: 'needs_you', by: 'rule', reason: `a new question: ${it.job_ask.slice(0, 120)}`, source: 'wake', sourceKey: `ask:${it.id}:${it.job_id}:${askAt}`, at: stamp }).changed) out.asks++;
  }
  const due = db.prepare("SELECT * FROM items WHERE state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?").all(stamp) as ItemRow[];
  for (const it of due) {
    if (applyCommand({ type: 'set_state', item: it.id, to: back(it), by: 'rule', reason: 'the snooze is up', source: 'wake', sourceKey: `snooze:${it.id}:${it.snooze_until}`, at: stamp }).changed) out.snoozes++;
  }
  const backs = db.prepare("SELECT * FROM items WHERE state = 'waiting' AND check_back_at IS NOT NULL AND check_back_at <= ?").all(stamp) as ItemRow[];
  for (const it of backs) {
    const since = Number.isFinite(ms(it.check_back_at)) ? ms(it.check_back_at) - 2 * 86_400_000 : ms(it.updated_at);
    const r = applyCommand({ type: 'set_state', item: it.id, to: 'needs_you', by: 'rule', reason: checkBackLine(it, since), source: 'wake', sourceKey: `checkback:${it.id}:${it.check_back_at}`, at: stamp });
    applyCommand({ type: 'set_check_back', item: it.id, when: null, by: 'rule', reason: "back on the owner's list", source: 'wake', sourceKey: `checkback-clear:${it.id}:${it.check_back_at}`, at: stamp });
    if (r.changed) out.checkBacks++;
  }
  return out;
}

type Step = { name: string; run: (now: number) => unknown };
const steps: Step[] = [];
/** Another 15-minute step (a self-check's escalation, the closer). Each runs on its own; one failing never stops the rest. */
export function registerWakeStep(name: string, run: (now: number) => unknown): void {
  if (!steps.some((s) => s.name === name)) steps.push({ name, run });
}

let mirrorTimer: ReturnType<typeof setInterval> | null = null;
let wakeTimer: ReturnType<typeof setInterval> | null = null;
/** Start the items loop: the mirror now (the migration on a first run) and every minute; the wake every 15 minutes. */
export function startItems(): void {
  if (mirrorTimer || !itemsOn()) return;
  const mirror = async () => {
    try {
      const m = await import('./mirror.js');
      const first = !m.firstPassDone();
      const r = m.mirrorPass({ log: (s) => console.log(s) });
      if (first) { m.markFirstPass(r); console.log(`[items] first pass: ${r.created} items from ${r.rows} old rows`); }
    } catch (err) { console.error('[items] mirror:', err instanceof Error ? err.message : err); }
  };
  const wake = () => {
    try { const r = wakeTick(); if (r.snoozes || r.checkBacks || r.asks) console.log(`[items] wake: ${r.snoozes} snoozes up, ${r.checkBacks} check-backs, ${r.asks} new asks`); } catch (err) { console.error('[items] wake:', err); }
    void import('./close.js').then((c) => { const a = c.agreementPass(); if (a.closedItems || a.closedRows) console.log(`[items] agreement: ${a.closedItems} items followed their rows, ${a.closedRows} rows followed their items`); }).catch((err) => console.error('[items] agreement:', err));
    for (const s of steps) { try { void Promise.resolve(s.run(Date.now())).catch((err) => console.error(`[items] ${s.name}:`, err)); } catch (err) { console.error(`[items] ${s.name}:`, err); } }
  };
  // A new item names its one real person from its origin (src/people/item-links.ts registers the hook).
  void import('../people/item-links.js').catch((err) => console.error('[items] people links:', err instanceof Error ? err.message : err));
  // The closer's 15-minute step (AUTO_CLOSE), and how a reply owed from email reads and answers by text.
  void import('./closer.js').catch((err) => console.error('[items] closer:', err instanceof Error ? err.message : err));
  void import('../email-focus.js').catch((err) => console.error('[items] email focus:', err instanceof Error ? err.message : err));
  void mirror();
  mirrorTimer = setInterval(() => { void mirror(); }, 60_000);
  mirrorTimer.unref?.();
  wakeTimer = setInterval(wake, WAKE_EVERY_MS);
  wakeTimer.unref?.();
  setTimeout(wake, 90_000).unref?.();
}
