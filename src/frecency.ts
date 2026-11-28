// Frecency: people ranked by how often and how recently the owner deals with them. Plain code, no model, computed on
// read. A hit counts by what it was, and fades with a 14-day half-life:
//   ping  2   a text, email or call to or from them (the record, through episode_people)
//   open  1   the owner reached for them: "text Sam", "prep me for Sam", a find_person that landed on them
//             (frecency's own small log below, kept 90 days)
// It changes order only, never what's shown: which Sam comes first when two match, which people lead a recall answer.
// FRECENCY_ENABLED=false: nothing is logged and every score is 0. `forget` clears a person's opens.
import db from './db.js';
import { canonicalPerson } from './people/identity.js';

export const HALF_LIFE_DAYS = 14;
export const LOOK_BACK_DAYS = 90;
export const WEIGHT = { ping: 2, open: 1 } as const;
const DAY = 86_400_000;
export const frecencyOn = (): boolean => (process.env.FRECENCY_ENABLED ?? '').trim().toLowerCase() !== 'false';

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS frecency_opens (
    id INTEGER PRIMARY KEY AUTOINCREMENT, target_type TEXT NOT NULL, target_ref TEXT NOT NULL, at_ms INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS frecency_opens_target ON frecency_opens (target_type, target_ref, at_ms)`);
  ready = true;
}

/** The owner reached for a person. Kept 90 days. Never throws. */
export function noteOpen(type: 'person', ref: string | number, at = Date.now()): void {
  if (!frecencyOn()) return;
  try {
    ensure();
    db.prepare('INSERT INTO frecency_opens (target_type, target_ref, at_ms) VALUES (?, ?, ?)').run(type, String(ref), at);
    db.prepare('DELETE FROM frecency_opens WHERE at_ms < ?').run(at - LOOK_BACK_DAYS * DAY);
    cache = null;
  } catch { /* ordering only: never in the way */ }
}
/** Forget a person's opens (the forget tool). */
export function forgetOpens(ids: number[]): number {
  ensure();
  let n = 0;
  for (const id of ids) n += db.prepare("DELETE FROM frecency_opens WHERE target_type = 'person' AND target_ref = ?").run(String(id)).changes;
  cache = null;
  return n;
}

export const fade = (ageMs: number) => Math.pow(0.5, Math.max(0, ageMs) / (HALF_LIFE_DAYS * DAY));

let cache: { at: number; people: Map<number, number> } | null = null;
const add = (m: Map<number, number>, k: number, w: number, ageMs: number) => m.set(k, (m.get(k) ?? 0) + w * fade(ageMs));

export function scores(now = Date.now()): Map<number, number> {
  if (cache && now - cache.at < 5 * 60_000) return cache.people;
  const people = new Map<number, number>();
  if (!frecencyOn()) return people;
  try {
    ensure();
    const since = now - LOOK_BACK_DAYS * DAY, sinceIso = new Date(since).toISOString();
    const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    for (const r of db.prepare("SELECT target_ref, at_ms FROM frecency_opens WHERE target_type = 'person' AND at_ms >= ?").all(since) as Array<{ target_ref: string; at_ms: number }>) {
      const id = Number(r.target_ref); if (Number.isFinite(id)) add(people, canonicalPerson(id), WEIGHT.open, now - r.at_ms);
    }
    if (has('episode_people') && has('episodes')) {
      for (const r of db.prepare(`SELECT DISTINCT ep.episode_id, ep.person_id, e.t_ref FROM episode_people ep JOIN episodes e ON e.id = ep.episode_id
          WHERE e.t_ref >= ? AND e.deleted_at IS NULL AND e.source IN ('imessage', 'email', 'call')`).all(sinceIso) as Array<{ person_id: number; t_ref: string }>) {
        add(people, canonicalPerson(r.person_id), WEIGHT.ping, now - Date.parse(r.t_ref));
      }
    }
  } catch { /* no record yet */ }
  cache = { at: now, people };
  return people;
}

export const personScore = (id: number | null | undefined, now = Date.now()) => (id == null ? 0 : scores(now).get(canonicalPerson(id)) ?? 0);
/** The same list, the people the owner deals with most and most lately first; ties keep their order. */
export function byFrecency<T>(list: T[], idOf: (x: T) => number, now = Date.now()): T[] {
  if (!frecencyOn() || list.length < 2) return list;
  const s = list.map((x, i) => ({ x, i, v: personScore(idOf(x), now) }));
  return s.sort((a, b) => b.v - a.v || a.i - b.i).map((r) => r.x);
}
export function resetFrecencyCache(): void { cache = null; }
