// Proof before promises: the assistant says "on it", "back on it", "still on it" or "I'm booking" only while work for
// that job is really running, with a heartbeat under 60 seconds old ("Back on it, opening the site" with no browser
// run at all reads as a promise nobody is keeping). Live browser runs beat while they hold the browser, a live call
// counts on its own, and job updates that claim live work are checked against those beats before they're texted.
import db from '../db.js';

const beats = new Map<string, number>();
export const LIVE_MS = 60_000;

/** This work is running right now ("job:12", "action:613", "errand:4"). */
export function beat(...refs: Array<string | null | undefined>): void {
  const now = Date.now();
  for (const r of refs) if (r) beats.set(r, now);
}
/** Ended: its beat stops counting straight away. */
export function stopBeat(...refs: Array<string | null | undefined>): void {
  for (const r of refs) if (r) beats.delete(r);
}

/** Running now: a beat in the last minute, or a call on the line. */
export function isLive(ref: string, now = Date.now()): boolean {
  const at = beats.get(ref);
  if (at != null && now - at < LIVE_MS) return true;
  const m = ref.match(/^errand:(\d+)$/);
  if (m) {
    try { return !!db.prepare("SELECT 1 FROM errands WHERE id = ? AND status = 'active' AND call_state IS NOT NULL AND call_state != ''").get(Number(m[1])); } catch { return false; }
  }
  return false;
}

/**
 * The work a key stands for: the key itself, a job's ref (its action), and an action's jobs. Job-update keys
 * ("web-task:N", "booking:N") stand for action N.
 */
export function workRefs(key: string): string[] {
  const out = new Set<string>([key]);
  const k = key.match(/^(?:web-task|booking):(\d+)$/);
  if (k) out.add(`action:${k[1]}`);
  const q = <T>(sql: string, ...a: unknown[]): T[] => { try { return db.prepare(sql).all(...a) as T[]; } catch { return []; } };
  for (const r of [...out]) {
    if (/^action:\d+$/.test(r)) for (const j of q<{ id: number }>('SELECT id FROM jobs WHERE ref = ?', r)) out.add(`job:${j.id}`);
    const j = r.match(/^job:(\d+)$/);
    if (j) for (const x of q<{ ref: string | null }>('SELECT ref FROM jobs WHERE id = ?', Number(j[1]))) if (x.ref) out.add(x.ref);
  }
  return [...out];
}

// A sentence that says work is going on now: "Back on it", "Still on it", "On it", "I'm booking …", "The job is opening …".
const CLAIM = /\b(?:(?:back|still|i'm|i am) on it|^on it\b|working on it(?: now)?|i'm (?:booking|calling|opening|checking|trying|working on|running)|\b(?:is|are) (?:now )?(?:opening|booking|checking|calling|running|working on|trying))\b/i;
const SENTENCES = /(?<!\b(?:Dr|Mr|Mrs|Ms|St|vs|No)\.)(?<=[.!?])\s+|\n+/;

/**
 * A line with a claim of live work, checked: when nothing for the key's work has beaten in the last minute, each
 * claim sentence goes and the line says what's true. Lines with no claim pass as they are.
 */
export function provenLine(text: string, key: string, now = Date.now()): string {
  const parts = text.split(SENTENCES);
  if (!parts.some((p) => CLAIM.test(p.trim()))) return text;
  if (workRefs(key).some((r) => isLive(r, now))) return text;
  const kept = parts.filter((p) => p.trim() && !CLAIM.test(p.trim())).join(' ').trim();
  const truth = 'Nothing is running for this right now.';
  return kept ? `${truth} ${kept}` : truth;
}
