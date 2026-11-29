// A go read like a person following the conversation.
//
// Two questions, both answered in code:
//   1. Do the owner's own words say yes? A keyword is not a yes. "ok" counts; "ok but don't send it yet", "go ahead?",
//      "I'll call them myself" and "no, wait" do not. Quoted text (a pasted email that says "yes") never does
//      (lib/turn-origin.ts ownWordsOnly).
//   2. Is it their reply to THIS ask? A bare "go" (no action number) approves a proposal only when it is truly their
//      answer to it: shown in this same chat before this message, at most GO_REPLY_MINUTES ago, and the only ask
//      waiting there. Two asks open → "which one?". An older ask is shown again first.
// A go is only ever the owner's own live message; the assistant's own runs never get here (tools/actions.ts).
import db from '../db.js';
import { parseNumEnv } from './env.js';
import { ownWordsOnly } from './turn-origin.js';

/** How long after an ask was shown a bare "go" still answers it. */
export const goReplyMinutes = () => Math.max(1, parseNumEnv('GO_REPLY_MINUTES', 30));

// Words that read as approving ("go", "yes", "book it"...). "always" and "allow once" are the act-rules replies.
const YES = /\b(go|go ahead|yes|yep|yeah|yup|ok|okay|sure|do it|send it|book it|call them|confirm(?:ed)?|approve(?:d)?|sounds good|please do|lgtm|allow (?:it )?once|once)\b|👍|✅/i;
// Any of these and it isn't a yes (when in doubt, ask again).
const NO = /\b(don'?t|dont|do not|no|nope|never|not yet|not now|wait|hold off|hold on|stop|cancel|undo|skip (?:it|that)|later|nah)\b|👎|❌/i;
const QUESTION = /\?/;
// They're doing it themselves ("I'll reply myself", "let me call", "I will text her").
const THEMSELVES = /\b(i'?ll|i will|i'?m going to|let me|myself)\b/i;

/** The owner's own words on approving: a go, a no (a hold, a question, or doing it themselves), or nothing about it. */
export function readGo(message: string): 'go' | 'no' | null {
  if (readAlways(message)) return 'go';
  const words = ownWordsOnly(message);
  const yes = YES.test(words);
  const no = NO.test(words) || THEMSELVES.test(words) || (yes && QUESTION.test(words));
  if (no) return 'no';
  return yes ? 'go' : null;
}

/** "Always" as a reply: the whole message is the owner's always (never a word inside a longer sentence). */
export function readAlways(message: string): boolean {
  const w = ownWordsOnly(message).toLowerCase().replace(/[.!]+$/, '').trim();
  return /^(?:(?:yes|ok|okay|sure|go)[\s,]+)?(?:always|always allow|allow always|always do (?:this|that|it)|yes always|always ok)$/.test(w);
}

/** The owner named this action by number ("go #action:12"), in their own words. */
export function namesAction(message: string, id: number): boolean {
  return new RegExp(`#action:${id}\\b`).test(ownWordsOnly(message));
}

const sqlMs = (s: string | null | undefined) => (s ? Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`) : NaN);

/** When the owner was last shown this action's ask: proposed, or shown again (an edit re-shows it). */
export function shownAt(a: { proposed_at: string | null; shown_at?: string | null }): number {
  const p = sqlMs(a.proposed_at);
  const s = sqlMs(a.shown_at ?? null);
  return Number.isFinite(s) && (!Number.isFinite(p) || s > p) ? s : p;
}

/** Stamp an action as shown to the owner now (a fresh ask: an edit, or a proposal shown again). */
export function markShown(id: number, at = new Date()): void {
  try { db.prepare('UPDATE actions SET shown_at = ? WHERE id = ?').run(at.toISOString().replace('T', ' ').slice(0, 19), id); } catch { /* older schema */ }
}

export type AskAnswer = { ok: true } | { ok: false; why: 'other_chat' | 'not_shown_yet' | 'too_old' | 'two_open'; others?: Array<{ id: number; summary: string }> };

/**
 * Is the owner's bare "go", sent at `turnStartMs` in chat `groupKey`, their reply to action `id`'s ask?
 * Only an ask shown in the same chat, before this message, within GO_REPLY_MINUTES, and the only one open there.
 */
export function answersAsk(id: number, groupKey: string, turnStartMs: number): AskAnswer {
  const rows = db.prepare(`SELECT id, summary, proposed_at, shown_at, created_by_group FROM actions WHERE status = 'proposed'`).all() as Array<{ id: number; summary: string; proposed_at: string; shown_at: string | null; created_by_group: string }>;
  const me = rows.find((r) => r.id === id);
  if (!me) return { ok: false, why: 'not_shown_yet' };
  if ((me.created_by_group || 'admin') !== (groupKey || 'admin')) return { ok: false, why: 'other_chat' };
  const start = Math.floor(turnStartMs / 1000) * 1000;
  const window = goReplyMinutes() * 60_000;
  const at = shownAt(me);
  if (!Number.isFinite(at) || at >= start) return { ok: false, why: 'not_shown_yet' };
  if (start - at > window) return { ok: false, why: 'too_old' };
  const open = rows.filter((r) => r.id !== id && (r.created_by_group || 'admin') === (groupKey || 'admin'))
    .filter((r) => { const t = shownAt(r); return Number.isFinite(t) && t < start && start - t <= window; });
  if (open.length) return { ok: false, why: 'two_open', others: open.map((r) => ({ id: r.id, summary: r.summary })) };
  return { ok: true };
}
