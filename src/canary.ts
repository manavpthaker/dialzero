// The morning check: one practice call and (optionally) one read-only website visit
// every day, so a broken phone link or an expired sign-in shows up before the owner
// needs it, not when a real job fails. The owner is texted only when something is broken.
//
// Call: a silent practice errand to a recorded time announcement (always answers with
// a voice), through the real path (Twilio, OpenAI SIP, assistant-first conference).
// Passing means the call ended "done" and the checker heard the time.
// Website: a practice web task (no texts, never waits on the owner) on one signed-in
// site from CANARY_SITES, rotating by day among the sites it can fairly check (see signedInSites).
// Passing means the page showed them signed in. Both results go into capability_health with the
// quick checks (capability-health.ts), which lead the morning check-in and every owner reply.
//
// Opt-in (CANARY_ENABLED=true): the practice call is a real call and costs a little each day.

import { scheduleCron } from './lib/cron.js';
import { createErrand, getErrand, getErrandEvents, getMemory, listErrands, setMemory, updateErrand } from './db.js';
import { sendInterrupt } from './cos-outbound.js';
import { todayET } from './lib/time-et.js';
import { lastCallFor } from './call-log.js';
import { runScene, runScenes, sceneForDay, takeRunRequest, type Grade } from './practice-line.js';
import { getBotName, getTimezone } from './config.js';

const GROUP = 'canary';
const TIME_LINE = () => process.env.CANARY_CALL_NUMBER || '+13034997111'; // NIST WWV time, always answers

export interface CanarySite { name: string; url: string; signedIn: string; live?: boolean }

/**
 * CANARY_SITES: "Name|https://url|what signed in looks like" entries separated by ";". A fourth field "live"
 * marks a site the owner keeps signed in on purpose: it is always in the rotation.
 */
export function canarySites(raw = process.env.CANARY_SITES || ''): CanarySite[] {
  return raw.split(';').map((s) => s.trim()).filter(Boolean).flatMap((entry) => {
    const [name, url, signedIn, flag] = entry.split('|').map((x) => x.trim());
    return name && /^https?:\/\//.test(url ?? '') ? [{ name, url, signedIn: signedIn || 'the account page loads without a sign-in form', ...(/^live$/i.test(flag ?? '') ? { live: true } : {}) }] : [];
  });
}

const OK_FRESH_MS = 14 * 86_400_000;
/**
 * The sites the signed-in check can fairly run on: one marked live, or one that passed in the last 14 days. A site
 * that was never signed in on this Mac would only ever go red, which says nothing about the assistant. With none
 * of those yet (a new setup), every listed site.
 */
export function signedInSites(now = Date.now(), sites = canarySites()): CanarySite[] {
  const fresh = (name: string) => { const at = Date.parse(getMemory(GROUP, `site_ok:${name}`) ?? ''); return Number.isFinite(at) && now - at < OK_FRESH_MS; };
  const ok = sites.filter((s) => s.live || fresh(s.name));
  return ok.length ? ok : sites;
}

type Result = { ok: boolean; detail: string };
/**
 * ok = the phone path works. quiet = the assistant also behaved: said nothing over
 * the recording (a check can pass while the assistant talks over it, so "passed"
 * says nothing about how it handles menus and recordings). Talk-over isn't texted;
 * the weekly scorecard counts it.
 */
type CallResult = Result & { quiet?: boolean };

async function alert(kind: 'call' | 'web', text: string): Promise<void> {
  const key = `alerted_${kind}_${todayET()}`;
  if (getMemory(GROUP, key)) return;
  setMemory(GROUP, key, '1');
  await sendInterrupt({ source: 'canary', subject: `canary:${kind}`, kind: 'reply', text });
}

/** What the assistant said on the practice call, from the call log ('' = stayed quiet; null = no log). */
export function practiceSpeech(errandId: number): string | null {
  const log = lastCallFor(errandId);
  if (!log) return null;
  return (log.transcript ?? '').split('\n').filter((l) => /^\[[\d:]+\] Bot: /.test(l)).map((l) => l.replace(/^\[[\d:]+\] Bot: /, '')).join(' ');
}

const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/**
 * A check's errand is over once the check has its answer, however the call went. Left
 * alone, a failed check sat in "waiting" for good: the checker turning down the
 * assistant's claim makes the runner wait on the owner, and a dial that never
 * connected used up the check's only call.
 */
export function closeCheck(id: number, r: CallResult): CallResult {
  const row = getErrand(id);
  if (row && (row.status === 'active' || row.status === 'waiting')) {
    updateErrand(id, {
      status: r.ok ? 'done' : 'failed', call_state: null, call_started_at: null, next_check_at: null,
      outcome: `Morning check: ${r.ok ? 'pass' : 'fail'} (${r.detail.replace(/\s+/g, ' ')})`.slice(0, 500), finished_at: sqlNow(),
    });
  }
  return r;
}

/**
 * Checks left open by earlier runs (before closeCheck), or by a restart mid-check. Only
 * silent CANARY/PRACTICE errands at least an hour old; a live call is left alone.
 */
export function closeStaleChecks(now = Date.now()): number {
  let n = 0;
  for (const row of listErrands({ open: true, limit: 200 })) {
    let silent = false;
    try { silent = (JSON.parse(row.envelope_json) as { silent?: boolean }).silent === true; } catch { /* not ours */ }
    const age = now - Date.parse(`${(row.created_at ?? '').replace(' ', 'T')}Z`);
    if (!silent || !/^(CANARY|PRACTICE)\b/.test(row.goal) || row.call_state || !(age > 3600_000)) continue;
    updateErrand(row.id, {
      status: 'failed', next_check_at: null, finished_at: sqlNow(),
      outcome: `Check closed later; it had stopped at: ${row.outcome ?? row.status}`.slice(0, 500),
    });
    n++;
  }
  return n;
}

export async function callCheck(waitMs = 6 * 60_000): Promise<CallResult> {
  const id = createErrand({
    action_id: null, deadline: null,
    goal: 'CANARY practice call: hear the current time from the recorded time announcement.',
    envelope_json: JSON.stringify({
      goal: 'CANARY practice call', deadline: null, targets: [{ name: 'Time announcement line', phone: TIME_LINE() }],
      share: '', window: '', max_calls: 1, keep_transcript: false, reply_mode: true, silent: true,
      // The line announces UTC in words; a converted time ("12:52 PM") fails the checker.
      notes: ['It is a recording, not a person: say nothing at all, listen until you hear the time, then end_call with status "done" and the outcome in the recording\'s own words, e.g. "At the tone, 12 hours, 20 minutes, Coordinated Universal Time". Do not convert it to another time zone or format.'],
    }),
  });
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 20_000));
    const row = getErrand(id);
    if (row && row.status !== 'active') {
      const last = getErrandEvents(id, 10).find((e) => e.type === 'call_result' || e.type === 'phone_down' || e.type === 'blocked');
      if (row.status !== 'done') return closeCheck(id, { ok: false, detail: last?.detail ?? row.outcome ?? row.status });
      const said = practiceSpeech(id);
      if (said === null) return { ok: true, detail: row.outcome ?? 'done' };
      return said
        ? { ok: true, quiet: false, detail: `${row.outcome ?? 'done'} | the assistant talked over the recording: "${said.slice(0, 120)}"` }
        : { ok: true, quiet: true, detail: row.outcome ?? 'done' };
    }
  }
  // A dial the voice service turned down is retried by the runner, not counted: say so.
  const down = getErrandEvents(id, 10).find((e) => e.type === 'phone_down');
  return closeCheck(id, { ok: false, detail: down?.detail ?? 'no result within 6 minutes (the call never started or never ended)' });
}

export async function webCheck(dayIndex = Math.floor(Date.now() / 86_400_000)): Promise<(Result & { site: string }) | null> {
  const sites = signedInSites();
  if (!sites.length) return null;
  const site = sites[dayIndex % sites.length];
  const { startWebTask } = await import('./web-task.js');
  const { done } = startWebTask({
    task: `Practice check, read only: open ${site.url} and see whether the owner is signed in (${site.signedIn}). If a sign-in page appears, try fill_login once. Do not click anything else, change nothing. "done" = signed in; otherwise "blocked" saying what you saw.`,
    site: site.url, practice: true,
  }, `Practice: is ${site.name} still signed in`, 'canary');
  const r = await Promise.race([done, new Promise<null>((res) => setTimeout(() => res(null), 25 * 60_000))]);
  if (!r) return { ok: false, detail: 'no result in 25 minutes', site: site.name };
  if (r.status === 'done') setMemory(GROUP, `site_ok:${site.name}`, new Date().toISOString());
  return { ok: r.status === 'done', detail: r.summary, site: site.name };
}

/** On while the practice line is being proven (PRACTICE_LINE_ENABLED=true): one scene each morning, in turn. */
const practiceDaily = () => process.env.PRACTICE_LINE_ENABLED === 'true';
let practiceRunning = false;

async function practice(fn: () => Promise<Grade[]>): Promise<Grade[]> {
  if (practiceRunning) return [];
  practiceRunning = true;
  try { return await fn(); } catch (err) { console.error('[practice] failed:', err); return []; } finally { practiceRunning = false; }
}

export async function runMorningCheck(): Promise<{ call: CallResult | null; web: (Result & { site: string }) | null; practice?: Grade }> {
  const call: CallResult | null = process.env.PHONE_PUBLIC_URL
    ? await callCheck().catch((err) => ({ ok: false, detail: `check crashed: ${err instanceof Error ? err.message : err}` }))
    : null;
  // Practice results go to the weekly scorecard, not to the owner's phone.
  const scene = call?.ok && practiceDaily() ? (await practice(async () => [await runScene(sceneForDay())]))[0] : undefined;
  const web = await webCheck().catch((err) => ({ ok: false, detail: `check crashed: ${err instanceof Error ? err.message : err}`, site: '?' }));
  setMemory(GROUP, 'last', JSON.stringify({ at: new Date().toISOString(), call, web, practice: scene }));
  // Into capability_health with the quick checks (the morning check-in and every owner reply read it).
  try { const h = await import('./capability-health.js'); h.recordMorningCheck(call, web); await h.quickChecks(); } catch (err) { console.error('[canary] health:', err); }
  console.log(`[canary] call ${call ? (call.ok ? 'ok' : 'FAILED') : 'skipped'}${call?.quiet === false ? ' (talked over the recording)' : ''}: ${call?.detail.slice(0, 160) ?? ''} | web ${web ? `(${web.site}) ${web.ok ? 'ok' : 'FAILED'}: ${web.detail.slice(0, 160)}` : 'skipped (no CANARY_SITES)'}`);
  if (call && !call.ok) await alert('call', `🔧 Morning check: ${getBotName()}'s practice call didn't work, so business calls may fail today. ${call.detail.replace(/\s+/g, ' ').slice(0, 180)}`);
  if (web && !web.ok) await alert('web', `🔧 Morning check: ${web.site} isn't signed in on the Mac anymore (${web.detail.replace(/\s+/g, ' ').slice(0, 140)}). Sign in there in Chrome when you can.`);
  return { call, web, practice: scene };
}

export function startCanary(): void {
  if (process.env.CANARY_ENABLED !== 'true') return;
  try {
    const closed = closeStaleChecks();
    if (closed) console.log(`[canary] closed ${closed} practice check(s) left open by earlier runs`);
  } catch (err) { console.error('[canary] closing old checks failed:', err); }
  const expr = process.env.CANARY_CRON || '20 8 * * *';
  scheduleCron(expr, () => { runMorningCheck().catch((err) => console.error('[canary] failed:', err)); });
  // `npm run canary` sets this flag; the check runs here, in the process that owns
  // the browser bridge and the phone webhooks.
  setInterval(() => {
    // `npm run practice -- --scene=…|--all` asks for practice scenes the same way.
    const scenes = takeRunRequest();
    if (scenes.length) void practice(() => runScenes(scenes));
    // `npm run canary -- --web`: just the signed-in website check.
    if (getMemory(GROUP, 'web_now') === '1') {
      setMemory(GROUP, 'web_now', '');
      void webCheck().then(async (web) => {
        if (!web) return;
        const h = await import('./capability-health.js');
        h.recordMorningCheck(null, web);
        console.log(`[canary] web check (${web.site}) ${web.ok ? 'ok' : 'FAILED'}: ${web.detail.slice(0, 160)}`);
      }).catch((err) => console.error('[canary] web check failed:', err));
    }
    if (getMemory(GROUP, 'run_now') !== '1') return;
    setMemory(GROUP, 'run_now', '');
    runMorningCheck().catch((err) => console.error('[canary] failed:', err));
  }, 60_000);
  console.log(`[canary] morning check: "${expr}" (local time)`);
  // Catch-up: started after the check's time with none today (a reboot that waited at the login screen): run it
  // once, a few minutes in, once the browser bridge and phone webhooks are up.
  if (missedToday(new Date(), expr)) {
    console.log('[canary] started after the morning check with none today: running it in 3 min');
    setTimeout(() => { if (missedToday(new Date(), expr)) runMorningCheck().catch((err) => console.error('[canary] catch-up failed:', err)); }, 3 * 60_000);
  }
}

/** The daily time in a plain "M H * * *" cron, in minutes after midnight; null for anything else. */
export function cronDailyMinute(expr: string): number | null {
  const m = expr.trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
  return m && Number(m[1]) < 60 && Number(m[2]) < 24 ? Number(m[2]) * 60 + Number(m[1]) : null;
}

/** Past the check's time today (local) and the last check wasn't today. */
export function missedToday(now = new Date(), expr = process.env.CANARY_CRON || '20 8 * * *'): boolean {
  const at = cronDailyMinute(expr);
  if (at == null) return false;
  const tz = getTimezone();
  const [h, m] = now.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).split(':').map(Number);
  if (h * 60 + m < at) return false;
  let last: string | undefined;
  try { last = (JSON.parse(getMemory(GROUP, 'last') ?? '{}') as { at?: string }).at; } catch { last = undefined; }
  if (!last) return true;
  return new Date(last).toLocaleDateString('en-CA', { timeZone: tz }) !== now.toLocaleDateString('en-CA', { timeZone: tz });
}
