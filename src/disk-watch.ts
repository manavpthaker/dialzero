// This Mac's disk. A full disk breaks everything at once: the database can't write, updates can't download, and a
// git fetch that fails for lack of space leaves a multi-gigabyte temporary pack behind, so the next one makes it
// worse. Two things stop that: a text as space runs low (once per drop, louder when critical), and clearing packs
// a dead fetch left behind in the assistant's own checkout. No LLM.
// The list entry is one standing item (src/items/self-alerts.ts, check `disk`, the owner's fix): opened at the first
// drop, updated as each whole GB goes, closed once space is back above the re-arm line. The texts are unchanged.

import { readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMemory, setMemory } from './db.js';
import { sendInterrupt } from './cos-outbound.js';
import { report as selfAlert } from './items/self-alerts.js';

const GROUP = 'disk_watch';
const EVERY_MS = 10 * 60_000;
const LOW_GB = () => Number(process.env.DISK_WATCH_LOW_GB || 20);
const CRITICAL_GB = () => Number(process.env.DISK_WATCH_CRITICAL_GB || 3);
/** Back above this before it can warn again, so hovering around the line doesn't repeat. */
const CLEAR_GB = () => LOW_GB() + 3;
/** A running fetch writes its pack for minutes, not hours. Older than this, the fetch is gone. */
const STALE_PACK_MS = 6 * 3_600_000;
const OWN_CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), '..');

export type DiskLevel = 'ok' | 'low' | 'critical';
const RANK: Record<DiskLevel, number> = { ok: 0, low: 1, critical: 2 };

export interface DiskDeps {
  freeGb: () => number;
  send: (text: string, level: DiskLevel) => Promise<unknown>;
  packDirs: () => string[];
  now: () => number;
}

const realDeps: DiskDeps = {
  freeGb: () => { const s = statfsSync('/'); return (s.bavail * s.bsize) / 1e9; },
  // Only critical breaks through quiet hours: the assistant stops working when the disk fills. The low heads-up
  // waits for the next check-in like any other decision.
  send: (text, level) => level === 'critical'
    ? sendInterrupt({ source: 'disk-watch', subject: 'disk:critical', kind: 'time-critical', text, bypass: 'operator-alarm' })
    : sendInterrupt({ source: 'disk-watch', subject: 'disk:low', kind: 'decision', text }),
  packDirs: () => [join(OWN_CHECKOUT, '.git', 'objects', 'pack')],
  now: () => Date.now(),
};

export interface ClearedEntry { at: string; what: 'leftover'; files: number; gb: number }

/** What was cleared, for the record (last 50). */
export function logCleared(what: ClearedEntry['what'], files: number, gb: number, now = Date.now()): void {
  let log: ClearedEntry[] = [];
  try { log = JSON.parse(getMemory(GROUP, 'cleared_log') ?? '[]'); } catch { /* start over */ }
  log.push({ at: new Date(now).toISOString(), what, files, gb: Math.round(gb * 100) / 100 });
  setMemory(GROUP, 'cleared_log', JSON.stringify(log.slice(-50)));
}

export function clearedSince(sinceMs: number): ClearedEntry[] {
  try { return (JSON.parse(getMemory(GROUP, 'cleared_log') ?? '[]') as ClearedEntry[]).filter((e) => Date.parse(e.at) >= sinceMs); } catch { return []; }
}

/** Temporary packs only, and only ones long past any running fetch. Real packs are never touched. */
export function clearStalePacks(dirs: string[], now: number): { files: number; gb: number } {
  let files = 0;
  let bytes = 0;
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith('tmp_pack_')) continue;
      const path = join(dir, name);
      try {
        const st = statSync(path);
        if (now - st.mtimeMs < STALE_PACK_MS) continue;
        rmSync(path, { force: true });
        files++;
        bytes += st.size;
      } catch (err) { console.warn('[disk-watch] could not clear', name, err); }
    }
  }
  return { files, gb: bytes / 1e9 };
}

export async function runDiskWatch(deps: DiskDeps = realDeps): Promise<{ level: DiskLevel; freeGb: number; cleared: number; sent: boolean }> {
  const cleared = clearStalePacks(deps.packDirs(), deps.now());
  if (cleared.files) {
    console.log(`[disk-watch] cleared ${cleared.files} leftover git download(s), ${cleared.gb.toFixed(1)} GB`);
    logCleared('leftover', cleared.files, cleared.gb, deps.now());
  }
  const freeGb = deps.freeGb();
  const level: DiskLevel = freeGb < CRITICAL_GB() ? 'critical' : freeGb < LOW_GB() ? 'low' : 'ok';
  const last = (getMemory(GROUP, 'level') as DiskLevel | undefined) ?? 'ok';
  let sent = false;
  if (RANK[level] > RANK[last]) {
    const free = freeGb < 1 ? `${Math.round(freeGb * 1000)} MB` : `${freeGb.toFixed(1)} GB`;
    await deps.send(level === 'critical'
      ? `This Mac has only ${free} free. The assistant will start failing when it runs out, so this needs clearing now (Downloads, old backups, the Trash).`
      : `This Mac is down to ${free} free. Worth clearing some space before it runs out (Downloads, old backups, the Trash).`, level);
    sent = true;
  }
  // Its item: red at a drop and at each whole GB after it; green only once it has really recovered.
  if (level !== 'ok') {
    const gb = String(Math.floor(freeGb));
    if (RANK[level] > RANK[last] || getMemory(GROUP, 'item_gb') !== gb) {
      selfAlert({ check: 'disk', title: 'Free up space on this Mac', ok: false, owners: true, detail: `${freeGb.toFixed(1)} GB free, needs ${LOW_GB()}`, at: new Date(deps.now()).toISOString() });
      setMemory(GROUP, 'item_gb', gb);
    }
  } else if (freeGb >= CLEAR_GB()) {
    selfAlert({ check: 'disk', title: '', ok: true, detail: `${freeGb.toFixed(1)} GB free`, at: new Date(deps.now()).toISOString() });
    if (getMemory(GROUP, 'item_gb')) setMemory(GROUP, 'item_gb', '');
  }
  // Keep the worse level until it has really recovered.
  if (RANK[level] > RANK[last] || freeGb >= CLEAR_GB()) setMemory(GROUP, 'level', level);
  return { level, freeGb, cleared: cleared.files, sent };
}

export function startDiskWatch(): void {
  if (process.env.DISK_WATCH_ENABLED === 'false') return;
  const tick = () => { runDiskWatch().catch((err) => console.error('[disk-watch] failed:', err)); };
  tick();
  setInterval(tick, EVERY_MS).unref();
}
