// An undo window instead of an instant send. A text or email the owner asked for (or said go to) waits
// SEND_HOLD_SECONDS first, so a slip can still be caught by text:
//   hold   the action row is 'held' with a send-at time (held_actions) and a timer. The model tells the owner
//          "Sending to Sam in 60s: '…'. Reply undo to stop it."
//   undo   before the send-at time, the owner's "undo" / "don't send" / "wait" (src/index.ts answers it in code, no
//          model) or cancel_action cancels it; nothing went.
//   send   at the send-at time the same executor their go used to start sends it. If it fails they hear why.
// Before it sends it checks again: actions still enabled, and still wanted on the owner's list (a held send whose item
// the owner stopped never goes).
// A restart in the window: anything still held and due within RESTART_GRACE_MS goes when the assistant comes back;
// anything later is dropped and the owner is told (sending minutes late is worse than asking again).
import db, { getAction, markActionDone, markActionFailed, type Action } from './db.js';
import { checkActionsEnabled } from './lib/spend-cap.js';
import { stillWanted, CLOSED_NOTE } from './items/actor-guard.js';
import { rowMoved } from './items/follow-hook.js';
import type { HoldKind } from './lib/hold-length.js';

type ExecutorResult = { outcome: string; outcome_url?: string; actual_cost_cents: number };
type Runner = (action: Action) => Promise<ExecutorResult>;
type Notify = (subject: string, text: string) => Promise<void>;

const RESTART_GRACE_MS = 2 * 60_000;

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS held_actions (
    action_id   INTEGER PRIMARY KEY,
    send_at_ms  INTEGER NOT NULL,
    label       TEXT NOT NULL,                  -- "Sending to Sam"
    hold_kind   TEXT NOT NULL DEFAULT 'own',    -- lib/hold-length.ts
    total_ms    INTEGER,
    status      TEXT NOT NULL DEFAULT 'held',   -- held | sending | sent | undone | failed | dropped
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    done_at     TEXT
  )`);
  ready = true;
}

const timers = new Map<number, ReturnType<typeof setTimeout>>();
const runners = new Map<number, Runner>();
const settled = new Map<number, Promise<void>>();

let notifyOverride: Notify | null = null;
/** Tests only: catch the "didn't send" notes instead of texting the owner. */
export function setHeldNotify(fn: Notify | null): void { notifyOverride = fn; }

export async function heldNotify(subject: string, text: string): Promise<void> {
  if (notifyOverride) return notifyOverride(subject, text);
  try {
    const { sendInterrupt } = await import('./cos-outbound.js');
    await sendInterrupt({ source: 'held-send', subject, kind: 'reply', text });
  } catch (err) { console.error('[held-sends] note failed:', err); }
}

let runnerOverride: Runner | null = null;
/** Tests only: every held send goes through this instead of its executor, so nothing really sends. */
export function setHeldRunner(fn: Runner | null): void { runnerOverride = fn; }

async function fallbackRunner(action: Action): Promise<ExecutorResult> {
  const { runExecutor } = await import('./tools/actions.js');
  return runExecutor(action);
}

export interface HeldRow { action_id: number; send_at_ms: number; label: string; hold_kind: HoldKind; total_ms: number | null; status: string; created_at: string; done_at: string | null }
export interface HeldView { actionId: number; label: string; summary: string; tool: string; sendAt: string; msLeft: number }

export function getHeld(actionId: number): HeldRow | undefined {
  ensure();
  return db.prepare('SELECT * FROM held_actions WHERE action_id = ?').get(actionId) as HeldRow | undefined;
}

/**
 * Hold a staged ('proposed') action for `ms`, then run it with `run` (its executor). Returns the send-at time.
 * The row reads 'held' until it goes, so it isn't "waiting on the owner's go".
 */
export function holdThenRun(actionId: number, label: string, ms: number, run?: Runner, now = Date.now(), kind: HoldKind = 'own'): { sendAt: number } {
  ensure();
  const sendAt = now + Math.max(0, ms);
  db.transaction(() => {
    db.prepare(`UPDATE actions SET status = 'held', confirmed_at = datetime('now') WHERE id = ? AND status = 'proposed'`).run(actionId);
    db.prepare(`INSERT OR REPLACE INTO held_actions (action_id, send_at_ms, label, hold_kind, total_ms, status) VALUES (?, ?, ?, ?, ?, 'held')`)
      .run(actionId, sendAt, label.slice(0, 120), kind, Math.max(0, ms));
  })();
  if (run) runners.set(actionId, run);
  timers.set(actionId, setTimeout(() => { void release(actionId); }, Math.max(0, sendAt - now)));
  return { sendAt };
}

/** Send a held action now (its window ran out). Only the first caller sends; later ones wait for that one. */
export function release(actionId: number): Promise<void> {
  ensure();
  const t = timers.get(actionId);
  if (t) { clearTimeout(t); timers.delete(actionId); }
  // Claimed only while both rows still say held: an undo or a stop on the list since then wins.
  const claimed = db.transaction(() => {
    const a = getAction(actionId);
    if (a?.status !== 'held') return false;
    return db.prepare(`UPDATE held_actions SET status = 'sending' WHERE action_id = ? AND status = 'held'`).run(actionId).changes > 0;
  })();
  if (!claimed) {
    runners.delete(actionId);
    const h = getHeld(actionId);
    if (h?.status === 'held') db.prepare(`UPDATE held_actions SET status = 'dropped', done_at = datetime('now') WHERE action_id = ?`).run(actionId);
    return settled.get(actionId) ?? Promise.resolve();
  }
  const p = (async () => {
    const run = runnerOverride ?? runners.get(actionId) ?? fallbackRunner;
    runners.delete(actionId);
    const row = getAction(actionId);
    const held = getHeld(actionId)!;
    if (!row) return;
    const finish = (status: string) => db.prepare(`UPDATE held_actions SET status = ?, done_at = datetime('now') WHERE action_id = ?`).run(status, actionId);
    // ACTIONS_ENABLED switched off during the window still stops it.
    const allowed = checkActionsEnabled();
    if (!allowed.ok) {
      markActionFailed(actionId, allowed.reason!);
      finish('failed');
      await heldNotify(`held:${actionId}`, `Didn't send (${held.label.replace(/^Sending /, '')}): ${allowed.reason}`);
      return;
    }
    // Closed on the owner's list during the window: it doesn't go.
    if (!stillWanted([`action:${actionId}`], 'held-send', `${held.label} (action #${actionId})`).go) {
      markActionFailed(actionId, CLOSED_NOTE);
      finish('dropped');
      return;
    }
    db.prepare(`UPDATE actions SET status = 'executing' WHERE id = ?`).run(actionId);
    try {
      const result = await run(getAction(actionId)!);
      markActionDone(actionId, result);
      finish('sent');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      markActionFailed(actionId, msg);
      finish('failed');
      await heldNotify(`held:${actionId}`, `Didn't send: ${msg.replace(/^not sent: /i, '')}\n${row.summary}`);
    }
  })();
  settled.set(actionId, p);
  void p.finally(() => settled.delete(actionId));
  return p;
}

/** Undo a held action before it goes. ok=false when it already went (or was never held). */
export function undoHeld(actionId: number): { ok: boolean; line: string } {
  ensure();
  const held = getHeld(actionId);
  if (!held) return { ok: false, line: "That one wasn't waiting to send." };
  const changed = db.transaction(() => {
    const ok = db.prepare(`UPDATE held_actions SET status = 'undone', done_at = datetime('now') WHERE action_id = ? AND status = 'held'`).run(actionId).changes > 0;
    if (ok) db.prepare(`UPDATE actions SET status = 'cancelled', error = 'undone by the owner' WHERE id = ? AND status = 'held'`).run(actionId);
    return ok;
  })();
  if (!changed) return { ok: false, line: held.status === 'undone' ? 'Already undone. Nothing was sent.' : 'Too late: that one already went.' };
  const t = timers.get(actionId);
  if (t) { clearTimeout(t); timers.delete(actionId); }
  runners.delete(actionId);
  // Its item drops with it, as the owner's stop (src/items/close.ts).
  rowMoved(`action:${actionId}`, { by: 'owner', source: 'owner-text', reason: 'the owner undid the send', ownWords: true, from: 'held' });
  return { ok: true, line: `Undone. Nothing was sent (${held.label.replace(/^Sending /, '')}).` };
}

/** Everything waiting to send now, soonest first: what "undo" means. */
export function listHeld(now = Date.now()): HeldView[] {
  ensure();
  const rows = db.prepare(`SELECT h.*, a.summary, a.tool_name FROM held_actions h JOIN actions a ON a.id = h.action_id WHERE h.status = 'held' AND a.status = 'held' ORDER BY h.send_at_ms`).all() as Array<HeldRow & { summary: string; tool_name: string }>;
  return rows.map((r) => ({ actionId: r.action_id, label: r.label, summary: r.summary, tool: r.tool_name, sendAt: new Date(r.send_at_ms).toISOString(), msLeft: Math.max(0, r.send_at_ms - now) }));
}

/** A held action with exactly this payload (a model retrying its tool call mustn't hold a second copy). */
export function heldDuplicate(toolName: string, payloadJson: string): number | null {
  ensure();
  const r = db.prepare(`SELECT id FROM actions WHERE status = 'held' AND tool_name = ? AND payload_json = ? ORDER BY id DESC LIMIT 1`).get(toolName, payloadJson) as { id: number } | undefined;
  return r?.id ?? null;
}

/** After a restart: held rows with no timer. Due soon → send; long past → drop and tell the owner. */
export async function sweepHeld(now = Date.now()): Promise<number> {
  ensure();
  const rows = db.prepare(`SELECT * FROM held_actions WHERE status = 'held'`).all() as HeldRow[];
  let n = 0;
  for (const r of rows) {
    if (timers.has(r.action_id)) continue;
    if (now - r.send_at_ms > RESTART_GRACE_MS) {
      const changed = db.prepare(`UPDATE held_actions SET status = 'dropped', done_at = datetime('now') WHERE action_id = ? AND status = 'held'`).run(r.action_id).changes > 0;
      if (!changed) continue;
      const a = getAction(r.action_id);
      if (a?.status === 'held') markActionFailed(r.action_id, 'the assistant restarted before it went; not sent');
      await heldNotify(`held:${r.action_id}`, `Didn't send: I restarted before it went. Ask again if you still want it.\n${a?.summary ?? r.label}`);
      continue;
    }
    timers.set(r.action_id, setTimeout(() => { void release(r.action_id); }, Math.max(0, r.send_at_ms - now)));
    n++;
  }
  return n;
}

/** Start key `held-sends` (actions module): pick up held sends after a restart. */
export function startHeldSweep(): void {
  void sweepHeld().catch((err) => console.error('[held-sends] sweep failed:', err));
}

/** The line the tool gives the model: it's going in N seconds, and the owner can undo. */
export function heldLine(actionId: number, label: string, preview: string, ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  return `${label} in ${secs}s [action #${actionId}]. Tell the owner in one short line, e.g. "${label} in ${secs}s: ${preview}. Reply undo to stop it." Don't say it was sent. If they say undo / stop / wait / don't, call cancel_action(id=${actionId}).`;
}

const UNDO_WORDS = /^\W*(?:undo|undo (?:it|that|the (?:text|email|send|message))|don'?t send(?: it| that)?|do not send(?: it| that)?|wait|stop|stop it|stop that|cancel (?:it|that|the (?:text|email|send|message))|unsend|no wait|wait don'?t send(?: it| that)?)\W*$/i;

/**
 * The owner's whole message is an "undo" while a send is held: undo it now, in code (no model, so it can't be slow
 * or talked out of it). The newest held send; null when the words aren't an undo or nothing is held.
 */
export function undoFromText(text: string): string | null {
  if (!UNDO_WORDS.test(text.trim())) return null;
  const held = listHeld();
  if (!held.length) return null;
  const newest = held[held.length - 1];
  const u = undoHeld(newest.actionId);
  const more = held.length > 1 ? ` ${held.length - 1} more still sending: ${held.slice(0, -1).map((h) => h.label.replace(/^Sending /, '')).join(', ')}.` : '';
  return `${u.line}${u.ok ? more : ''}`;
}
