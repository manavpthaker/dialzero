// When does the assistant wait for the owner's "go"? One answer, used by every tool that can act on its own words
// (send_now, call_now, do_online, book_online, email_errand) and by propose_action.
//
//   - Not the owner's own live message (the assistant's own run: a schedule, a follow-up, a website job, a resume;
//     or anyone else) → it waits for their go. That is the prompt-injection guard: nothing outside the owner's own
//     messages starts work, and an old yes is never reused by a background run.
//   - It spends money → it waits for the owner's one-time code, never a plain go (lib/spend-confirm.ts).
//   - The owner didn't ask for it in their own words (it's the assistant's idea) → their go, unless one of their own
//     "always" rules covers exactly this (src/act-rules.ts; never money or a first message).
//   - A text or email to someone who has never written to the owner and was never messaged through the gate before
//     (a first message) → their go.
//   - A desktop plan that deletes files or runs commands → their go.
//   - Otherwise it starts: a call or a website job at once (both have a stop), a text or email after its undo window
//     (lib/hold-length.ts, src/held-sends.ts): "Sending to Sam in 60s, reply undo".
// The spend caps and ACTIONS_ENABLED stay where they are (lib/spend-cap.ts); this only decides wait / hold / start.
import db, { getPersonHandles, findPersonByEmail, findPersonByPhone } from '../db.js';
import { getOwner } from '../config.js';
import { normalizePhone } from './phone.js';
import { ownersOwnTurn, type TurnLike } from './turn-origin.js';
import { turnReadOutside } from './turn-taint.js';
import { holdFor, isFirstMessageTo, type HoldKind } from './hold-length.js';
import { spendInfo } from './spend-confirm.js';
import { ruleCovering, type ActRule } from '../act-rules.js';

/** Tools whose result is a message to another person. */
export const MESSAGE_TOOLS = new Set(['send_imessage', 'send_email']);
/** Tools that work with a business: no first-message check (call_now has its own saved-contact check). */
const BUSINESS_TOOLS = new Set(['email_errand', 'place_call', 'errand', 'web_task', 'web_booking', 'computer_use_task']);
// Kept here so nothing ever treats them as free to run (they have no executor: carts only).
const SPEND_TOOLS = new Set(['browser_reorder', 'instacart_order', 'site_order']);
const RISKY_DESKTOP = /\b(rm|delete|trash|erase|wipe|format|uninstall|terminal|bash|zsh|sudo|shell|script)\b/i;

export type GoWhy = 'not_their_turn' | 'not_asked' | 'money' | 'new_person' | 'risky_desktop' | 'read_outside';
export type GoDecision =
  | { run: 'now'; rule?: ActRule }
  | { run: 'hold'; ms: number; kind: HoldKind; rule?: ActRule }
  | { run: 'go'; why: GoWhy; line: string };

export interface Staged { tool_name: string; summary: string; payload_json: string; estimated_cost_cents?: number | null }

export interface GoAsk {
  /** The executor (send_imessage, send_email, place_call, errand, web_task, web_booking, email_errand, computer_use_task). */
  tool: string;
  context?: TurnLike;
  /** The owner's own words asked for exactly this (lib/owner-request.ts matched them). */
  asked?: boolean;
  costCents?: number | null;
  /** Who a message goes to: phone numbers or email addresses. */
  to?: string[];
  personId?: number | null;
  /** A desktop plan, checked for steps that can't be undone. */
  plan?: string;
  /** The staged action, for the spend check and the owner's "always" rules. */
  staged?: Staged;
}

const GO_LINES: Record<GoWhy, string> = {
  not_their_turn: "this didn't come from the owner's own message, so it waits for their go",
  not_asked: "it's the assistant's idea, not something the owner asked for, so it waits for their go",
  money: 'it spends money, so it waits for the owner\'s confirm code',
  new_person: 'they have never written to the owner, so the first message waits for their go',
  risky_desktop: 'the plan deletes files or runs commands, so it waits for their go',
  read_outside: "this turn read a page, an email or the record, and the owner didn't ask for this in their own words, so their always rule doesn't cover it; it waits for their go",
};
const go = (why: GoWhy): GoDecision => ({ run: 'go', why, line: GO_LINES[why] });

/** The one policy: start now, start after the undo window, or wait for the owner's go. */
export function decideGo(a: GoAsk): GoDecision {
  if (!ownersOwnTurn(a.context)) return go('not_their_turn');
  const staged: Staged = a.staged ?? { tool_name: a.tool, summary: a.plan ?? '', payload_json: '{}', estimated_cost_cents: a.costCents ?? null };
  if ((a.costCents != null && a.costCents > 0) || SPEND_TOOLS.has(a.tool) || spendInfo(staged).spend) return go('money');
  const asked = a.asked === true;
  const rule = asked || !a.staged ? null : ruleCovering(a.staged);
  if (!asked && !rule) return go('not_asked');
  // An always rule acts on its own only when nothing outside the owner's own words was read this turn (lib/turn-taint.ts).
  if (!asked && rule && turnReadOutside(a.context?.turnId)) return go('read_outside');
  if (a.tool === 'computer_use_task' && RISKY_DESKTOP.test(a.plan ?? a.staged?.summary ?? '')) return go('risky_desktop');
  const message = MESSAGE_TOOLS.has(a.tool);
  const who = a.to ? { to: a.to, personId: a.personId ?? null } : a.staged ? recipientsOf(a.staged.payload_json) : { to: [], personId: a.personId ?? null };
  if (message && !BUSINESS_TOOLS.has(a.tool) && !priorContact(who.to, who.personId).known) return go('new_person');
  if (message) {
    const h = holdFor(rule ? 'rule' : 'own');
    return h.ms > 0 ? { run: 'hold', ms: h.ms, kind: h.kind, ...(rule ? { rule } : {}) } : { run: 'now', ...(rule ? { rule } : {}) };
  }
  return { run: 'now', ...(rule ? { rule } : {}) };
}

// ── "Have they written to the owner?" ─────────────────────────────────────────
// A first message is one to someone who has never written to the owner and was never messaged through the gate
// before. Read from the record, never a guess:
//   1. a text from that number or address (imessage_log direction 'in', any chat), or
//   2. an email from that address (email_extraction_log), or
//   3. an earlier text or email to them that went out through the gate (the owner's own ask or go), or
//   4. the same for any other number or address of the person behind it.
// Being in contacts, a call, a meeting or an Omi mention don't count: a false "known" would send to a stranger
// without the owner's go; a false "new" only asks one go. The owner's own addresses are always known.

function handleKeys(handle: string): { phone: string | null; email: string | null } {
  const h = handle.replace(/^(tel|mailto|sms|imessage):/i, '').trim().toLowerCase();
  if (h.includes('@')) return { phone: null, email: h };
  const p = normalizePhone(h);
  return { phone: p.length === 10 ? p : null, email: null };
}

const one = (sql: string, ...args: unknown[]): boolean => { try { return !!db.prepare(sql).get(...args); } catch { return false; } };

function addressHasWritten(handle: string): boolean {
  const { phone, email } = handleKeys(handle);
  const k = phone ?? email;
  if (!k) return false;
  if (email && ownAddresses().has(email)) return true;
  if (phone && ownPhones().has(phone)) return true;
  // Ends-with: "+15555550111" / "e:alex@example.com", never a group chat's digits by chance.
  if (one(`SELECT 1 FROM imessage_log WHERE direction = 'in' AND sender LIKE ? LIMIT 1`, `%${k}`)) return true;
  if (email && one('SELECT 1 FROM email_extraction_log WHERE lower(sender) LIKE ? LIMIT 1', `%${email}%`)) return true;
  return one(`SELECT 1 FROM actions WHERE status = 'done' AND tool_name IN ('send_imessage', 'send_email') AND lower(payload_json) LIKE ? LIMIT 1`, `%${k}%`);
}

function personHasWritten(personId: number): boolean {
  try {
    const { phones, emails } = getPersonHandles(personId);
    return [...phones, ...emails].some(addressHasWritten);
  } catch { return false; }
}

function ownAddresses(): Set<string> {
  const out = new Set<string>();
  const o = getOwner() as unknown as { emailEnv?: string };
  for (const v of [o.emailEnv ? process.env[o.emailEnv] : '', process.env.USER_OWNER_EMAIL, process.env.OWNER_EMAILS]) {
    for (const a of String(v ?? '').split(',')) if (a.trim()) out.add(a.trim().toLowerCase());
  }
  return out;
}

function ownPhones(): Set<string> {
  const o = getOwner() as unknown as { phoneEnv?: string };
  const out = new Set<string>();
  for (const v of [o.phoneEnv ? process.env[o.phoneEnv] : '', process.env.USER_OWNER]) {
    const p = normalizePhone(String(v ?? ''));
    if (p.length === 10) out.add(p);
  }
  return out;
}

/** Whether every recipient has written to the owner (or was messaged through the gate). `newTo` is the first who hasn't. */
export function priorContact(to: string[], personId?: number | null): { known: boolean; newTo?: string } {
  const list = to.map((t) => String(t).trim()).filter(Boolean);
  if (!list.length && !personId) return { known: false };
  if (personId && personHasWritten(personId)) return { known: true };
  for (const t of list) {
    if (addressHasWritten(t)) continue;
    const { phone, email } = handleKeys(t);
    let p: { id: number } | undefined;
    try { p = email ? findPersonByEmail(email) : phone ? findPersonByPhone(phone) : undefined; } catch { p = undefined; }
    if (p && p.id !== personId && personHasWritten(p.id)) continue;
    return { known: false, newTo: t };
  }
  return { known: true };
}

/** Recipients of a staged message, from its frozen payload. */
export function recipientsOf(payloadJson: string): { to: string[]; personId: number | null } {
  let p: Record<string, unknown> = {};
  try { p = JSON.parse(payloadJson) as Record<string, unknown>; } catch { /* none */ }
  const to = (Array.isArray(p.to) ? p.to : [p.to]).filter((t): t is string => typeof t === 'string' && !!t.trim());
  return { to, personId: Number(p.person_id) || null };
}

/** A staged text or email to someone who has never written to the owner. Not a message → false. */
export function actionIsFirstMessage(tool: string, payloadJson: string): boolean {
  if (!MESSAGE_TOOLS.has(tool)) return false;
  const { to, personId } = recipientsOf(payloadJson);
  return isFirstMessageTo({ isReply: false, recipientHasWritten: priorContact(to, personId).known });
}
