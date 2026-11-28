// No stale resume: after a restart, nothing older than STALE_RESUME_HOURS (default 24) resumes on its own.
//
// Every path that picks work back up by itself (website jobs the process dropped, errand calls due on the runner's
// tick, email threads due a check) asks gateResume() first:
//   fresh (last real progress under 24 h)  → it goes, still through the actor guard
//   old, its item closed                   → cancelled with the guard's note
//   old, still wanted                      → parked: ONE job waiting on the owner, "Resume this? <what>, from <day>.
//                                            Reply resume or stop." (answer_job / stop_job answer it)
// Stop is the default: an ask with no answer for STALE_ASK_WAIT_HOURS (default 24) stops the work and closes. One log
// line per park, cancel or expiry. A restart never quietly picks up week-old work. Text only: the ask shows in "what
// are you working on?", the check-ins and the waiting block, like any job waiting on the owner.
// ITEMS_ENABLED=false: everything goes, as before.
import { getJob, getJobByRef, getMemory, listOpenJobRows, setMemory, type JobRow } from '../db.js';
import { getTimezone } from '../config.js';
import { openJob, waitOnOwner, finishJob, registerJobKind } from '../jobs.js';
import { stillWanted, CLOSED_NOTE } from '../items/actor-guard.js';
import { itemsOn } from '../items/follow-hook.js';
import { registerWakeStep } from '../items/wake.js';
import { parseNumEnv } from './env.js';

export const STALE_KIND = 'stale_resume';
const MEM = 'stale-resume';
/** Older than this (by last real progress) never resumes on its own. 0 = off (everything fresh goes). */
export const STALE_MS = () => parseNumEnv('STALE_RESUME_HOURS', 24) * 3_600_000;
/** How long an ask waits for the owner before Stop happens on its own. */
export const ASK_WAIT_MS = () => parseNumEnv('STALE_ASK_WAIT_HOURS', 24) * 3_600_000;
export const NO_ANSWER_NOTE = 'No answer in a day, so it stopped.';
export const STOPPED_NOTE = "Stopped at the owner's word.";
export const RESUMED_NOTE = "Resumed at the owner's word.";

/** How one path restarts or cancels its own work, by its id. */
export interface StalePath {
  restart: (id: number) => void | Promise<void>;
  cancel: (id: number, note: string) => void | Promise<void>;
}
// Paths register while their modules load (some inside an import cycle), so the registry lives on a hoisted function.
function registry(): Record<string, StalePath> { const f = registry as unknown as { paths?: Record<string, StalePath> }; return (f.paths ??= {}); }
// An answer can come before the path's module loaded (it registers on import).
const loaders: Record<string, () => Promise<unknown>> = {
  web_task: () => import('../web-task.js'),
  errand: () => import('../errands.js'),
  email_thread: () => import('../followups.js'),
};
export function registerStalePath(name: string, p: StalePath): void { registry()[name] = p; }
async function pathFor(name: string): Promise<StalePath | undefined> {
  if (!registry()[name] && loaders[name]) { try { await loaders[name](); } catch (err) { console.error(`[stale-resume] could not load ${name}:`, err); } }
  return registry()[name];
}

export interface StaleWork {
  /** The path's name (web_task, errand, email_thread) and its own id for the work. */
  path: string; id: number;
  /** Refs for the actor guard, most specific first. */
  refs: string[];
  /** Last real progress (ms), and when it started (ms). */
  lastAt: number | null; startedAt: number | null;
  /** What it was doing, in plain words ("Cancel the Streamly trial"). */
  what: string;
}
export type Gate = 'go' | 'parked' | 'cancelled';

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) or ISO → ms; NaN-safe (null). */
export function msOf(t: string | number | null | undefined): number | null {
  if (t == null || t === '') return null;
  if (typeof t === 'number') return Number.isFinite(t) ? t : null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}
/** The newest of these times (ms), or null. */
export function newest(...ts: Array<string | number | null | undefined>): number | null {
  const ms = ts.map(msOf).filter((x): x is number => x != null);
  return ms.length ? Math.max(...ms) : null;
}

const refOf = (path: string, id: number) => `stale:${path}:${id}`;
const OPEN = ['working', 'waiting_on_you', 'watching'];
/** The open ask for this work, if it's parked. */
export function parkedAsk(path: string, id: number): JobRow | undefined {
  const j = getJobByRef(refOf(path, id));
  return j && j.status === 'waiting_on_you' ? j : undefined;
}
export const isParked = (path: string, id: number) => Boolean(parkedAsk(path, id));

const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { timeZone: getTimezone(), month: 'short', day: 'numeric' });
const plain = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*[—–]\s*/g, ', ').replace(/!+/g, '.').trim().replace(/[.?]+$/, '');
const cap = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** The ask's title and words: "Resume this? <what>" and "Resume this? <what>, from <day>. Reply resume or stop." */
export function askWords(w: Pick<StaleWork, 'what' | 'startedAt' | 'lastAt'>): { title: string; ask: string } {
  const what = cap(plain(w.what) || 'something the assistant was doing');
  const started = w.startedAt ?? w.lastAt;
  const title = `Resume this? ${what}`.slice(0, 160);
  return { title, ask: `${title}${started ? `, from ${day(started)}` : ''}. Reply resume or stop.` };
}

/** Older than the limit by its last real progress (or by the owner's last resume, whichever is newer). */
export function isStale(w: Pick<StaleWork, 'path' | 'id' | 'lastAt' | 'startedAt'>, now = Date.now()): boolean {
  const limit = STALE_MS();
  if (!(limit > 0)) return false;
  const last = newest(w.lastAt ?? w.startedAt, getMemory(MEM, `resumed:${w.path}:${w.id}`) ?? null);
  return last != null && now - last > limit;
}

function cancelWith(w: StaleWork, note: string, why: string): void {
  void Promise.resolve(registry()[w.path]?.cancel(w.id, note)).catch((err) => console.error(`[stale-resume] cancel ${w.path} #${w.id}:`, err));
  console.log(`[stale-resume] cancelled ${w.path} #${w.id}: ${plain(w.what).slice(0, 80)} (${why})`);
}

/**
 * The one rule for work picking itself back up. 'go': run it. 'parked': an ask is up (or was already), don't run.
 * 'cancelled': its item is closed (or the owner already closed the ask), and the path cancelled it with a note.
 * Never throws (on error: 'parked' for old work, so a broken check never restarts week-old work; 'go' for fresh).
 */
export function gateResume(w: StaleWork, now = Date.now()): Gate {
  if (!itemsOn()) return 'go';
  const stale = isStale(w, now);
  try {
    if (isParked(w.path, w.id)) return 'parked';
    const g = stillWanted(w.refs, `resume:${w.path}`, `${plain(w.what).slice(0, 80)} (${w.path} #${w.id})`);
    if (!g.go) { cancelWith(w, CLOSED_NOTE, g.why ?? 'its item is closed'); return 'cancelled'; }
    if (!stale) return 'go';
    // The owner already closed an ask about this work without saying resume (stop_job, clear, done): that's a stop.
    const prior = getJobByRef(refOf(w.path, w.id));
    if (prior && !OPEN.includes(prior.status) && prior.outcome !== RESUMED_NOTE) { cancelWith(w, STOPPED_NOTE, 'its ask was closed'); return 'cancelled'; }
    park(w, now);
    return 'parked';
  } catch (err) {
    console.error(`[stale-resume] check failed for ${w.path} #${w.id}:`, err instanceof Error ? err.message : err);
    return stale ? 'parked' : 'go';
  }
}

function park(w: StaleWork, now: number): number {
  ensureKind();
  const { title, ask } = askWords(w);
  const id = openJob(STALE_KIND, title, refOf(w.path, w.id), { status: 'waiting_on_you', check_spec: { path: w.path, id: w.id, parkedAt: now, startedAt: w.startedAt ?? w.lastAt, what: w.what } });
  waitOnOwner(id, 'decision', ask);
  console.log(`[stale-resume] parked ${w.path} #${w.id}: ${plain(w.what).slice(0, 80)} (last progress ${w.lastAt ? new Date(w.lastAt).toISOString() : 'unknown'})`);
  return id;
}

function specOf(job: JobRow): { path: string; id: number; parkedAt?: number } | null {
  try { const s = JSON.parse(job.check_spec ?? '{}') as { path?: string; id?: number; parkedAt?: number }; return s.path && Number.isFinite(s.id) ? { path: s.path, id: Number(s.id), parkedAt: s.parkedAt } : null; } catch { return null; }
}

export const saysResume = (answer: string | null | undefined) => /^\s*(resume|yes|yeah|yep|go|go ahead|start|restart|continue|keep going|do it|ok(ay)?)\b/i.test(answer ?? '');
export const saysStop = (answer: string | null | undefined) => /^\s*(stop|no|nope|cancel|drop|don'?t|never ?mind|forget it|leave it)\b/i.test(answer ?? '');
const whatOf = (job: Pick<JobRow, 'title'>) => job.title.replace(/^Resume this\?\s*/, '').replace(/\.$/, '');

/** The owner's resume: the work restarts through its own path. */
export async function resumeAsk(jobId: number, now = Date.now()): Promise<string> {
  const job = getJob(jobId); const s = job && specOf(job);
  if (!job || !s) return 'Nothing to resume.';
  const p = await pathFor(s.path);
  setMemory(MEM, `resumed:${s.path}:${s.id}`, new Date(now).toISOString());
  finishJob(jobId, 'done', RESUMED_NOTE);
  console.log(`[stale-resume] resumed ${s.path} #${s.id} at the owner's word`);
  await p?.restart(s.id);
  return `Resumed: ${whatOf(job)}.`;
}

/** The owner's stop (or no answer in a day): the work is cancelled with a note and the ask closes. */
export async function stopAsk(jobId: number, note = STOPPED_NOTE): Promise<string> {
  const job = getJob(jobId); const s = job && specOf(job);
  if (!job || !s) return 'Stopped.';
  await (await pathFor(s.path))?.cancel(s.id, note);
  if (OPEN.includes(getJob(jobId)?.status ?? '')) finishJob(jobId, 'stopped', note);
  console.log(`[stale-resume] stopped ${s.path} #${s.id}: ${note}`);
  return `Stopped: ${whatOf(job)}. Nothing more will happen there.`;
}

/** Stop is the default: asks the owner hasn't answered in a day stop their work. Returns the ask ids stopped. */
export async function expireStaleAsks(now = Date.now()): Promise<number[]> {
  ensureKind();
  const out: number[] = [];
  for (const j of listOpenJobRows(500)) {
    if (j.kind !== STALE_KIND || j.status !== 'waiting_on_you') continue;
    const parkedAt = specOf(j)?.parkedAt ?? msOf(j.created_at);
    if (parkedAt == null || now - parkedAt < ASK_WAIT_MS()) continue;
    try { await stopAsk(j.id, NO_ANSWER_NOTE); out.push(j.id); console.log(`[stale-resume] expired ask ${j.id}: ${whatOf(j).slice(0, 80)}`); } catch (err) { console.error(`[stale-resume] expiry of ask ${j.id}:`, err); }
  }
  return out;
}

// The ask's answer and stop hooks (answer_job / stop_job). Registered lazily too: this module can load inside jobs.ts's
// import graph, before it has finished.
let kindReady = false;
function ensureKind(): void {
  if (kindReady) return;
  registerJobKind(STALE_KIND, {
    answer: (job, answer) => {
      if (saysResume(answer)) { void resumeAsk(job.id).catch((err) => console.error('[stale-resume] resume:', err)); return `Resuming: ${whatOf(job)}. Tell them in one short line.`; }
      if (saysStop(answer)) { void stopAsk(job.id).catch((err) => console.error('[stale-resume] stop:', err)); return `Stopped: ${whatOf(job)}. Tell them in one short line; nothing more happens there.`; }
      return `That doesn't say resume or stop. Ask them in one line: resume "${whatOf(job)}", or stop it?`;
    },
    stop: (job) => stopAsk(job.id),
  });
  kindReady = true;
}
setImmediate(() => { try { ensureKind(); } catch (err) { console.error('[stale-resume] job kind:', err); } }).unref?.();
// The default stop, checked with the items loop's 15-minute wake (src/items/wake.ts).
registerWakeStep('stale-asks', (now) => expireStaleAsks(now));
