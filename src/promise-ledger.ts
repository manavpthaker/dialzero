// The promise ledger. The assistant already files promises the owner makes out loud (Omi) and in
// texts (text loops), and closes one when its task is done or they say "done". This adds:
//   fileSentPromises()   "I'll send you the deck Friday" in mail they sent becomes a promise to that person
//                        (a commitment fact, like the ones Omi files).
//   closeWithEvidence()  a promise closes itself when they later email that person the thing (same
//                        words, or an attachment for a "send"), or text them the same words. Each close
//                        is a hygiene_log row, so `npx tsx scripts/hygiene-revert.ts <run_id>` undoes it.
//   followThrough()      how many promises from two weeks ago they kept: one line in the Monday
//                        morning check-in, with a snapshot so the rate compares week to week.
// Plain code: the sent folder through the email source (src/email), sentence patterns and word
// overlap. No model call. Off unless PROMISE_LEDGER=on (email module, start key `promise-ledger`).

import db, { getMemory, handlesForName, logHygieneAction, saveFact, setMemory } from './db.js';
import { notAPromiseRow, notARealCommitment, sameThing } from './lib/memory-rules.js';
import { isOwnAddress, ownDomains } from './lib/owner-identity.js';
import { localYmd } from './lib/time.js';
import { getTimezone } from './config.js';
import type { EmailSource } from './email/source.js';

const DAY = 86_400_000;

export interface Recipient { name: string; email: string }
export interface SentMail { id: string; date: string; to: Recipient[]; subject: string; body: string; attachment: boolean }

/** PROMISE_LEDGER=on turns the ledger on (filing from sent mail, closing on evidence, the weekly line). */
export function ledgerOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|true|1|yes)$/i.test((env.PROMISE_LEDGER ?? '').trim());
}

// ── Reading what they wrote ──────────────────────────────────────────────────

/** The owner's own words in a reply: everything above the quoted thread. */
export function ownWords(body: string): string {
  const lines = body.split('\n').map((l) => l.replace(/^\s{2}/, ''));
  const out: string[] = [];
  for (const l of lines) {
    if (/^\s*>/.test(l) || /^\s*On .{4,200}wrote:\s*$/.test(l) || /^\s*-{2,}\s*(Original|Forwarded) Message/i.test(l) || /^\s*From:\s.+/.test(l) || /^\s*Sent from my /i.test(l)) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

const PROMISE = /\b(?:i'll|i will|i'm going to|i am going to|let me|i can)\s+(?:also\s+|just\s+|quickly\s+)?(?:send|share|forward|intro(?:duce)?|connect|follow up|get back|circle back|loop|set up|put together|draft|write up|call|email|text|check|look into|pull together)\b/i;
const NOT_PROMISE = /\blet me know\b|\bif you (?:want|need|like)\b.*\?|^\W*(?:can|could|would|will) you\b/i;

/** The sentences where the owner says they'll do something, at most three per email. */
export function promiseSentences(text: string): string[] {
  const sentences = text.replace(/[’]/g, "'").replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return sentences.filter((s) => s.length <= 240 && !s.endsWith('?') && PROMISE.test(s) && !NOT_PROMISE.test(s)).slice(0, 3);
}

/** "Pat Lee <p@example.org>, b@example.com" → each name and address. */
export function recipients(header: string): Recipient[] {
  const out: Recipient[] = [];
  for (const m of header.matchAll(/(?:"?([^",<]*?)"?\s*<([^>\s]+@[^>\s]+)>)|([^\s,<>]+@[^\s,<>]+)/g)) {
    const email = (m[2] ?? m[3] ?? '').toLowerCase();
    const name = (m[1] ?? '').replace(/\s*\(via [^)]*\)\s*$/i, '').trim();
    if (email) out.push({ name, email });
  }
  return out;
}

/** "Send", "share", a deck or a file: a promise an attachment can keep. */
const THING = /\b(send|share|forward|attach\w*|deck|doc|docs|file|files|link|notes|draft|list|packet|proposal|slides|spreadsheet|invoice|form)\b/i;

// ── The sent folder ──────────────────────────────────────────────────────────

export interface LedgerDeps {
  /** The email source (null when email isn't connected). */
  source: () => Promise<EmailSource | null>;
  now: () => number;
}

const realDeps: LedgerDeps = {
  source: async () => (await import('./email/source.js')).getEmailSource(),
  now: () => Date.now(),
};

/** Accounts or recipients whose mail is templated outreach, not the owner's word to one person (PROMISE_SKIP_DOMAINS). */
const skipDomains = () => (process.env.PROMISE_SKIP_DOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/** The owner's sent mail from the last `days`, to someone other than themselves, with their own words only. */
export async function readSent(deps: LedgerDeps, days = 2): Promise<SentMail[]> {
  const source = await deps.source();
  if (!source) return [];
  let list;
  try { list = await source.listRecent({ folder: 'sent', newerThan: `${days}d`, limit: 40 }); } catch { return []; }
  // Which of them carry a file. Gmail answers has:attachment; a source that can't, or flags it itself, says so in flags.
  let withFiles = new Set<string>();
  try { withFiles = new Set((await source.listRecent({ folder: 'sent', newerThan: `${days}d`, query: 'has:attachment', limit: 40 })).map((m) => m.id)); } catch { /* flags only */ }
  let mine = new Set<string>();
  try { mine = new Set([...(await source.ownerEmails())].map((e) => e.toLowerCase())); } catch { /* env only */ }
  const skip = skipDomains();
  const own = ownDomains();
  const out: SentMail[] = [];
  for (const e of list) {
    if (/draft/i.test(e.type)) continue;
    let msg = e;
    if (!msg.body) {
      try { msg = (await source.readThread(e.id)).messages.find((m) => m.id === e.id) ?? e; } catch { continue; }
    }
    // Not to themselves, their own addresses or their own domains (the assistant's recaps to a work inbox).
    const to = recipients(msg.to || e.to).filter((r) => !mine.has(r.email) && !isOwnAddress(r.email) && !own.some((d) => r.email.endsWith(`@${d}`) || r.email.endsWith(`.${d}`)));
    if (!to.length || to.some((r) => skip.some((d) => r.email.endsWith(`@${d}`)))) continue;
    if (skip.some((d) => (msg.fromEmail ?? '').endsWith(`@${d}`))) continue;
    out.push({ id: e.id, date: msg.date || e.date, to, subject: msg.subject || e.subject || '', body: ownWords(msg.body || ''), attachment: withFiles.has(e.id) || /\battach/i.test(e.flags || '') });
  }
  return out;
}

// ── Filing ───────────────────────────────────────────────────────────────────

const counterpartOf = (m: SentMail) => m.to[0].name || m.to[0].email;

/** Each "I'll send…" in the owner's sent mail, filed once as a promise to the first person it went to. */
export function fileSentPromises(mails: SentMail[]): number {
  let filed = 0;
  for (const m of mails) {
    const ref = `email:${m.id}`;
    const already = (db.prepare("SELECT object FROM facts WHERE fact_type = 'commitment' AND source_ref = ?").all(ref) as Array<{ object: string }>).map((r) => r.object);
    for (const s of promiseSentences(m.body)) {
      const who = counterpartOf(m);
      if (already.some((a) => a === s || sameThing(a, s, 0.6, true))) continue;
      if (notARealCommitment({ counterpart: who, text: s })) continue;
      // Not sensitive: it was said to that person in their own mail, and belongs on their page.
      saveFact({ subject: who, predicate: 'promised', object: s, fact_type: 'commitment', source: 'email', source_ref: ref, confidence: 0.7 });
      already.push(s);
      filed++;
    }
  }
  return filed;
}

// ── Closing on evidence ──────────────────────────────────────────────────────

interface OpenPromise { id: number; subject: string; object: string; created_at: string; source_ref: string | null; active: number; completed_at: string | null }
const sqlMs = (s: string) => Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`) || 0;

function openPromises(nowMs: number): OpenPromise[] {
  const since = new Date(nowMs - 21 * DAY).toISOString();
  return (db.prepare(`SELECT id, subject, predicate, object, created_at, source_ref, active, completed_at FROM facts
      WHERE fact_type = 'commitment' AND active = 1 AND completed_at IS NULL AND datetime(created_at) >= datetime(?)`)
    .all(since) as Array<OpenPromise & { predicate: string }>).filter((p) => !notAPromiseRow(p));
}

/** The owner's own texts to these numbers since then (never privacy-scoped or group threads). */
function textsTo(phones: string[], sinceIso: string): Array<{ text: string; ts: string }> {
  const ors: string[] = [], args: string[] = [];
  for (const p of phones) { const d = p.replace(/\D/g, '').slice(-10); if (d.length === 10) { ors.push('chat_id LIKE ?'); args.push(`%${d}`); } }
  if (!ors.length) return [];
  try {
    return db.prepare(`SELECT text, ts FROM imessage_log WHERE direction = 'out' AND privacy_scope IS NULL AND text IS NOT NULL
        AND chat_id NOT LIKE '%;+;%' AND chat_id NOT LIKE 'GROUP_%' AND ts >= ? AND (${ors.join(' OR ')}) ORDER BY ts`).all(sinceIso, ...args) as Array<{ text: string; ts: string }>;
  } catch { return []; }
}

/** Why this mail keeps this promise, or null. */
export function keptBy(p: { subject: string; object: string; source_ref: string | null; created_at: string }, m: SentMail, emails: string[]): string | null {
  if (p.source_ref === `email:${m.id}`) return null;
  if (Date.parse(m.date) <= sqlMs(p.created_at)) return null;
  const first = p.subject.trim().toLowerCase().split(/\s+/)[0];
  const toThem = m.to.some((r) => emails.includes(r.email) || r.email === p.subject.trim().toLowerCase() || (!emails.length && first.length > 2 && r.name.toLowerCase().split(/\s+/)[0] === first));
  if (!toThem) return null;
  if (sameThing(p.object, `${m.subject} ${m.body}`, 0.4)) return `emailed ${m.to[0].name || m.to[0].email}: ${m.subject}`;
  if (m.attachment && THING.test(p.object) && sameThing(p.object, m.subject, 0.3, true)) return `sent ${m.to[0].name || m.to[0].email} an attachment: ${m.subject}`;
  if (m.attachment && THING.test(p.object) && /\b(attach\w*|here(?:'s| is| are)|enclosed)\b/i.test(m.body)) return `sent ${m.to[0].name || m.to[0].email} an attachment: ${m.subject}`;
  return null;
}

/** Close open promises the owner's later mail or texts show they kept. Returns what closed. */
export function closeWithEvidence(mails: SentMail[], nowMs: number, runId = `promise-kept_${new Date(nowMs).toISOString().slice(0, 10)}`): Array<{ factId: number; why: string }> {
  const closed: Array<{ factId: number; why: string }> = [];
  for (const p of openPromises(nowMs)) {
    const h = p.subject.includes('@') ? { phones: [], emails: [p.subject.trim().toLowerCase()] } : handlesForName(p.subject);
    const emails = h.emails.map((e) => e.toLowerCase());
    let why: string | null = null;
    for (const m of mails) { why = keptBy(p, m, emails); if (why) break; }
    if (!why) {
      const since = new Date(sqlMs(p.created_at)).toISOString();
      const t = textsTo(h.phones, since).find((x) => sameThing(p.object, x.text, 0.4));
      if (t) why = `texted ${p.subject} ${t.ts.slice(0, 10)}`;
    }
    if (!why) continue;
    logHygieneAction({ runId, action: 'commitment_kept', factId: p.id, before: { active: p.active, completed_at: p.completed_at, source_ref: p.source_ref }, after: { active: 0, completed: true }, rationale: why });
    db.prepare(`UPDATE facts SET active = 0, completed_at = datetime('now'), source_ref = COALESCE(source_ref || '; ', '') || ? WHERE id = ?`).run(`kept: ${why}`, p.id);
    closed.push({ factId: p.id, why });
  }
  return closed;
}

// ── Follow-through ───────────────────────────────────────────────────────────

export interface FollowThrough { kept: number; total: number; from: string; to: string }

/**
 * Promises made between 17 and 3 days ago (three days to act on one): how many the owner kept.
 * Counted: their promises in memory (not other people's, not small talk, not ones retired as noise) and
 * the "you told X…" text loops. Kept = closed done; missed = still open. A text loop they dismissed counts
 * as neither.
 */
export function followThrough(nowMs: number): FollowThrough {
  const fromMs = nowMs - 17 * DAY, toMs = nowMs - 3 * DAY;
  const from = new Date(fromMs).toISOString(), to = new Date(toMs).toISOString();
  const rows = db.prepare(`SELECT subject, predicate, object, active, completed_at FROM facts WHERE fact_type = 'commitment'
      AND datetime(created_at) >= datetime(?) AND datetime(created_at) < datetime(?)`).all(from, to) as Array<{ subject: string; predicate: string; object: string; active: number; completed_at: string | null }>;
  let kept = 0, total = 0;
  for (const r of rows) {
    if (notAPromiseRow(r) || notARealCommitment({ counterpart: r.subject, text: r.object })) continue;
    if (!r.active && !r.completed_at) continue; // retired as noise or cancelled
    total++;
    if (r.completed_at) kept++;
  }
  let loops: Array<{ status: string }> = [];
  try {
    loops = db.prepare(`SELECT status FROM jobs WHERE kind = 'text_loop' AND ref LIKE '%:i_promised:%'
        AND datetime(created_at) >= datetime(?) AND datetime(created_at) < datetime(?)`).all(from, to) as Array<{ status: string }>;
  } catch { /* no jobs table yet */ }
  for (const l of loops) {
    if (l.status === 'stopped') continue;
    total++;
    if (l.status === 'done') kept++;
  }
  const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { timeZone: getTimezone(), month: 'short', day: 'numeric' });
  return { kept, total, from: day(fromMs), to: day(toMs) };
}

const GROUP = 'promise-ledger';
const SNAP = (day: string) => `follow_through:${day}`;
const pct = (f: { kept: number; total: number }) => Math.round((100 * f.kept) / Math.max(1, f.total));

/** "Promises kept: 6 of 9 (67%) from Nov 1 to Nov 14, up from 50% last week." or '' with fewer than three. */
export function followThroughLine(nowMs: number): string {
  const f = followThrough(nowMs);
  if (f.total < 3) return '';
  let trend = '';
  const prev = [7, 8, 9, 10, 11, 12, 13].map((d) => getMemory(GROUP, SNAP(localYmd(new Date(nowMs - d * DAY))))).find(Boolean);
  if (prev) {
    try {
      const p = JSON.parse(prev) as FollowThrough;
      if (p.total >= 3) { const a = pct(f), b = pct(p); trend = a === b ? ', same as last week' : `, ${a > b ? 'up' : 'down'} from ${b}% last week`; }
    } catch { /* old snapshot */ }
  }
  return `Promises kept: ${f.kept} of ${f.total} (${pct(f)}%) from ${f.from} to ${f.to}${trend}.`;
}

/** Keep this week's number so next week can compare. */
export function snapshotFollowThrough(nowMs: number): FollowThrough {
  const f = followThrough(nowMs);
  setMemory(GROUP, SNAP(localYmd(new Date(nowMs))), JSON.stringify(f));
  return f;
}

type Stage = (source: string, line: string, opts: { subject?: string }) => void;

/** Monday morning: the follow-through line into the morning check-in (worked out before today's snapshot). */
export async function stageWeeklyLine(nowMs = Date.now(), stage?: Stage): Promise<string> {
  const line = followThroughLine(nowMs);
  snapshotFollowThrough(nowMs);
  if (!line) return '';
  const put = stage ?? (await import('./cos-outbound.js')).stageAmbient;
  put(GROUP, `🤝 ${line}`, { subject: `promise-ledger:${localYmd(new Date(nowMs))}` });
  return line;
}

// ── Running ──────────────────────────────────────────────────────────────────

export async function runPromiseLedger(deps: LedgerDeps = realDeps): Promise<{ read: number; filed: number; kept: number }> {
  const mails = await readSent(deps, 2);
  const filed = fileSentPromises(mails);
  const kept = closeWithEvidence(mails, deps.now()).length;
  return { read: mails.length, filed, kept };
}

let registered = false;
/** Start key `promise-ledger` (email module): every two hours from 8 to 10 PM, and the Monday line before the morning check-in. */
export function startPromiseLedger(): void {
  if (registered) return;
  if (!ledgerOn()) { console.log('[promise-ledger] off (PROMISE_LEDGER=on turns it on)'); return; }
  registered = true;
  void import('./lib/cron.js').then(({ scheduleCron }) => {
    scheduleCron(process.env.PROMISE_LEDGER_CRON || '20 8-22/2 * * *', () => {
      void runPromiseLedger().then((r) => { if (r.filed || r.kept) console.log(`[promise-ledger] ${r.read} sent read, ${r.filed} promises filed, ${r.kept} kept`); })
        .catch((err) => console.warn('[promise-ledger] failed:', err instanceof Error ? err.message : err));
    });
    scheduleCron(process.env.PROMISE_LEDGER_LINE_CRON || '10 8 * * 1', () => {
      void stageWeeklyLine().catch((err) => console.warn('[promise-ledger] weekly line failed:', err instanceof Error ? err.message : err));
    });
  }).catch((err) => console.warn('[promise-ledger] schedule failed:', err instanceof Error ? err.message : err));
}
