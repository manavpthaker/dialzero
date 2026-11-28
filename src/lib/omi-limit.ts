// One "Omi is busy" marker for every Omi caller, in the database so a backfill script in its own
// process and the bot's 15-minute sync see the same one (2026-10-31: two October backfills hit
// Omi's 429 limit, and the live sync then failed every pass, so the day itself went unread).
// A 429 sets busy-until (Retry-After, else 10, 20, 40, 60 minutes as they repeat); until then
// no caller sends anything. A success clears the streak.

import { getMemory, setMemory } from '../db.js';

const GROUP = 'omi';

export class OmiBusyError extends Error {
  constructor(public until: number) { super(`Omi is busy (rate limit) until ${new Date(until).toISOString()}`); }
}

const num = (key: string) => Number(getMemory(GROUP, key) ?? '0') || 0;

export function omiBusyUntil(now = Date.now()): number {
  const until = num('busy_until');
  return until > now ? until : 0;
}

/** Throws OmiBusyError while Omi has said "too many requests". */
export function checkOmi(now = Date.now()): void {
  const until = omiBusyUntil(now);
  if (until) throw new OmiBusyError(until);
}

/** A 429 from Omi: wait what it asked, else 10 minutes doubling up to an hour. Returns busy-until. */
export function noteOmi429(retryAfterSec?: number | null, now = Date.now()): number {
  const streak = num('busy_streak');
  const waitMs = retryAfterSec && retryAfterSec > 0 ? retryAfterSec * 1000 : Math.min(10 * 2 ** streak, 60) * 60_000;
  const until = Math.max(now + waitMs, num('busy_until'));
  setMemory(GROUP, 'busy_until', String(until));
  setMemory(GROUP, 'busy_streak', String(streak + 1));
  return until;
}

/** A reply came back: the next 429 starts again at 10 minutes. */
export function noteOmiOk(): void {
  if (num('busy_streak')) setMemory(GROUP, 'busy_streak', '0');
}

/** Does this error (or HTTP status) mean "too many requests"? */
export function isRateLimit(err: unknown): boolean {
  if (err instanceof OmiBusyError) return true;
  const s = err instanceof Error ? err.message : String(err ?? '');
  return /\b429\b|too many requests/i.test(s);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** For background work (backfills): wait out a busy period, up to `maxMs`. False if still busy. */
export async function waitForOmi(maxMs = 2 * 3_600_000, sleepFn: (ms: number) => Promise<unknown> = sleep): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  for (let until = omiBusyUntil(); until; until = omiBusyUntil()) {
    if (until > deadline) return false;
    await sleepFn(Math.max(1000, until - Date.now() + 5_000));
  }
  return true;
}
