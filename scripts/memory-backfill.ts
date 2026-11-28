// Fill the record (episodes) from history, by hand. The live fill (src/memory/episodes-live.ts) starts from the moment
// it first ran; this fills the days before it, then rebuilds the search index. Safe to rerun: unchanged rows are left alone.
// The text history backfill (--texts) reads every text in imessage_log (family-scoped texts and the assistant's own
// chats are never read; tapbacks are skipped; the owner is never a person on their own texts).
// One heavy job at a time: run it alone, niced. It stops under DISK_WATCH_LOW_GB (20) free.
//   nice npm run memory:backfill -- --dry [--days 14] [--texts] [--since 2018-01-01]   on a copy of the database, then deleted
//   nice npm run memory:backfill -- --live [--days 14] [--texts] [--since 2018-01-01]
import { existsSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const dry = process.argv.includes('--dry');
const live = process.argv.includes('--live');
if (dry === live) { console.error('Pass --dry (on a copy) or --live.'); process.exit(2); }
const texts = process.argv.includes('--texts');
const since = arg('since');
const days = Number(arg('days') ?? 14);
const floorGb = Number(process.env.DISK_WATCH_LOW_GB ?? 20);
const freeGb = () => { const s = statfsSync('/'); return (s.bavail * s.bsize) / 1e9; };
if (freeGb() < floorGb) { console.error(`Only ${freeGb().toFixed(1)} GB free (floor ${floorGb} GB). Free some space first.`); process.exit(1); }

let tmp: string | null = null;
const liveDb = process.env.ASSISTANT_DB_PATH || join(process.cwd(), 'assistant.db');
if (dry) {
  tmp = mkdtempSync(join(tmpdir(), 'assistant-record-dry-'));
  const Database = (await import('better-sqlite3')).default;
  const src = new Database(liveDb, { readonly: true, fileMustExist: true });
  await src.backup(join(tmp, 'copy.db'));
  src.close();
  process.env.ASSISTANT_DB_PATH = join(tmp, 'copy.db');
}
const path = process.env.ASSISTANT_DB_PATH || liveDb;
const db = (await import('../src/db.js')).default;
const E = await import('../src/memory/episodes.js');
const S = await import('../src/memory/search.js');
const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
const sizeOf = () => { db.pragma('wal_checkpoint(TRUNCATE)'); return statSync(path).size + (existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0); };
try {
  E.ensureEpisodes();
  const before = { episodes: count('SELECT COUNT(*) n FROM episodes WHERE deleted_at IS NULL'), size: sizeOf() };
  const t0 = Date.now();
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
  const firstId = (t: string, col: string) => E.hasTable(t) ? Math.max(0, Number((db.prepare(`SELECT MIN(id) AS m FROM ${t} WHERE ${col} >= ?`).get(cutoff) as { m: number | null }).m ?? 1) - 1) : 0;
  const fill = texts
    ? E.fillEpisodes(['imessage'], { after: { imessage_log: 0 }, ...(since ? { textsSince: since } : {}) })
    : E.fillEpisodes(undefined, { after: { messages: firstId('messages', 'created_at'), imessage_log: firstId('imessage_log', 'ts'), job_journal: firstId('job_journal', 'at') } });
  const skips = { ...E.textSkips };
  const tagged = E.tagEpisodes();
  const index = S.buildIndex({ full: true });
  const where = texts ? `source = 'imessage'${since ? ` AND t_ref >= '${since.replace(/'/g, '')}'` : ''}` : '1 = 1';
  const report = {
    mode: dry ? 'dry run on a copy (nothing changed)' : 'live',
    range: texts ? (since ? `texts since ${since}` : 'all text history') : `last ${days} days, every source`,
    record: { before: before.episodes, after: count('SELECT COUNT(*) n FROM episodes WHERE deleted_at IS NULL') },
    fill, skipped: skips, tagged, index, ms: Date.now() - t0,
    trust: db.prepare(`SELECT trust, COUNT(*) n FROM episodes WHERE ${where} AND deleted_at IS NULL GROUP BY trust`).all(),
    private: count(`SELECT COUNT(*) n FROM episodes WHERE ${where} AND sensitivity_level = 'private'`),
    byYear: db.prepare(`SELECT substr(t_ref, 1, 4) y, COUNT(*) n FROM episodes WHERE ${where} GROUP BY y ORDER BY y`).all(),
    growthMb: Math.round((sizeOf() - before.size) / 2 ** 20),
    freeGbAfter: Math.round(freeGb() * 10) / 10,
  };
  // Senders no one on file matches: add them to contacts and the next fill links them.
  const unknown = E.hasTable('imessage_log') ? db.prepare(`SELECT l.sender, COUNT(*) n FROM episodes e JOIN imessage_log l ON e.source_ref = 'imessage_log:' || l.id
    WHERE e.source = 'imessage' AND e.trust = 'unknown' GROUP BY l.sender ORDER BY n DESC LIMIT 15`).all() : [];
  console.log(JSON.stringify({ ...report, unknownTop: unknown }, null, 1));
  if (freeGb() < floorGb) console.error(`Free space is now under ${floorGb} GB.`);
} finally {
  db.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
