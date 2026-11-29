// The spend guard: nothing that buys, pays or orders starts on a plain "go".
//
// A spend (a cost estimate on any action, or a website job, booking, call or email errand whose words buy something
// with an amount or at a store) needs the owner's one-time code: the assistant's code texts them
//   "To approve $24.18 at example.com, reply 4827. Good for 30 minutes."
// and only their own reply with that number confirms it (lib/approval-code.ts). The code names the exact amount and
// service; a changed amount needs a new code. A "go", a "yes" to some other question, an "always" rule, a family OK
// or anything the assistant's own runs see never stands in for it. The check runs when it is proposed (never
// started on the owner's ask alone), at confirm_action, and again before a website job's run (a restart included).
// The assistant still never places orders (ORDER_TOOLS in src/tools/actions.ts) and website jobs never pay; this is
// the backstop under those.
import { checkCode, codeConfirmed, codeOpen, codeMinutes, issueCode } from './approval-code.js';

export const SPEND_LINE = "This spends money, so it needs the owner's confirm code";

export interface SpendFields { tool_name: string; summary: string; payload_json: string; estimated_cost_cents?: number | null }
export interface SpendInfo { spend: boolean; cents: number | null; service: string }

const SPEND_WORDS = /\b(buy|bought|purchase|order|pay|payment|checkout|check ?out|top ?up|reload|add funds|upgrade|subscribe|renew|tip|deposit|labels?)\b/i;
// Sites whose job is to take money: a spend word there is a spend even with no amount written yet.
const BUYING_SITES = /\b(amazon|walmart|target|ebay|etsy|doordash|uber ?eats|grubhub|ups|usps|fedex|stamps\.com|easypost)\b/i;
// Tools whose words are read for buying. A cost estimate on any tool counts.
const TEXT_TOOLS = new Set(['web_task', 'web_booking', 'errand', 'place_call', 'computer_use_task', 'email_errand']);
// The owner's own words say it buys nothing (a quote, "stop before checkout"): not a spend unless an estimate says so.
const NO_BUY = /\b(?:do not|don'?t|never|won'?t|not) (?:buy|purchase|order|pay)\b|\bquotes? only\b|\bbuy nothing\b|\bstop before (?:checkout|paying|the purchase)\b|\bnothing (?:is |gets )?(?:bought|purchased)\b/i;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

function amountsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)) {
    const c = Math.round(parseFloat(m[1].replace(/,/g, '')) * 100);
    if (Number.isFinite(c) && c > 0) out.push(c);
  }
  return out;
}

function fields(a: SpendFields): Record<string, unknown> {
  try { const p = JSON.parse(a.payload_json) as unknown; return p && typeof p === 'object' ? p as Record<string, unknown> : {}; } catch { return {}; }
}
function textOf(a: SpendFields): string {
  const p = fields(a);
  return `${a.summary} ${['task', 'goal', 'what', 'where', 'site', 'notes', 'share', 'plan'].map((k) => (typeof p[k] === 'string' ? p[k] as string : '')).join(' ')}`;
}
function serviceOf(a: SpendFields, text: string): string {
  const p = fields(a);
  const site = typeof p.site === 'string' ? p.site.trim() : '';
  if (site) {
    try { return new URL(/^https?:/i.test(site) ? site : `https://${site}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return site.toLowerCase(); }
  }
  const where = typeof p.where === 'string' ? p.where.trim() : '';
  if (where) return where.toLowerCase().slice(0, 60);
  const known = text.match(BUYING_SITES);
  return known ? known[1].toLowerCase() : a.tool_name;
}

/** Is this a spend, for how many cents, at which service? Never throws. */
export function spendInfo(a: SpendFields): SpendInfo {
  const text = textOf(a);
  const service = serviceOf(a, text);
  const est = a.estimated_cost_cents ?? 0;
  const amounts = amountsIn(text);
  const textSpend = !NO_BUY.test(text) && TEXT_TOOLS.has(a.tool_name) && SPEND_WORDS.test(text) && (amounts.length > 0 || BUYING_SITES.test(`${text} ${service}`));
  if (!(est > 0) && !textSpend) return { spend: false, cents: null, service };
  const total = text.match(/total[^$\d]{0,24}\$\s?(\d[\d,]*(?:\.\d{1,2})?)/i);
  const totalCents = total ? Math.round(parseFloat(total[1].replace(/,/g, '')) * 100) : null;
  const cents = est > 0 ? est : totalCents ?? (amounts.length ? Math.max(...amounts) : null);
  return { spend: true, cents, service };
}

const subjectOf = (id: number) => `action:${id}`;
const detailOf = (i: SpendInfo) => `${i.cents ?? 'unknown'}|${norm(i.service)}`;
const usd = (c: number | null) => (c == null ? 'an amount not known yet' : `$${(c / 100).toFixed(2)}`);

type Sender = (text: string, subject: string) => Promise<void>;
let sender: Sender | null = null;
/** Tests only: catch the code text instead of texting the owner. */
export function setSpendCodeSender(fn: Sender | null): void { sender = fn; }
async function textOwner(text: string, subject: string): Promise<void> {
  if (sender) return sender(text, subject);
  const { sendInterrupt } = await import('../cos-outbound.js');
  // owner-confirm: the code only goes out on the owner's own turn, right after they asked or said go. Held for quiet
  // hours or a check-in it would expire before they saw it.
  await sendInterrupt({ source: 'spend-confirm', subject, kind: 'reply', bypass: 'owner-confirm', text });
}

/**
 * Text the owner a fresh code for this spend (the code itself never goes to the model). Call it only on the owner's
 * own turn: they just asked, or just said go. Returns the line for the model.
 */
export async function askSpendCode(a: SpendFields & { id: number }): Promise<string> {
  const i = spendInfo(a);
  if (!i.spend) return '';
  const code = issueCode(subjectOf(a.id), detailOf(i));
  const what = a.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
  try {
    await textOwner(`To approve ${usd(i.cents)} at ${i.service} (${what}), reply ${code}. Good for ${codeMinutes()} minutes. Nothing is bought without it.`, `spend:${a.id}`);
  } catch (err) {
    console.error('[spend-guard] could not text the code:', err instanceof Error ? err.message : err);
    return `${SPEND_LINE}, and the code text didn't go through. Tell the owner it's waiting and nothing was bought.`;
  }
  return `It spends money (${usd(i.cents)} at ${i.service}), so a "go" isn't enough: a confirm code was just texted to the owner. Don't repeat or guess the code. When they reply with it, call confirm_action(id=${a.id}). Nothing was bought.`;
}

/**
 * Whether the owner's own words (`words`, quotes already removed) confirm this spend with its code. Null = confirmed
 * (or not a spend); a string = the refusal. Fails closed on any error.
 */
export function spendCodeRefusal(a: (SpendFields & { id: number }) | undefined | null, words: string): string | null {
  try {
    if (!a) return null;
    const i = spendInfo(a);
    if (!i.spend) return null;
    if (codeConfirmed(subjectOf(a.id), detailOf(i))) return null;
    const c = checkCode(subjectOf(a.id), detailOf(i), words);
    if (c.ok) return null;
    if (c.why === 'wrong') return `${SPEND_LINE}: that number isn't the code. Ask them to check the text.`;
    if (c.why === 'burned') return `${SPEND_LINE}: too many wrong tries, so that code stopped working. Nothing was bought.`;
    if (c.why === 'changed') return `${SPEND_LINE}: the amount or place changed since the code was sent, so it needs a new one.`;
    return SPEND_LINE;
  } catch (err) {
    console.error('[spend-guard] check failed; refusing:', err instanceof Error ? err.message : err);
    return SPEND_LINE;
  }
}

/** The last check before a spend runs: the owner confirmed exactly this amount and service with a code. */
export function spendRefusal(a: (SpendFields & { id: number }) | undefined | null): string | null {
  try {
    if (!a) return null;
    const i = spendInfo(a);
    if (!i.spend) return null;
    return codeConfirmed(subjectOf(a.id), detailOf(i)) ? null : SPEND_LINE;
  } catch (err) {
    console.error('[spend-guard] check failed; refusing:', err instanceof Error ? err.message : err);
    return SPEND_LINE;
  }
}

/** A code for this spend is out and waiting (so a refusal doesn't text another one). */
export function spendCodeWaiting(a: SpendFields & { id: number }): boolean {
  const i = spendInfo(a);
  return i.spend && codeOpen(subjectOf(a.id), detailOf(i));
}

/** The line under a staged spend: the code goes out now on the owner's own turn; otherwise it goes when they say go. */
export async function spendNote(a: SpendFields & { id: number }, ownTurn: boolean): Promise<string> {
  if (!spendInfo(a).spend) return '';
  return ownTurn ? askSpendCode(a) : 'It spends money: when the owner says go, a confirm code is texted to them, and only that code runs it.';
}


// ── A running job that stops at a price ("UberX to the airport, $34. Request it?") ─────────────────────────────────
// The owner's yes to that question spends money just like a staged action does, so it needs a code too. Only the
// question the job itself asked is read; a "no" always goes through.
const JOB_SPEND_WORDS = /\b(request|reserve|book|buy|purchase|order|pay|checkout|check ?out|subscribe|renew|upgrade|tip|place it|confirm (?:the|this) (?:ride|order|booking|purchase))\b/i;
const JOB_NO = /^\s*(no|nope|nah|don'?t|do not|skip|stop|cancel|never ?mind|not now|wait|hold)\b/i;

/** The amount a job's own question asks the owner to spend, or null when it isn't a spend. */
export function jobAskCents(ask: string | null | undefined): number | null {
  const t = String(ask ?? '');
  if (NO_BUY.test(t) || !JOB_SPEND_WORDS.test(t)) return null;
  const a = amountsIn(t);
  return a.length ? Math.max(...a) : null;
}

/**
 * Before the owner's answer reaches a job that stopped at a price: null = let it through (a no, not a spend, or the
 * code checks out); a string = the line for the model (a code was texted, or the number was wrong). Fails closed.
 */
export async function jobSpendGate(jobId: number, ask: string | null | undefined, words: string): Promise<string | null> {
  try {
    const cents = jobAskCents(ask);
    if (cents == null || JOB_NO.test(words)) return null;
    const subject = `job:${jobId}`;
    const detail = String(cents);
    if (codeConfirmed(subject, detail)) return null;
    const c = checkCode(subject, detail, words);
    if (c.ok) return null;
    if (c.why === 'wrong') return `${SPEND_LINE}: that number isn't the code. Ask them to check the text. The job is still waiting.`;
    if (c.why === 'burned') return `${SPEND_LINE}: too many wrong tries, so that code stopped working. Nothing was bought; the job is still waiting.`;
    const code = issueCode(subject, detail);
    const what = String(ask).replace(/\s+/g, ' ').trim().slice(0, 140);
    await textOwner(`To approve ${usd(cents)} (${what}), reply ${code}. Good for ${codeMinutes()} minutes. Nothing is bought without it.`, `spend:job:${jobId}`);
    return `It spends money (${usd(cents)}), so a "yes" isn't enough: a confirm code was just texted to the owner. Don't repeat or guess the code. When they reply with it, call answer_job again with their message. The job is still waiting; nothing was bought.`;
  } catch (err) {
    console.error('[spend-guard] job check failed; refusing:', err instanceof Error ? err.message : err);
    return `${SPEND_LINE}. Nothing was bought; the job is still waiting.`;
  }
}
