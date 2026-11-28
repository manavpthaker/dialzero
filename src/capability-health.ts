// Daily checks on everything the assistant needs to act, start to finish, kept in capability_health. A red check
// leads the morning check-in and goes into every owner reply's context, so the assistant says so up front instead
// of promising what can't happen (an AI account out of credits drops every call, and nothing else says so).
//   call / signed_in_browse  the morning check (canary.ts, CANARY_ENABLED): a practice call and a signed-in practice website job
//   browse                   from the same website job: did the browser run at all
//   email_in                 the email watcher checked in within two hours (email-watcher module)
//   morning_checkin          this morning's check-in went out (or had nothing to say)
//   openai / anthropic       the AI accounts answer (a one-token call each, only for a key that is set)
// Only checks that apply to this setup count (see expectedChecks). No LLM beyond the two one-token probes.
import { rebootLine } from './reboot-watch.js';
import db, { getMemory } from './db.js';
import { getBotName, getTimezone } from './config.js';
import { isOwnedOn } from './modules.js';
import { excuseAlert, report as selfAlert } from './items/self-alerts.js';

export type Check = 'call' | 'browse' | 'signed_in_browse' | 'email_in' | 'morning_checkin' | 'openai' | 'anthropic';
/** The owner's words for each check. */
export function checkWords(c: Check): string {
  const words: Record<Check, string> = {
    call: 'Phone calls', browse: 'Website jobs', signed_in_browse: 'Signed-in websites', email_in: 'Email coming in',
    morning_checkin: 'The morning check-in', openai: 'The OpenAI account (calls and transcription)', anthropic: `${getBotName()}'s AI (Anthropic credits)`,
  };
  return words[c] ?? c;
}
const PLURAL = new Set<Check>(['call', 'browse', 'signed_in_browse']);
/** "Phone calls aren't working" / "Email coming in isn't working". */
const notWorking = (c: Check) => `${checkWords(c)} ${PLURAL.has(c) ? "aren't" : "isn't"} working`;
const ALL: Check[] = ['call', 'browse', 'signed_in_browse', 'email_in', 'morning_checkin', 'openai', 'anthropic'];
export interface Health { check: Check; ok: boolean; detail: string; at: string }

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS capability_health (id INTEGER PRIMARY KEY AUTOINCREMENT, "check" TEXT NOT NULL, ok INTEGER NOT NULL,
    detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL DEFAULT (datetime('now')), excused TEXT, excused_by TEXT);
    CREATE INDEX IF NOT EXISTS capability_health_check ON capability_health ("check", id)`);
  ready = true;
}

// Back after being red: the email watcher's missed window gets a wide look-back, and the record fills (src/catch-up.ts).
const OUTAGE_KIND: Partial<Record<Check, 'mail' | 'credits'>> = { email_in: 'mail', openai: 'credits', anthropic: 'credits' };

export function record(check: Check, ok: boolean, detail = ''): void {
  ensure();
  let redSince: string | null = null;
  if (OUTAGE_KIND[check] && ok) {
    const prev = db.prepare('SELECT ok FROM capability_health WHERE "check" = ? ORDER BY id DESC LIMIT 1').get(check) as { ok: number } | undefined;
    if (prev && !prev.ok) redSince = (db.prepare('SELECT MIN(at) AS at FROM capability_health WHERE "check" = ? AND ok = 0 AND id > COALESCE((SELECT MAX(id) FROM capability_health WHERE "check" = ? AND ok = 1), 0)').get(check, check) as { at: string | null }).at;
  }
  db.prepare('INSERT INTO capability_health ("check", ok, detail) VALUES (?, ?, ?)').run(check, ok ? 1 : 0, detail.replace(/\s+/g, ' ').slice(0, 300));
  // One standing item per check on the assistant's own list (src/items/self-alerts.ts), closed when it's green.
  selfAlert({ check: `cap:${check}`, title: notWorking(check), ok, detail: detail || (ok ? 'the check passed' : 'the daily check failed') });
  if (redSince) {
    // The email watcher was quiet a while before its check turned red ("hasn't checked in for over two hours").
    const since = Date.parse(`${redSince.replace(' ', 'T')}Z`) - (check === 'email_in' ? 2 * 3_600_000 : 0);
    const kind = OUTAGE_KIND[check]!;
    void import('./catch-up.js').then((c) => c.noteOutageOver(kind, since)).catch(() => {});
  }
}

/** The newest result of each check. */
export function latest(): Health[] {
  ensure();
  return (db.prepare(`SELECT h."check" AS c, h.ok, h.detail, h.at FROM capability_health h JOIN (SELECT "check", MAX(id) AS id FROM capability_health GROUP BY "check") x ON x.id = h.id ORDER BY h."check"`).all() as Array<{ c: Check; ok: number; detail: string; at: string }>)
    .map((r) => ({ check: r.c, ok: !!r.ok, detail: r.detail, at: r.at }));
}

const sqlMs = (at: string) => Date.parse(`${at.replace(' ', 'T')}Z`);

/** Red now: the newest result failed, within the last two days. */
export function reds(now = Date.now()): Health[] {
  return latest().filter((h) => !h.ok && now - sqlMs(h.at) < 2 * 86_400_000);
}

/** "Phone calls aren't working: OpenAI says the account is out of credits." One line per red check, a reboot first. */
export function redLines(now = Date.now()): string[] {
  const lines = reds(now).map((h) => `${notWorking(h.check)}: ${h.detail || 'the daily check failed'}`);
  const miss = missedMorningCheck(now);
  let boot: string | null = null;
  try { boot = rebootLine(now); } catch { /* no reboot record */ }
  return [...(boot ? [boot] : []), ...(miss ? [miss] : []), ...lines];
}

const when = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: getTimezone(), weekday: 'short', hour: 'numeric', minute: '2-digit' });

/**
 * The dead-man switch: the Mac can reboot and sit at the login screen, so the morning check never runs and nothing
 * says so. With the morning check on, no result in the last 26 hours is itself a red line.
 */
export const MISSED_AFTER_MS = 26 * 3_600_000;
export function missedMorningCheck(now = Date.now()): string | null {
  if (process.env.CANARY_ENABLED !== 'true') return null;
  ensure();
  const row = db.prepare(`SELECT MAX(at) AS at FROM capability_health WHERE "check" IN ('call', 'signed_in_browse')`).get() as { at: string | null };
  if (!row.at) return null;
  const last = sqlMs(row.at);
  if (now - last < MISSED_AFTER_MS) return null;
  return `The morning check didn't run (last ran ${when(last)}), so calls and sign-ins aren't checked today`;
}

/**
 * Mark one red row as a flaw in the check itself, not in the assistant (say the signed-in check rotated to a site
 * with no sign-in). A reason AND the owner's OK are required: it is never silent and never set by the assistant on
 * its own (`npm run health -- --excuse <id> "why"` is the owner's OK). The row stays; it leaves the green-day count
 * and is listed wherever the count is shown.
 */
export function excuse(id: number, why: string, okBy: 'owner'): boolean {
  ensure();
  if (!why.trim() || okBy !== 'owner') return false;
  const done = db.prepare('UPDATE capability_health SET excused = ?, excused_by = ? WHERE id = ? AND ok = 0 AND excused IS NULL').run(why.trim().slice(0, 300), okBy, id).changes === 1;
  // Its standing item leaves the owner's list for 24 hours.
  const row = done ? db.prepare('SELECT "check" AS c FROM capability_health WHERE id = ?').get(id) as { c: string } | undefined : undefined;
  if (row) excuseAlert(`cap:${row.c}`, why.trim(), 'owner');
  return done;
}

/** Excused reds in the last N days, for the green-day report and the morning check-in. */
export function excusedChecks(days = 3, now = Date.now()): Array<{ id: number; check: string; at: string; why: string; okBy: string }> {
  ensure();
  const since = new Date(now - days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
  return (db.prepare('SELECT id, "check" AS c, at, excused, excused_by FROM capability_health WHERE excused IS NOT NULL AND at >= ? ORDER BY id').all(since) as Array<{ id: number; c: string; at: string; excused: string; excused_by: string | null }>)
    .map((r) => ({ id: r.id, check: r.c, at: r.at, why: r.excused, okBy: r.excused_by ?? 'unknown' }));
}

/** greenDays with its excuses listed, so a green streak that leans on an excuse says so. */
export function greenDaysReport(n = 3, now = Date.now()): { green: boolean; excused: ReturnType<typeof excusedChecks> } {
  return { green: greenDays(n, now), excused: excusedChecks(n, now) };
}

/** "1 check excused: …" lines for the morning check-in. */
export function excusedLines(now = Date.now()): string[] {
  const ex = excusedChecks(1, now);
  if (!ex.length) return [];
  return [`${ex.length} check${ex.length === 1 ? '' : 's'} excused: ${ex.map((e) => `${ALL.includes(e.check as Check) ? checkWords(e.check as Check) : e.check} (${e.why.slice(0, 120)}; OK'd by the ${e.okBy})`).join(' · ')}`];
}

/** The checks that apply to this setup: a key that is set, a module that is on. */
export function expectedChecks(env: NodeJS.ProcessEnv = process.env): Check[] {
  const on = (kind: 'start' | 'daemons', key: string) => { try { return isOwnedOn(kind, key); } catch { return false; } };
  const out: Check[] = [];
  const canary = env.CANARY_ENABLED === 'true' && on('start', 'canary');
  if (canary && env.PHONE_PUBLIC_URL?.trim()) out.push('call');
  if (canary && env.CANARY_SITES?.trim()) out.push('browse', 'signed_in_browse');
  if (on('daemons', 'inbox-signal-daemon') && env.INBOX_SIGNAL_ENABLED === 'true') out.push('email_in');
  if (on('start', 'checkins')) out.push('morning_checkin');
  if (env.OPENAI_API_KEY?.trim()) out.push('openai');
  if (env.ANTHROPIC_API_KEY?.trim()) out.push('anthropic');
  return out;
}

/** Green for N days running: every check that applies has results in the window and none failed. */
export function greenDays(n = 3, now = Date.now(), expected = expectedChecks()): boolean {
  ensure();
  const since = new Date(now - n * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
  // An excuse counts only with an OK (excused_by): a reason alone isn't enough.
  const rows = db.prepare('SELECT "check" AS c, ok FROM capability_health WHERE at >= ? AND (excused IS NULL OR excused_by IS NULL)').all(since) as Array<{ c: string; ok: number }>;
  if (!(rows.length > 0 && rows.every((r) => r.ok) && expected.every((c) => rows.some((r) => r.c === c)))) return false;
  // With the morning check on, each day needs its own: a day it never ran is not a green day.
  if (!expected.includes('call') && !expected.includes('signed_in_browse')) return true;
  const iso = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
  const has = db.prepare(`SELECT 1 FROM capability_health WHERE "check" IN ('call', 'signed_in_browse') AND at >= ? AND at < ? LIMIT 1`);
  for (let i = 0; i < n; i++) if (!has.get(iso(now - (i + 1) * 86_400_000), iso(now - i * 86_400_000))) return false;
  return true;
}

// ── The quick checks (no call, no browser): run before the morning check-in and with the morning check ──────────

type Probe = () => Promise<{ ok: boolean; detail: string }>;
const realOpenAi: Probe = async () => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { ok: false, detail: 'no OpenAI key set' };
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.OPENAI_PROBE_MODEL || 'gpt-4o-mini', max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }), signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return { ok: true, detail: '' };
    const j = await r.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    const code = j.error?.code ?? String(r.status);
    return { ok: false, detail: /quota|credit/.test(code) ? 'OpenAI says the account is out of credits (add credits at platform.openai.com, Billing)' : `OpenAI answered ${code}` };
  } catch (err) { return { ok: false, detail: `couldn't reach OpenAI (${err instanceof Error ? err.message.slice(0, 80) : 'error'})` }; }
};
// A one-token call says whether the key works and the account has credits. (The balance itself isn't readable with this key.)
const realAnthropic: Probe = async () => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { ok: false, detail: 'no Anthropic key set' };
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.ANTHROPIC_PROBE_MODEL || process.env.CLAUDE_FAST_MODEL || 'claude-haiku-4-5', max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }), signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return { ok: true, detail: '' };
    const j = await r.json().catch(() => ({})) as { error?: { type?: string; message?: string } };
    const msg = j.error?.message ?? String(r.status);
    return { ok: false, detail: /credit balance|purchase credits|billing/i.test(msg) ? 'Anthropic says the account is out of credits (add credits at console.anthropic.com, Plans & Billing; turn on auto-reload)' : `Anthropic answered ${r.status}: ${msg.slice(0, 80)}` };
  } catch (err) { return { ok: false, detail: `couldn't reach Anthropic (${err instanceof Error ? err.message.slice(0, 80) : 'error'})` }; }
};
let anthropicProbe: Probe = realAnthropic;
/** Tests swap the Anthropic probe. */
export function setAnthropicProbe(fn: Probe | null): void { anthropicProbe = fn ?? realAnthropic; }
let openAiProbe: Probe = realOpenAi;
/** Tests swap the OpenAI probe. */
export function setOpenAiProbe(fn: Probe | null): void { openAiProbe = fn ?? realOpenAi; }

const fresh = (iso: string | null | undefined, ms: number, now: number) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) && now - t < ms; };

export async function quickChecks(now = Date.now(), expected = expectedChecks()): Promise<Health[]> {
  if (expected.includes('openai')) { const o = await openAiProbe(); record('openai', o.ok, o.detail); }
  if (expected.includes('anthropic')) { const a = await anthropicProbe(); record('anthropic', a.ok, a.detail); }
  if (expected.includes('email_in')) {
    const ok = fresh(getMemory('system', 'inbox-signal-daemon_last_tick'), 2 * 3_600_000, now);
    record('email_in', ok, ok ? '' : "the email watcher hasn't checked in for over two hours");
  }
  return latest();
}

/** The morning check-in went out, or had nothing to say (run after it). */
export function recordMorningCheckin(ok: boolean, detail = ''): void { record('morning_checkin', ok, detail); }

/** The morning check's two runs, in these terms. Either can be skipped (no public phone URL, no CANARY_SITES). */
export function recordMorningCheck(call: { ok: boolean; detail: string } | null, web: { ok: boolean; detail: string; site: string } | null): void {
  if (call) record('call', call.ok, call.ok ? '' : call.detail);
  if (!web) return;
  record('signed_in_browse', web.ok, web.ok ? '' : `${web.site}: ${web.detail}`);
  const noBrowser = /browser (?:tools?|navigation)[^.]*(?:aren't|isn't|not) available|no browser tool|chrome isn't connected/i.test(web.detail);
  record('browse', web.ok || !noBrowser, web.ok || !noBrowser ? '' : 'the browser tools never reached the job');
}

/** For every owner reply's context: what's broken, ahead of everything else. '' when all is well. */
export function healthBlock(now = Date.now()): string {
  let lines: string[] = [];
  try { lines = redLines(now); } catch { return ''; }
  if (!lines.length) return '';
  return `NOT WORKING RIGHT NOW (today's checks): ${lines.join(' · ')}. If the owner's ask depends on one of these, say so first, in one plain line, and offer what still works. Never say you're doing it.`;
}
