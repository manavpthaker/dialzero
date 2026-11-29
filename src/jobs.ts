// The job tracker: one list of everything the bot is doing or watching for the
// owner, in plain words, so nothing they asked for goes quiet.
//
// Engines keep their own ledgers (actions for website jobs and bookings, the
// errands table for calls). A job row is the owner-facing record on top: a
// title, a one-line progress, and "waiting on you" (a login, a texted code, a
// decision) so a job pauses for them instead of dying. Errands are read straight
// from their own table, so their runner needs no hooks.
//
// Engines register how to resume and stop their kind (registerJobKind); the
// tools in tools/jobs.ts (whats_going_on, stop_job, answer_job) work across all.

import { beat, isLive, workRefs } from './lib/heartbeat.js';
import {
  insertJob, getJob, getJobByRef, patchJob, addJournal, getJournal, listRecentJobRows, getMemory, setMemory,
  type JobRow, type ErrandRow,
} from './db.js';
import { getTimezone } from './config.js';
import type { RowWho } from './items/follow-hook.js';
import { stillWanted, withTasks, CLOSED_NOTE } from './items/actor-guard.js';
import { nativeOpenItems, openErrandRows, openJobRows } from './items/open-work.js';
import type { ItemRow } from './items/store.js';

export type WaitNeed = 'login' | 'code' | 'link' | 'decision' | 'info';
export type ItemStatus = 'waiting_on_you' | 'working' | 'watching';

const CODE_TTL_MS = 10 * 60_000;
/** "I didn't get a code" / "resend it": news for the job, not a code to type. */
const NO_CODE = /\b(didn[’']?t|did not|never|haven[’']?t|have not|no|not)\b.{0,30}\b(get|got|gotten|receive|received|come|came|arrive|arrived|see|seeing|code|email|text|link)\b|\bresend\b|\bsend (it )?again\b/i;

// ── Engine hooks ─────────────────────────────────────────────────────────────

interface KindHooks {
  /** Pick the job back up after the owner answered. */
  resume?: (job: JobRow) => void;
  /** An answer the kind handles itself (it closes the job, or hands the next step to the assistant): the line for the
   * assistant, or null to store the answer and resume as usual. */
  answer?: (job: JobRow, answer: string) => Promise<string | null> | string | null;
  /** Stop it now. Returns one plain line for the owner. */
  stop?: (job: JobRow) => Promise<string> | string;
  /** The owner changed what they want mid-way ("make it 7:30"). Returns one plain line. */
  change?: (job: JobRow, change: string) => Promise<string> | string;
}
const hooks: Record<string, KindHooks> = {};
export function registerJobKind(kind: string, h: KindHooks): void { hooks[kind] = { ...hooks[kind], ...h }; }
/** Pick a job back up through its kind (an undo of a stop). */
export function resumeJobKind(id: number): void { resumeSoon(id, 'resume'); }
/**
 * Pick a job back up through its kind, shortly. Just before it does, the actor guard asks whether its item is still
 * wanted: a closed one stops the job instead, with the note. False when its kind has no resume.
 */
function resumeSoon(id: number, what: string): boolean {
  const j = getJob(id);
  const resume = j ? hooks[j.kind]?.resume : undefined;
  if (!j || !resume) return false;
  setTimeout(() => {
    const now = getJob(id);
    if (!now) return;
    // (A row that already finished in the meantime is its kind's to handle, as before.)
    if (['working', 'waiting_on_you', 'watching'].includes(now.status) && !stillWanted(withTasks([`job:${id}`]), 'job', `${what}: ${now.title}`).go) {
      finishJob(id, 'stopped', CLOSED_NOTE);
      return;
    }
    resume(now);
  }, 200);
  return true;
}
/** Stop a job through its engine (a running website job is aborted), then close its row. Returns the engine's line. */
export async function stopJobById(id: number, why: string): Promise<string | null> {
  const job = getJob(id);
  if (!job || !['working', 'waiting_on_you', 'watching'].includes(job.status)) return null;
  const stop = hooks[job.kind]?.stop;
  const said = stop ? await stop(job) : '';
  if (['working', 'waiting_on_you', 'watching'].includes(getJob(id)?.status ?? '')) finishJob(id, 'stopped', why);
  return said || `Stopped: ${job.title.replace(/\.$/, '')}.`;
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

export function openJob(kind: string, title: string, ref?: string, opts: { status?: string; next_check_at?: string | null; check_spec?: unknown; parent_id?: number } = {}): number {
  if (ref) {
    const existing = getJobByRef(ref);
    if (existing && ['working', 'waiting_on_you', 'watching'].includes(existing.status)) return existing.id;
  }
  const id = insertJob({
    title: title.trim().replace(/\s+/g, ' ').slice(0, 160),
    kind, ref: ref ?? null, status: opts.status ?? 'working',
    next_check_at: opts.next_check_at ?? null,
    check_spec: opts.check_spec == null ? null : JSON.stringify(opts.check_spec),
    parent_id: opts.parent_id ?? null,
  });
  journal(id, 'start', title);
  return id;
}

/** One line in the job's journal (never throws: the journal must not break a job). */
export function journal(id: number, type: string, detail?: string | null): void {
  try { addJournal(id, type, detail ?? null); } catch (err) { console.warn('[jobs] journal write failed:', err instanceof Error ? err.message : err); }
}

/** The job's recent history, oldest first, as plain lines in local time. */
export function journalLines(id: number, limit = 12): string[] {
  return getJournal(id, limit).reverse().map((r) => {
    const t = new Date(`${r.at.replace(' ', 'T')}Z`).toLocaleString('en-US', { timeZone: getTimezone(), weekday: 'short', hour: 'numeric', minute: '2-digit' });
    return `${t} ${r.type}: ${(r.detail ?? '').replace(/\s+/g, ' ').slice(0, 220)}`;
  });
}

export function setJobProgress(id: number, line: string): void {
  patchJob(id, { progress: line.trim().slice(0, 240) });
  journal(id, 'update', line);
}

/** The job needs the owner: a login, a code, a decision. It waits, it doesn't fail. */
export function waitOnOwner(id: number, need: WaitNeed, ask: string, codeHost?: string | null): void {
  patchJob(id, { status: 'waiting_on_you', waiting_for: need, ask: ask.trim(), answer: null, answered_at: null, code_host: codeHost ?? null });
  journal(id, 'ask', `(${need}) ${ask}`);
}

export function finishJob(id: number, status: 'done' | 'failed' | 'stopped', outcome: string, who?: RowWho): void {
  // Its item closes with it (db.ts tells src/items/close.ts).
  patchJob(id, { status, outcome: outcome.trim().slice(0, 400), waiting_for: null, ask: null, answer: null, finished_at: new Date().toISOString() }, who ? { who } : undefined);
  journal(id, status, outcome);
}

/**
 * The texted code for a job, once: cleared on read, and only within 10 minutes
 * of the owner sending it (codes expire fast; an old one is worse than none).
 */
export function takeCode(jobId: number): string | null {
  const j = getJob(jobId);
  if (!j?.answer || j.waiting_for !== 'code' || !j.answered_at) return null;
  patchJob(jobId, { answer: null });
  if (Date.now() - Date.parse(j.answered_at) > CODE_TTL_MS) return null;
  return j.answer;
}

/** The emailed sign-in link for a job, once, within 10 minutes (opened by open_sign_in_link). */
export function takeLink(jobId: number): string | null {
  const j = getJob(jobId);
  if (!j?.answer || j.waiting_for !== 'link' || !j.answered_at) return null;
  patchJob(jobId, { answer: null });
  if (Date.now() - Date.parse(j.answered_at) > CODE_TTL_MS) return null;
  return j.answer;
}

/** A non-code answer for the next run's prompt, once. */
export function takeAnswer(jobId: number): { ask: string; answer: string; need: string } | null {
  const j = getJob(jobId);
  if (!j?.answer || j.waiting_for === 'code' || j.waiting_for === 'link') return null;
  patchJob(jobId, { answer: null });
  return { ask: j.ask ?? '', answer: j.answer, need: j.waiting_for ?? 'info' };
}

/** The code typed in a reply: the longest run of 4-8 digits, else a 6-8 char token. */
export function extractCode(text: string): string | null {
  const digits = text.replace(/(\d)[\s-](?=\d)/g, '$1').match(/\b\d{4,8}\b/g);
  if (digits?.length) return digits.sort((a, b) => b.length - a.length)[0];
  const tok = text.match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,8}\b/);
  return tok ? tok[0] : null;
}

// ── One list across engines ──────────────────────────────────────────────────

export interface OpenItem {
  key: string;            // job:N | errand:N | item:<id> (an item with no old row)
  title: string;
  status: ItemStatus;
  line: string;           // plain words, no numbers or ids
  ask?: string;
  since: string;
  /** An item with no old row: its kind (alert, reply_owed, source_ask…). */
  kind?: string;
}

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h}h ago` : `${Math.round(h / 24)} days ago`;
}

function jobItem(j: JobRow): OpenItem {
  const status = j.status as ItemStatus;
  const line = status === 'waiting_on_you'
    ? `${j.title} Waiting on you: ${j.ask ?? 'your answer'} (asked ${ago(j.updated_at)})`
    : status === 'watching'
      ? `${j.title}${j.progress ? ` ${j.progress}` : ''}`
      : `${j.title}${j.progress ? ` Last: ${j.progress}` : ' Working on it.'}`;
  return { key: `job:${j.id}`, title: j.title, status, line, ask: j.ask ?? undefined, since: j.updated_at };
}

function errandItem(r: ErrandRow): OpenItem {
  let goal = r.goal;
  try { goal = (JSON.parse(r.envelope_json) as { goal?: string }).goal ?? r.goal; } catch { /* keep goal */ }
  const title = goal.charAt(0).toUpperCase() + goal.slice(1);
  if (r.status === 'waiting') {
    return { key: `errand:${r.id}`, title, status: 'waiting_on_you', line: `${title}: waiting on you: ${r.outcome ?? 'your answer'}`, ask: r.outcome ?? undefined, since: r.updated_at };
  }
  const calls = r.calls_made ? `${r.calls_made} call${r.calls_made === 1 ? '' : 's'} so far` : 'calling soon';
  const detail = errandLine ? errandLine(r) : `${r.call_state ? 'on a call now' : calls}.`;
  return { key: `errand:${r.id}`, title, status: 'working', line: `${title}: ${detail}`, since: r.updated_at };
}

// errands.ts fills this in (what the calls ran into + the real next call time, in the owner's timezone);
// a setter instead of an import keeps jobs.ts out of the errands import graph.
let errandLine: ((r: ErrandRow) => string) | null = null;
export function setErrandLine(fn: (r: ErrandRow) => string): void { errandLine = fn; }

/** A practice or test call (the canary, the practice line, owner test calls): never texts the owner, never in their list. */
export function isSilentErrand(r: { envelope_json: string }): boolean {
  try { return (JSON.parse(r.envelope_json) as { silent?: boolean }).silent === true; } catch { return false; }
}

// Items with no old row (a reply owed, a check only the owner can fix, a "stop making these?" question) say their own
// line; their kinds register how they read, answer and stop (src/items/*). Default: the title, and stop drops it.
interface NativeHooks {
  line?: (it: ItemRow) => string;
  answer?: (it: ItemRow, answer: string) => Promise<string | null> | string | null;
  stop?: (it: ItemRow) => Promise<string> | string;
}
const nativeHooks: Record<string, NativeHooks> = {};
export function registerItemKind(kind: string, h: NativeHooks): void { nativeHooks[kind] = { ...nativeHooks[kind], ...h }; }

function nativeItem(it: ItemRow): OpenItem {
  const status: ItemStatus = it.state === 'needs_you' ? 'waiting_on_you' : it.state === 'working' ? 'working' : 'watching';
  const line = nativeHooks[it.kind]?.line?.(it) ?? (status === 'waiting_on_you' ? `${it.title} Waiting on you.` : it.title);
  return { key: `item:${it.id}`, title: it.title, status, line, ...(status === 'waiting_on_you' ? { ask: it.title } : {}), since: it.updated_at, kind: it.kind };
}

/**
 * Open jobs and calls: which are open is their items' say (src/items/open-work.ts), the words and the ask are the
 * rows'. A job whose item is open though the row ended shows with the item's state. Then items with no old row.
 */
export function openItems(): OpenItem[] {
  const items = [
    // Practice runs are tests: never in the owner's list, check-ins, or reply context.
    ...openJobRows(60).filter((j) => !j.title.startsWith('Practice:')).map(jobItem),
    ...openErrandRows(20).filter((r) => !isSilentErrand(r)).slice(0, 10).map(errandItem),
    ...nativeOpenItems().map(nativeItem),
  ];
  const order: Record<ItemStatus, number> = { waiting_on_you: 0, working: 1, watching: 2 };
  return items.sort((a, b) => order[a.status] - order[b.status]);
}

// The closer fills this in (src/items/closer.ts): a setter keeps jobs.ts out of its import graph.
let autoClosed: ((recentHours: number) => string[]) | null = null;
export function setAutoClosedLines(fn: (recentHours: number) => string[]): void { autoClosed = fn; }

/** Grouped plain-words list, for "what are you working on". */
export function describeOpenItems(recentHours = 24): string {
  const items = openItems();
  const group = (s: ItemStatus, head: string) => {
    const xs = items.filter((i) => i.status === s);
    return xs.length ? `${head}\n${xs.map((i) => `- ${i.line}`).join('\n')}` : '';
  };
  const since = new Date(Date.now() - recentHours * 3_600_000).toISOString();
  const done = listRecentJobRows(since, 5).filter((j) => j.status !== 'stopped');
  const finished = done.length ? `Finished lately\n${done.map((j) => `- ${j.title} ${j.status === 'done' ? '✅' : '⚠️'} ${j.outcome ?? ''}`.trim()).join('\n')}` : '';
  // Things that closed on their own (src/items/closer.ts), so the owner can say "undo that".
  let auto: string[] = [];
  try { auto = autoClosed?.(recentHours) ?? []; } catch { auto = []; }
  const closedSelf = auto.length ? `Closed on their own lately (say "undo that" to bring one back)\n${auto.map((l) => `- ${l}`).join('\n')}` : '';
  const out = [group('waiting_on_you', 'Waiting on you'), group('working', 'Working on'), group('watching', 'Keeping an eye on'), finished, closedSelf].filter(Boolean).join('\n\n');
  return out || 'Nothing in progress.';
}

const STOP = new Set(['the', 'a', 'an', 'my', 'that', 'this', 'it', 'one', 'job', 'thing', 'for', 'and', 'to', 'of', 'on', 'with', 'then', 'please']);
const tokens = (t: string) => t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));

/**
 * Which open item the owner means. A blank or vague "which" picks the only
 * candidate; otherwise word overlap with the title (and the question asked).
 */
export function matchItem(which: string, filter?: (i: OpenItem) => boolean): { item: OpenItem } | { ambiguous: OpenItem[] } | { none: true } {
  const pool = openItems().filter(filter ?? (() => true));
  if (!pool.length) return { none: true };
  const want = tokens(which);
  if (!want.length) return pool.length === 1 ? { item: pool[0] } : { ambiguous: pool };
  const scored = pool
    .map((i) => ({ i, score: tokens(`${i.title} ${i.ask ?? ''}`).filter((w) => want.some((x) => w.startsWith(x) || x.startsWith(w))).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return pool.length === 1 ? { item: pool[0] } : { none: true };
  if (scored.length > 1 && scored[0].score === scored[1].score) return { ambiguous: scored.filter((x) => x.score === scored[0].score).map((x) => x.i) };
  return { item: scored[0].i };
}

/**
 * One job in detail: where it stands plus its journal (errands: their call log), so
 * "how's the Halloween thing going?" gets what actually happened, step by step.
 * Looks at open jobs first, then ones finished in the last 7 days.
 */
export async function describeItem(whichText: string): Promise<string> {
  const m = matchItem(whichText);
  if ('ambiguous' in m) return `More than one matches. Ask which, in plain words: ${which(m.ambiguous)}?`;
  if ('item' in m) {
    const [kind, idStr] = m.item.key.split(':');
    const id = Number(idStr);
    if (kind === 'item') return describeNative(idStr);
    if (kind === 'errand') {
      const { getErrand, getErrandEvents } = await import('./db.js');
      const { describeErrand } = await import('./errands.js');
      const row = getErrand(id);
      if (!row) return 'Not found.';
      const log = getErrandEvents(id, 12).reverse().map((e) => `${e.at} ${e.type}: ${(e.detail ?? '').replace(/\s+/g, ' ').slice(0, 220)}`);
      return `${describeErrand(row)}\n\nCall log:\n${log.join('\n')}`;
    }
    const job = getJob(id)!;
    return `${job.title} (${job.status}${job.waiting_for ? `, waiting on the owner: ${job.ask}` : ''})\nNow: ${job.progress ?? '—'}\n\nWhat happened:\n${journalLines(id).join('\n') || '(nothing logged yet)'}`;
  }
  const want = tokens(whichText);
  const recent = listRecentJobRows(new Date(Date.now() - 7 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19), 40)
    .map((j) => ({ j, score: tokens(j.title).filter((w) => want.some((x) => w.startsWith(x) || x.startsWith(w))).length }))
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  if (!recent.length) return 'Nothing matching, open or finished this week. Say so plainly.';
  const j = recent[0].j;
  return `${j.title} (finished: ${j.status})\nOutcome: ${j.outcome ?? '—'}\n\nWhat happened:\n${journalLines(j.id).join('\n') || '(no journal; finished before the journal existed)'}`;
}

function which(list: OpenItem[]): string {
  return list.slice(0, 4).map((i) => i.title.replace(/\.$/, '')).join(' or ');
}

/** The owner answered a waiting job: store it and pick the job back up. */
export async function answerItem(whichText: string, answer: string): Promise<string> {
  const m = matchItem(whichText, (i) => i.status === 'waiting_on_you');
  if ('none' in m) return 'Nothing is waiting on them right now. Handle their message normally.';
  if ('ambiguous' in m) return `More than one thing is waiting on them. Ask which, in plain words: ${which(m.ambiguous)}?`;
  const [kind, idStr] = m.item.key.split(':');
  const id = Number(idStr);
  if (kind === 'item') {
    const it = (await import('./items/store.js')).getItem(idStr);
    const own = it ? await nativeHooks[it.kind]?.answer?.(it, answer) : null;
    return own ?? `Noted. If that settles "${m.item.title.replace(/\.$/, '')}", call mark_done for it; otherwise handle their message normally.`;
  }
  if (kind === 'errand') {
    const { addErrandNote } = await import('./errands.js');
    addErrandNote(id, answer);
    return `Passed on. Tell them in one line that you're back on it (${m.item.title.replace(/\.$/, '')}).`;
  }
  const job = getJob(id)!;
  const own = await hooks[job.kind]?.answer?.(job, answer);
  if (own != null) return own;
  // "Want me to call them instead?" is answered by a call, not by another email check
  // (2026-10-09: each "yes" re-ran the check, which asked again: 3 texts, no call).
  if (job.kind === 'email_thread' && /want me to call/i.test(job.ask ?? '')) {
    let spec: Record<string, unknown> = {};
    try { spec = JSON.parse(job.check_spec ?? '{}'); } catch { /* */ }
    if (/^\s*(no|nope|don'?t|skip|stop|never ?mind)\b/i.test(answer)) {
      finishJob(id, 'stopped', 'The owner chose not to call.');
      return 'Stopped. Tell them in one short line.';
    }
    finishJob(id, 'done', 'Handed to a phone call.');
    return `The owner wants a call. Start it NOW with call_now (owner_request = their exact words): goal "${String(spec.goal ?? job.title)}", calling the office behind ${String(spec.to ?? '')} (look up their main number and hours with web_search; follow any timing they gave, e.g. "after 9"). Only say "calling" after call_now succeeds.`;
  }
  // A job that stopped at a price: the owner's yes spends money, so it needs their code (lib/spend-confirm.ts).
  if (job.waiting_for !== 'code' && job.waiting_for !== 'link') {
    const { jobSpendGate } = await import('./lib/spend-confirm.js');
    const held = await jobSpendGate(id, job.ask, answer);
    if (held) return held;
  }
  let stored = answer.trim();
  // "I didn't get a code": ask the site to send it again (or by text) instead of
  // demanding the code again.
  if ((job.waiting_for === 'code' || job.waiting_for === 'link') && NO_CODE.test(answer) && !extractCode(answer) && !/https:\/\//.test(answer)) {
    const what = job.waiting_for === 'code' ? 'code' : 'sign-in link';
    patchJob(id, { answer: `The owner didn't get the ${what}. Click "resend" (or pick getting it by text or another method) and wait for the new one; if there's no way to resend, return needs_owner info and say what the page offers.`, answered_at: new Date().toISOString(), status: 'working', waiting_for: 'info' });
    journal(id, 'answer', stored);
    resumeSoon(id, 'answer');
    return `They didn't get the ${what}; the job is asking the site to resend it. Tell them in one line.`;
  }
  if (job.waiting_for === 'code') {
    const code = extractCode(answer);
    if (!code) return 'That job is waiting for a code, and their message has none. Ask them for the code in one line.';
    stored = code;
  }
  if (job.waiting_for === 'link') {
    const link = answer.match(/https:\/\/[^\s<>"]+/)?.[0];
    if (!link) return 'That job is waiting for the sign-in link, and their message has none. Ask them to forward the email or paste the link.';
    stored = link;
  }
  patchJob(id, { answer: stored, answered_at: new Date().toISOString(), status: 'working' });
  // Codes and sign-in links are never written down.
  journal(id, 'answer', job.waiting_for === 'code' || job.waiting_for === 'link' ? `(${job.waiting_for} received)` : stored);
  const resume = resumeSoon(id, 'answer');
  // It starts again now: that's the proof "Back on it" needs (lib/heartbeat.ts); the run keeps the beat from here.
  if (resume) beat(`job:${id}`, job.ref);
  return job.waiting_for === 'code'
    ? `Got the code; entering it now. Tell them in a few words, e.g. "Got it, entering it now."`
    : `Back on it. Tell them in one short line.`;
}

/** Stop an open item now. */
export async function stopItem(whichText: string): Promise<string> {
  const m = matchItem(whichText);
  if ('none' in m) return 'Nothing matching is in progress.';
  if ('ambiguous' in m) return `Ask which one to stop, in plain words: ${which(m.ambiguous)}?`;
  const [kind, idStr] = m.item.key.split(':');
  const id = Number(idStr);
  if (kind === 'item') return (await viaItem(m.item.key, 'dropped', 'the owner said stop')) ?? 'That one has already closed.';
  // Its engine stops it (a running website job is aborted, a call is cancelled); the row closing drops its item as the
  // owner's stop, and everything else under the item stops with it (src/items/close.ts).
  const { setNextWho } = await import('./items/follow-hook.js');
  setNextWho(m.item.key, { ...OWNER_TEXT, reason: 'the owner said stop' });
  // One stop stops all of it: the thing this piece was for, and its other pieces (src/owner-stop.ts; a cart step alone).
  const { ownerStoppedWork } = await import('./owner-stop.js');
  const { rowStatus } = await import('./items/close.js');
  const before = rowStatus(m.item.key);
  if (kind === 'errand') {
    const { cancelErrand } = await import('./errands.js');
    cancelErrand(id);
    return `Stopped: ${m.item.title.replace(/\.$/, '')}.${await ownerStoppedWork(m.item.key, before)}`;
  }
  const said = (await stopJobById(id, 'Stopped by the owner.')) ?? `Stopped: ${m.item.title.replace(/\.$/, '')}.`;
  return `${said}${await ownerStoppedWork(m.item.key, before)}`;
}

/** The owner's item for an open list entry: its own item, made now by the mirror if it has none yet. */
async function itemOfKey(key: string): Promise<ItemRow | null> {
  const { itemsOn } = await import('./items/follow-hook.js');
  if (!itemsOn()) return null;
  const store = await import('./items/store.js');
  const [kind, id] = key.split(':');
  if (kind === 'item') return store.getItem(id) ?? null;
  let it = store.itemForRef(key);
  if (!it) { (await import('./items/mirror.js')).mirrorPass(); it = store.itemForRef(key); }
  return it ?? null;
}
const OWNER_TEXT = { by: 'owner' as const, source: 'owner-text', ownWords: true };
/** Close (done) or drop an open entry through its item; the rows follow. Null when there's no item to move. */
async function viaItem(key: string, to: 'done' | 'dropped', reason: string): Promise<string | null> {
  const it = await itemOfKey(key);
  if (!it) return null;
  const { isOpenState } = await import('./items/store.js');
  if (!isOpenState(it.state)) return null;
  const close = await import('./items/close.js');
  const [kind] = key.split(':');
  if (to === 'dropped' && kind === 'item') {
    const own = nativeHooks[it.kind]?.stop;
    if (own) return own(it);
  }
  const r = to === 'done' ? close.closeItem(it.id, { ...OWNER_TEXT, reason }, { evidence: key }) : close.dropItem(it.id, { ...OWNER_TEXT, reason }, { evidence: key });
  if (!r.changed) return null;
  return `${to === 'done' ? 'Done' : 'Stopped'}: ${it.title.replace(/\.$/, '')}.`;
}

/** "X done": the owner says a thing is finished. It closes on their list and the work under it stops. */
export async function doneItem(whichText: string): Promise<string> {
  const m = matchItem(whichText);
  if ('none' in m) return 'Nothing matching is open. If it was a task, use complete_task.';
  if ('ambiguous' in m) return `Ask which one is done, in plain words: ${which(m.ambiguous)}?`;
  const said = await viaItem(m.item.key, 'done', 'the owner said done');
  if (said) return `${said} Tell them in one short line (they can say "undo that" within a week).`;
  const [kind, idStr] = m.item.key.split(':');
  if (kind === 'job') { finishJob(Number(idStr), 'done', 'The owner said it was done.'); return `Done: ${m.item.title.replace(/\.$/, '')}.`; }
  if (kind === 'errand') { const { cancelErrand } = await import('./errands.js'); cancelErrand(Number(idStr)); return `Done: ${m.item.title.replace(/\.$/, '')}.`; }
  return 'That one has already closed.';
}

/** "Undo that": the owner's latest close in the last week (or the one their words name) comes back exactly as it was. */
export async function undoItem(whichText: string): Promise<string> {
  const { itemsOn } = await import('./items/follow-hook.js');
  if (!itemsOn()) return 'Undo needs the items list (ITEMS_ENABLED is off).';
  const store = await import('./items/store.js');
  store.ensureItems();
  const db = (await import('./db.js')).default;
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = db.prepare(`SELECT i.*, (SELECT MAX(e.at) FROM item_events e WHERE e.item_id = i.id AND e.type = 'state') AS closed_at FROM items i
    WHERE i.state IN ('done','dropped','dismissed') AND i.updated_at >= ? ORDER BY i.updated_at DESC LIMIT 30`).all(since) as Array<ItemRow & { closed_at: string }>;
  const want = tokens(whichText);
  const pick = want.length
    ? rows.map((r) => ({ r, s: tokens(r.title).filter((w) => want.some((x) => w.startsWith(x) || x.startsWith(w))).length })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)[0]?.r
    : rows[0];
  if (!pick) return 'Nothing closed in the last week matches. Say so plainly.';
  const close = await import('./items/close.js');
  const r = close.undoClose(pick.id, { ...OWNER_TEXT, reason: 'the owner said undo' });
  if (!r.changed) return `Couldn't undo "${pick.title}": ${r.why ?? 'it has moved since'}.`;
  return `Back as it was: ${pick.title.replace(/\.$/, '')}. Tell them in one line.`;
}

/** One item with no old row, in detail: its state, why, and what moved it. */
async function describeNative(id: string): Promise<string> {
  const store = await import('./items/store.js');
  const it = store.getItem(id);
  if (!it) return 'Not found.';
  const db = (await import('./db.js')).default;
  const ev = (db.prepare("SELECT type, reason, at FROM item_events WHERE item_id = ? ORDER BY seq DESC LIMIT 8").all(id) as Array<{ type: string; reason: string; at: string }>).reverse();
  return `${it.title} (${it.state.replace('_', ' ')})\n\nWhat happened:\n${ev.map((e) => `${e.at.slice(0, 16).replace('T', ' ')} ${e.type}: ${e.reason}`).join('\n')}`;
}

/** The owner changed a running job ("actually make it 7:30", "skip the export"): the job picks it up now. */
export async function changeItem(whichText: string, change: string): Promise<string> {
  const text = change.trim();
  if (!text) return 'What should change?';
  const m = matchItem(whichText);
  if ('none' in m) return 'Nothing matching is in progress. If this is a new request, start it as one.';
  if ('ambiguous' in m) return `Ask which one to change, in plain words: ${which(m.ambiguous)}?`;
  const [kind, idStr] = m.item.key.split(':');
  const id = Number(idStr);
  if (kind === 'item') return `"${m.item.title}" isn't running work; there's nothing to change mid-way.`;
  if (kind === 'errand') {
    const { addErrandNote } = await import('./errands.js');
    return addErrandNote(id, text);
  }
  const job = getJob(id)!;
  const change_ = hooks[job.kind]?.change;
  if (!change_) return `I can't change "${job.title}" mid-way; stop it and start a new one.`;
  journal(job.id, 'note', `The owner changed the plan: ${text}`);
  return change_(job, text);
}

/** Short block for the prompt, so a bare reply ("482913", "done") maps to the right job. */
export function waitingBlock(): string {
  // Only what's been waiting on the owner in the last day: an old ask in every
  // message's context turns unrelated short replies into "answers" to it.
  // Older ones stay in whats_going_on and the check-ins.
  const dayAgo = Date.now() - 24 * 3_600_000;
  const waiting = openItems().filter((i) => i.status === 'waiting_on_you' && Date.parse(i.since.includes('T') ? i.since : `${i.since.replace(' ', 'T')}Z`) >= dayAgo);
  if (!waiting.length) return '';
  return `## Waiting on the owner\n${waiting.map((i) => `- ${i.line}`).join('\n')}\nIf their message answers one of these (a code, "done", "logged in", a choice), call answer_job with their words. Don't ask them which unless it's truly unclear.`;
}

// ── Check-ins on jobs the owner is waiting on ──

const REMIND_AFTER_H = 4;
const MAX_REMINDERS = 2;

function updateKey(j: JobRow): string | null {
  if (j.kind === 'web_task' && j.ref?.startsWith('action:')) return `web-task:${j.ref.slice(7)}`;
  if (j.kind === 'email_thread') return `email-thread:${j.id}`;
  return null;
}

/**
 * A running website job or email thread the owner hasn't heard about in a few
 * hours gets one "still on it" line; one waiting on THEM gets a reminder (twice
 * at most) so a question doesn't sit unseen. Errands do their own (errands.ts).
 */
export async function jobCheckIns(now = Date.now()): Promise<number> {
  const { dueForCheckIn, updateOwner, lastUpdateAt, cleanUpdate } = await import('./lib/job-updates.js');
  const { isQuietHours } = await import('./lib/time-et.js');
  if (isQuietHours()) return 0;
  let sent = 0;
  for (const j of openJobRows(30)) {
    const key = updateKey(j);
    if (!key || j.title.startsWith('Practice:')) continue;
    const started = Date.parse(j.created_at.includes('T') ? j.created_at : `${j.created_at.replace(' ', 'T')}Z`);
    if (j.status === 'working') {
      if (!dueForCheckIn(key, started, now)) continue;
      // Proof before promises: "Still on it" only while it's actually running (lib/heartbeat.ts).
      if (!workRefs(`job:${j.id}`).some((r) => isLive(r, now))) continue;
      const what = j.kind === 'email_thread' ? `waiting on their reply${j.progress ? ` (${j.progress})` : ''}` : (j.progress || 'working on it');
      if (await updateOwner(key, `⏳ ${j.title} Still on it: ${what}`)) sent++;
    } else if (j.status === 'waiting_on_you' && j.ask && !/Request it\?/.test(j.ask)) {
      // (A ride's "Request it?" goes stale in minutes: no reminder hours later.)
      const remindKey = `remind:${j.id}`;
      const count = Number(getMemory('job-updates', remindKey) ?? 0);
      const last = lastUpdateAt(key) ?? started;
      if (count >= MAX_REMINDERS || now - last < REMIND_AFTER_H * 3600_000) continue;
      const { needsHands, withTakeover } = await import('./lib/takeover.js');
      const hands = j.waiting_for === 'login' || needsHands(j.ask);
      const ask = `👋 Still waiting on you so I can finish "${j.title}": ${j.ask}`;
      if (await updateOwner(key, hands ? withTakeover(cleanUpdate(ask), j.code_host, { id: j.id, label: j.ask }) : ask, { milestone: true })) {
        setMemory('job-updates', remindKey, String(count + 1));
        sent++;
      }
    }
  }
  return sent;
}

/** The take-over page's Done button: the step the owner did on the screen counts as their answer. */
export function resumeJobById(id: number, answer: string): boolean {
  const job = getJob(id);
  if (!job || !['waiting_on_you', 'working'].includes(job.status)) return false;
  patchJob(id, { answer, answered_at: new Date().toISOString(), status: 'working' });
  resumeSoon(id, 'take-over done');
  return true;
}

/** The take-over page's "Couldn't do it" button: stop the job the way stop_job does. */
export async function failJobById(id: number): Promise<boolean> {
  const job = getJob(id);
  if (!job || !['waiting_on_you', 'working'].includes(job.status)) return false;
  const stop = hooks[job.kind]?.stop;
  if (stop) await stop(job);
  if (getJob(id)?.status !== 'stopped') finishJob(id, 'stopped', "The owner couldn't finish the step on the screen.");
  return true;
}
