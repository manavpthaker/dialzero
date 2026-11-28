// Mail settles a task only with matching evidence. The email watcher (scripts/inbox-signal-daemon.ts) sees each new
// email; an open task whose company the sender is (by the words in the task's title, no model) is checked against
// the email's subject and preview:
//   - the gist says it happened (paid, received, confirmed, submitted, approved...) and nothing says it didn't
//     (still, not, due, reminder, failed, declined, past due, scheduled, pending...);
//   - the sender is the task's company, or a payment middleman (a payment processor) whose email names it;
//   - the amounts agree when both have one.
// INBOX_DONE=off (default: nothing new reaches the check-in until the owner turns it on) | log | on. log: nothing closes; one line waits for the next check-in, once per task: "Looks done:
// <gist> (<sender>)", and the owner's "mark it done" (the mark_looks_done tool) closes the task as theirs. on: it closes
// through src/items/close.ts as a rule's decision (never the owner's), the email as its evidence, when the evidence
// holds and exactly one task matches; anything less sure still gets the Looks done line.
import db, { getMemory, setMemory, deleteMemory, getTaskById, OPEN_TASK_STATUS } from './db.js';
import { stageAmbient } from './cos-outbound.js';
import { isOwnAddress } from './lib/owner-identity.js';
import { applyCommand } from './items/apply.js';
import { closeRef } from './items/close.js';
import { itemsOn } from './items/follow-hook.js';
import { taskStillOpenSql } from './items/open-work.js';

export type InboxDoneMode = 'off' | 'log' | 'on';
export const inboxDoneMode = (): InboxDoneMode => { const v = (process.env.INBOX_DONE ?? '').trim().toLowerCase(); return v === 'on' ? 'on' : v === 'log' ? 'log' : 'off'; };
export const SOURCE = 'inbox-done';

export interface Sender { name: string; address: string }
export interface DoneJudgement { verdict: 'close' | 'suggest' | 'skip'; why: string }

/** Words that say it did NOT happen (or hasn't yet). Any one of them and the email closes nothing. */
const NOT_DONE = /\b(still|not|no|never|unpaid|overdue|past[- ]due|due|reminders?|remind(?:s|ing)?|fail(?:ed|s|ing|ure)?|declined?|denied|rejected|returned|insufficient|pending|scheduled|upcoming|will be|needs?|needed|required|missed|unable|couldn'?t|cannot|can'?t|overdrawn|unrelated)\b/i;
/** Words that say it's unsure: worth the owner's look, never a close. */
const UNSURE = /\b(check|likely|maybe|probably|possibly|unclear|unconfirmed|seems|appears|might)\b/i;
/** Words that say it happened. */
const DONE = /\b(paid|payment (?:was )?received|received|confirmed|confirmation|completed?|submitted|accepted|approved|resolved|done|delivered|shipped|picked up|booked|processed|posted|cleared|successful(?:ly)?|thank you for your payment|refunded|receipt)\b/i;

/** Words that name no one: a payment task's frame, mail's boilerplate, company suffixes. */
const GENERIC = new Set(('fix pay payment payments paid submit send find call order get make set the and for with from to of a an my your their our this that ' +
  'business ads card cards ending bank banking credit debit account accounts plan plans monthly bill bills billing invoice statement balance autopay auto ' +
  'inc llc pbc ltd corp co company group services service financial finance support team noreply reply do not no mail email emails info ' +
  'notifications notification alerts alert customer care school record records task new online www com net org us').split(/\s+/));
/** Payment middlemen: they speak for the merchant when their email names it. Processors only, never a bank. */
export const MIDDLEMEN = ['affirm', 'paypal', 'klarna', 'afterpay', 'sezzle', 'zelle', 'venmo', 'stripe', 'square', 'squareup', 'braintree', 'shopify', 'paddle'];
/** One company, many names: a task's merchant and the domain its mail comes from. */
const ALIASES: Array<[RegExp, string[]]> = [
  [/\bamazon\b|\bprime\b/i, ['amazon']],
  [/\bmeta\b|\bfacebook\b|\binstagram\b/i, ['meta', 'facebook']],
  [/\byoutube\b|\bgoogle\b/i, ['google', 'youtube']],
];

const words = (text: string) => text.toLowerCase().replace(/['’]s\b/g, '').split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w));
const aliasesOf = (text: string) => ALIASES.filter(([re]) => re.test(text)).flatMap(([, a]) => a);
/** The names in a task's title a company could go by: its capitalised words past the first, and their aliases
 *  ("Fix payment: Example Gutters $120" → example, gutters). None for "Find a plumber". */
export function taskNames(title: string): string[] {
  const proper = title.replace(/\$\s?[\d,.]+/g, ' ').split(/\s+/).slice(1).filter((w) => /^[("']?[A-Z0-9][A-Za-z0-9&.'’-]*/.test(w) && !/^\d+$/.test(w.replace(/\W/g, ''))).join(' ');
  return [...new Set([...words(proper), ...aliasesOf(title)])];
}
/** The sender's names: its display name's words, its domain's label ("billing@examplegutters.test" → examplegutters), aliases. */
export function senderNames(s: Sender): string[] {
  const domain = s.address.split('@')[1] ?? '';
  const labels = domain.toLowerCase().split('.').slice(0, -1).filter((l) => !/^(mail|email|e|em|info|news|notify|notifications|alerts|reply|noreply|accounts?|billing|service|www)$/.test(l));
  const label = labels.at(-1) ?? '';
  return [...new Set([...words(s.name), ...(label ? [label] : []), ...aliasesOf(`${s.name} ${domain.replace(/\./g, ' ')}`)])];
}

/** The task's company sent it, or a middleman whose email names it. Null: the task names no company to check. */
export function sameCompany(taskTitle: string, sender: Sender, gist: string): { ok: boolean; how: string } | null {
  const task = taskNames(taskTitle);
  if (!task.length) return null;
  const from = senderNames(sender);
  const hit = task.find((t) => from.some((f) => f === t || (t.length >= 4 && f.length >= 4 && (f.includes(t) || t.includes(f)))));
  if (hit) return { ok: true, how: `the sender is ${hit}` };
  const middle = from.find((f) => MIDDLEMEN.includes(f));
  const g = ` ${words(gist).join(' ')} ${aliasesOf(gist).join(' ')} `;
  const named = task.find((t) => !MIDDLEMEN.includes(t) && g.includes(` ${t} `));
  if (middle && named) return { ok: true, how: `${middle} names ${named}` };
  return { ok: false, how: `the sender (${from.join(', ') || sender.address || 'unknown'}) isn't ${task.slice(0, 3).join(' / ')}` };
}

export function amountsIn(text: string): number[] {
  return [...text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?/g)].map((m) => Number(m[1].replace(/,/g, '')) + (m[2] ? Number(m[2]) / 100 : 0)).filter((n) => n > 0);
}
/** Both have an amount and none agree: a different bill. */
export function amountsDisagree(taskTitle: string, gist: string): boolean {
  const a = amountsIn(taskTitle), b = amountsIn(gist);
  return a.length > 0 && b.length > 0 && !a.some((x) => b.some((y) => Math.abs(x - y) < 0.01));
}

/** Does this email show the task done? close: yes; suggest: it looks done, the owner should check; skip: no. */
export function judgeDone(taskTitle: string, sender: Sender, gist: string): DoneJudgement {
  const g = gist.trim();
  if (!g) return { verdict: 'skip', why: 'the email gives no evidence' };
  const not = g.match(NOT_DONE)?.[0];
  if (not) return { verdict: 'skip', why: `the email says "${not}"` };
  if (!DONE.test(g)) return { verdict: 'skip', why: "the email doesn't say it happened" };
  if (amountsDisagree(taskTitle, g)) return { verdict: 'skip', why: `the amounts differ (${amountsIn(taskTitle).join(', ')} vs ${amountsIn(g).join(', ')})` };
  const co = sameCompany(taskTitle, sender, g);
  if (co && !co.ok) return { verdict: 'skip', why: co.how };
  const unsure = g.match(UNSURE)?.[0];
  if (unsure) return { verdict: 'suggest', why: `the email is unsure ("${unsure}")` };
  if (!co) return { verdict: 'suggest', why: 'the task names no company to check the sender against' };
  return { verdict: 'close', why: co.how };
}

// ── The suggestion, and the owner's "mark it done" ───────────────────────────

const GROUP = 'inbox-done';
export interface LooksDone { task: number; title: string; gist: string; sender: string; email: string | null; date: string | null; at: string; why: string }
const itemsOfTask = (taskId: number) => { try { return (db.prepare('SELECT id FROM items WHERE legacy_ref = ?').all(`task:${taskId}`) as Array<{ id: string }>).map((r) => r.id); } catch { return []; } };

/** The owner reopened it after the email came: their decision stands; the email closes and suggests nothing. */
export function reopenedSince(taskId: number, emailDate: string | null): boolean {
  const ids = itemsOfTask(taskId);
  if (!ids.length) return false;
  let at: string | null = null;
  try { at = (db.prepare(`SELECT MAX(at) AS at FROM item_events WHERE type = 'reopened' AND item_id IN (${ids.map(() => '?').join(',')})`).get(...ids) as { at: string | null }).at; } catch { at = null; }
  if (!at) return false;
  const e = Date.parse(emailDate ?? '');
  return !Number.isFinite(e) || e <= Date.parse(at);
}

export const looksDoneLine = (l: Pick<LooksDone, 'gist' | 'sender'>) => `Looks done: ${l.gist} (${l.sender})`;
const cut = (x: string, n: number) => (x.length > n ? `${x.slice(0, Math.max(0, n - 1)).trimEnd()}\u2026` : x);
/** The check-in's one line (it keeps 200 characters): the gist shortened so the task and "mark it done" always fit. */
export function checkInLine(l: Pick<LooksDone, 'gist' | 'sender' | 'title'>): string {
  const tail = ` (${cut(l.sender, 40)}). Say "mark it done" to close "${cut(l.title, 60)}".`;
  return `Looks done: ${cut(l.gist, Math.max(20, 196 - 'Looks done: '.length - tail.length))}${tail}`;
}
/** Once per task: the line for the next check-in, the email on the task's item as evidence, and the record kept. */
export function suggestDone(taskId: number, s: Omit<LooksDone, 'task' | 'at' | 'title'>, at = new Date().toISOString()): LooksDone | null {
  if (getMemory(GROUP, `looks:${taskId}`)) return null;
  const t = getTaskById(taskId);
  if (!t) return null;
  const rec: LooksDone = { task: taskId, title: t.title, ...s, gist: s.gist.replace(/\s+/g, ' ').trim().slice(0, 140), at };
  setMemory(GROUP, `looks:${taskId}`, JSON.stringify(rec));
  stageAmbient(GROUP, checkInLine(rec), { subject: `looks-done:task:${taskId}` });
  if (rec.email) for (const item of itemsOfTask(taskId)) {
    applyCommand({ type: 'add_evidence', item, ref: rec.email, role: 'update', by: 'rule', reason: looksDoneLine(rec).slice(0, 300), source: SOURCE, sourceKey: `looks:${item}:${rec.email}`, at });
  }
  return rec;
}

/** The suggestion on a task that's still open, or null. */
export function looksDone(taskId: number): LooksDone | null {
  const raw = getMemory(GROUP, `looks:${taskId}`);
  if (!raw) return null;
  try {
    const t = getTaskById(taskId);
    if (!t || !OPEN_TASK_STATUS.includes(t.status)) return null;
    return JSON.parse(raw) as LooksDone;
  } catch { return null; }
}
export const clearLooksDone = (taskId: number) => deleteMemory(GROUP, `looks:${taskId}`);
/** Every open task with a Looks done line, newest first. */
export function openLooksDone(): LooksDone[] {
  const rows = db.prepare("SELECT key FROM memory WHERE group_id = ? AND key LIKE 'looks:%'").all(GROUP) as Array<{ key: string }>;
  return rows.map((r) => looksDone(Number(r.key.slice(6)))).filter((x): x is LooksDone => !!x).sort((a, b) => b.at.localeCompare(a.at));
}

/** The owner's "mark it done" on a Looks done line: closed through close.ts as theirs, with the email in its notes. */
export function markLooksDone(taskId: number): { ok: boolean; line: string } {
  const t = getTaskById(taskId);
  if (!t) return { ok: false, line: 'No such task.' };
  const l = looksDone(taskId);
  if (!OPEN_TASK_STATUS.includes(t.status)) { clearLooksDone(taskId); return { ok: false, line: `Already ${t.status}.` }; }
  const why = l ? `the owner marked it done from the email (${l.sender}: ${l.gist})` : 'the owner marked it done';
  closeRef(`task:${taskId}`, 'done', { by: 'owner', source: 'owner-text', ownWords: true, reason: why.slice(0, 300) }, l?.email ? { evidence: l.email } : {});
  clearLooksDone(taskId);
  return { ok: true, line: `Done: ${t.title}` };
}

/** "mark it done": the one open Looks done line, or the one the owner's words name. */
export function markLooksDoneByText(which: string): string {
  const open = openLooksDone();
  if (!open.length) return 'Nothing is marked "Looks done". If they mean a task, use complete_task.';
  const want = which.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const scored = want.length ? open.map((l) => ({ l, n: `${l.title} ${l.gist} ${l.sender}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => want.some((x) => w.startsWith(x))).length })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n) : open.map((l) => ({ l, n: 1 }));
  if (!scored.length) return `None matches. Open: ${open.slice(0, 4).map((l) => l.title).join(' or ')}.`;
  if (scored.length > 1 && scored[0].n === scored[1].n) return `Ask which one: ${scored.slice(0, 4).map((x) => x.l.title).join(' or ')}?`;
  const r = markLooksDone(scored[0].l.task);
  return r.ok ? `${r.line}. Tell them in one line (they can say "undo that" within a week).` : r.line;
}

// ── New mail in ──────────────────────────────────────────────────────────────

export interface Mail { id: string; from: string; fromEmail: string | null; subject: string; snippet: string; date: string }
export interface SettleResult { mode: InboxDoneMode; checked: number; matched: number; closed: number; suggested: number; lines: string[] }
const nameOf = (from: string) => from.replace(/\s*<[^>]*>?/g, '').replace(/"/g, '').trim();

/** Each new email against the owner's open tasks. Reads mail only through what the daemon already listed. */
export function settleFromMail(mails: Mail[], o: { log?: (s: string) => void } = {}): SettleResult {
  const mode = inboxDoneMode();
  const out: SettleResult = { mode, checked: 0, matched: 0, closed: 0, suggested: 0, lines: [] };
  if (mode === 'off' || !mails.length) return out;
  const tasks = db.prepare(`SELECT id, title FROM tasks WHERE status IN (${OPEN_TASK_STATUS.map(() => '?').join(',')}) AND ${taskStillOpenSql()}`).all(...OPEN_TASK_STATUS) as Array<{ id: number; title: string }>;
  const named = tasks.map((t) => ({ ...t, names: taskNames(t.title) })).filter((t) => t.names.length);
  if (!named.length) return out;
  for (const m of mails) {
    if (!m.fromEmail || isOwnAddress(m.fromEmail)) continue;
    out.checked++;
    const sender: Sender = { name: nameOf(m.from), address: m.fromEmail };
    const gist = [m.subject, m.snippet].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim().slice(0, 400);
    const hits = named.filter((t) => sameCompany(t.title, sender, gist)?.ok);
    if (!hits.length) continue;
    out.matched += hits.length;
    for (const t of hits) {
      if (reopenedSince(t.id, m.date)) continue;
      const j = judgeDone(t.title, sender, gist);
      if (j.verdict === 'skip') continue;
      const ref = `mail:${m.id}`;
      const shown = sender.name || sender.address;
      if (mode === 'on' && j.verdict === 'close' && hits.length === 1) {
        const r = closeRef(`task:${t.id}`, 'done', { by: 'rule', source: SOURCE, reason: `Done per email from ${shown}: ${gist}`.slice(0, 300) }, { evidence: ref });
        if (r.changed) { out.closed++; out.lines.push(`Done per email: ${t.title} (${shown})`); o.log?.(`[inbox-done] closed task:${t.id} (${j.why})`); }
        continue;
      }
      if (suggestDone(t.id, { gist, sender: shown, email: ref, date: m.date, why: j.why })) { out.suggested++; o.log?.(`[inbox-done] looks done: task:${t.id} (${j.why})`); }
    }
  }
  if (out.closed && itemsOn()) o.log?.(`[inbox-done] ${out.closed} closed by email`);
  return out;
}
