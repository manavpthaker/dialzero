// Catching up after an outage (the AI service out of credits or down, or the email watcher quiet for hours). When it's
// over, the assistant:
//   - goes back over the missed window's mail in one wider look-back (scripts/inbox-signal-daemon.ts reads lookbackFor());
//   - fills the record from where it stopped (src/memory/episodes-live.ts);
//   - says in one line, in the next check-in, what it caught up on, only when there was something.
// Website jobs that paused for the outage already pick up on their own.
import { getMemory, setMemory, deleteMemory } from './db.js';

const GROUP = 'catch-up';
const DAY = 86_400_000;
/** The look-back after an outage reads up to this many emails (the normal pass: INBOX_SIGNAL_BATCH). */
export const CATCH_UP_MAX = 80;

export interface Outage { kind: 'credits' | 'mail'; since: number; until: number; told?: boolean }

/** An outage ended: the next email pass reads its window wide, and the record fills from where it stopped. */
export function noteOutageOver(kind: Outage['kind'], since: number, until = Date.now()): Outage | null {
  if (!(since > 0) || until - since < 20 * 60_000) return null; // a blip: the normal pass covers it
  const prev = pendingCatchUp();
  const o: Outage = prev ? { kind: prev.kind === kind ? kind : prev.kind, since: Math.min(prev.since, since), until: Math.max(prev.until, until) } : { kind, since, until };
  setMemory(GROUP, 'pending', JSON.stringify(o));
  console.log(`[catch-up] ${kind} outage over (${Math.round((until - since) / 60_000)} min): the next email pass goes back over it`);
  void import('./memory/episodes-live.js').then((m) => m.fillLive()).catch(() => {});
  return o;
}

export function pendingCatchUp(): Outage | null {
  try { const v = getMemory(GROUP, 'pending'); return v ? (JSON.parse(v) as Outage) : null; } catch { return null; }
}

/** The look-back the email pass should run now: wider while an outage is pending. */
export function lookbackFor(now = Date.now()): { days?: number; max?: number } {
  const o = pendingCatchUp();
  if (!o) return {};
  return { days: Math.max(1, Math.ceil((now - o.since) / DAY) + 1), max: CATCH_UP_MAX };
}

/** How long, in plain words: "10h 20m", "45 min". */
export function spanWords(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

/**
 * The email pass ran the wide look-back. Says what it found once, on the first pass, and never claims it read everything:
 * with emails past the cap left ("40 older emails not read yet"), the next passes go on reading them, quietly.
 * `tell` defaults to a line in the next check-in.
 */
export async function catchUpDone(checked: number, found: number, tell?: (line: string) => Promise<void>, left = 0): Promise<string | null> {
  const o = pendingCatchUp();
  if (!o) return null;
  const first = !o.told;
  if (left > 0) setMemory(GROUP, 'pending', JSON.stringify({ ...o, told: true }));
  else deleteMemory(GROUP, 'pending');
  if (!first) return null;
  if (!found && !left) { console.log(`[catch-up] went back over ${checked} emails, nothing new`); return null; }
  const what = o.kind === 'credits' ? 'without the AI service' : 'without reading mail';
  const rest = left > 0 ? `; ${left} older email${left === 1 ? '' : 's'} not read yet` : '';
  const line = found
    ? `Back after ${spanWords(o.until - o.since)} ${what}. I went back over that time's email and picked up ${found} thing${found === 1 ? '' : 's'}${rest}.`
    : `Back after ${spanWords(o.until - o.since)} ${what}. I went back over ${checked} emails from then and found nothing new${rest}.`;
  const send = tell ?? (async (l: string) => { (await import('./checkins.js')).stageSection('catch-up', 'catch-up', l); });
  await send(line).catch(() => {});
  return line;
}
