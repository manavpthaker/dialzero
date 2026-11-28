// The record fills live. Every EPISODES_INTERVAL_MIN (5) minutes, each source's new rows go into `episodes`
// (src/memory/episodes.ts, no model) and the search index takes the new and changed ones (src/memory/search.ts).
// The big id-keyed tables read from a saved cursor; the small ones are read whole, and an unchanged row is left alone
// (content_hash), so a pass costs little. Once a day the index is rebuilt whole (names on file may have changed).
// It starts from now. Older history goes in only by hand: `npm run memory:backfill` (and `memory:backfill-texts`).
// EPISODES_ENABLED=false turns it off.
import { getMemory, setMemory } from '../db.js';
import { parseBoolEnv, parseNumEnv } from '../lib/env.js';
import { cursorHeads, ensureEpisodes, fillEpisodes, tagEpisodes, type CursorTable } from './episodes.js';
import { buildIndex } from './search.js';

const GROUP = 'episodes-live';
const FULL_EVERY_MS = 24 * 3_600_000;

export function savedCursors(): Partial<Record<CursorTable, number>> | null {
  try { const v = getMemory(GROUP, 'cursors'); return v ? (JSON.parse(v) as Partial<Record<CursorTable, number>>) : null; } catch { return null; }
}

/** One pass. The first ever pass only sets the cursors (live from now). Returns rows written. */
export function fillLive(now = Date.now()): { inserted: number; updated: number; indexed: number; started?: boolean } {
  ensureEpisodes();
  const heads = cursorHeads();
  const from = savedCursors();
  if (!from) { setMemory(GROUP, 'cursors', JSON.stringify(heads)); return { inserted: 0, updated: 0, indexed: 0, started: true }; }
  const out = fillEpisodes(undefined, { after: from });
  // Rows written before the tagger (and any it missed) are tagged here; after the first pass this finds none.
  tagEpisodes();
  // Heads were read before the pass: a row written during it is read again next time, and the key keeps it once.
  setMemory(GROUP, 'cursors', JSON.stringify(heads));
  const lastFull = Number(getMemory(GROUP, 'full_index_at') ?? 0);
  const full = !(now - lastFull < FULL_EVERY_MS);
  const idx = buildIndex({ full });
  if (full) setMemory(GROUP, 'full_index_at', String(now));
  let inserted = 0, updated = 0;
  for (const r of Object.values(out)) { inserted += r.inserted; updated += r.updated; }
  return { inserted, updated, indexed: idx.added + idx.updated };
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startEpisodesLive(): void {
  if (timer || !parseBoolEnv('EPISODES_ENABLED', true)) return;
  const run = () => {
    try {
      const r = fillLive();
      if (r.started) console.log('[episodes] live from now');
      else if (r.inserted || r.updated) console.log(`[episodes] ${r.inserted} new, ${r.updated} changed, ${r.indexed} indexed`);
    } catch (err) { console.error('[episodes] fill:', err); }
  };
  timer = setInterval(run, Math.max(1, parseNumEnv('EPISODES_INTERVAL_MIN', 5)) * 60_000);
  timer.unref?.();
  setTimeout(run, 2 * 60_000).unref?.();
}
