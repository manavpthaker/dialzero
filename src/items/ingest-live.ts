// Signals in, live. Every 5 minutes the new texts, the owner's chat lines, email loops and Omi conversation parts that
// the record took in (src/memory/episodes.ts) go through ingest (src/items/ingest.ts), in order. ITEMS_INGEST_LIVE:
//   off (the default)  nothing runs;
//   log                every signal is read and what it would do is recorded in ingest_live_log; nothing changes
//                      (`npm run items:ingest-log` shows a day);
//   on                 it applies: evidence on an existing item, a duty closed on proof, the owner's "done", a reopen on a
//                      real new ask, the linker's attaches at its bar, and new items (a maybe stays 'proposed', never on
//                      the owner's list).
// Model calls (reading a message, picking between open items) are capped per day: ITEMS_INGEST_EXTRACT_PER_DAY and
// ITEMS_INGEST_LINK_PER_DAY. At a cap, or when the AI budget or credits are out, the pass holds where it is and the next
// pass picks up there: nothing is skipped. Rows tagged health, money or children, or unsure, run rules only (no model).
// It starts from now: the first pass only sets its place.
import db, { getMemory, setMemory } from '../db.js';
import { parseNumEnv, parseStrEnv } from '../lib/env.js';
import { getTimezone } from '../config.js';
import { todayLocal } from '../lib/time.js';
import { tagText } from '../memory/sensitivity.js';
import * as extract from './extract.js';
import { ingest, setIngestDry, type IngestDeps, type Step } from './ingest.js';
import * as link from './link.js';
import { loadSignal, type Signal } from './signals.js';
import { ensureItems } from './store.js';

const GROUP = 'items-ingest';
export const INGEST_EVERY_MS = 5 * 60_000;
const PER_PASS = 40;
const MAX_TRIES = 3;
/** The record sources it reads. The assistant's own lines and system rows are skipped. */
const SOURCES = ['imessage', 'messages', 'email', 'omi'] as const;
const LOADABLE = /^(?:(?:imessage_log|messages|email_open_loops):\d+|omi:[\w-]+:\d+)$/;
const ACTS_ON = new Set<Signal['source']>(['person', 'owner', 'institution']);

export type IngestMode = 'off' | 'log' | 'on';
export function ingestMode(): IngestMode {
  const v = parseStrEnv('ITEMS_INGEST_LIVE', 'off').trim().toLowerCase();
  return v === 'on' || v === 'true' ? 'on' : v === 'log' ? 'log' : 'off';
}
export const extractCap = () => Math.max(0, Math.round(parseNumEnv('ITEMS_INGEST_EXTRACT_PER_DAY', 150)));
export const linkCap = () => Math.max(0, Math.round(parseNumEnv('ITEMS_INGEST_LINK_PER_DAY', 150)));

export function ensureIngestLive(): void {
  ensureItems();
  db.exec(`CREATE TABLE IF NOT EXISTS ingest_live_log (ref TEXT PRIMARY KEY, episode_rowid INTEGER NOT NULL, signal_at TEXT, processed_at TEXT NOT NULL,
    mode TEXT NOT NULL, outcome TEXT NOT NULL, steps_json TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS ingest_live_log_at ON ingest_live_log (processed_at)');
}

/** Today's model calls, by kind (local day). */
export function callsToday(day = todayLocal()): { extract: number; link: number } {
  try { const v = getMemory(GROUP, `calls:${day}`); if (v) return { extract: 0, link: 0, ...(JSON.parse(v) as { extract?: number; link?: number }) }; } catch { /* none */ }
  return { extract: 0, link: 0 };
}
function addCalls(dx: number, dl: number, day = todayLocal()): void {
  if (!dx && !dl) return;
  const c = callsToday(day);
  setMemory(GROUP, `calls:${day}`, JSON.stringify({ extract: c.extract + dx, link: c.link + dl }));
}

type Budget = () => Promise<{ ok: boolean; why?: string }>;
/** Room left today under both caps, and the AI budget isn't spent. */
async function realBudget(): Promise<{ ok: boolean; why?: string }> {
  const c = callsToday();
  if (c.extract >= extractCap()) return { ok: false, why: `daily cap: ${c.extract} message reads (ITEMS_INGEST_EXTRACT_PER_DAY)` };
  if (c.link >= linkCap()) return { ok: false, why: `daily cap: ${c.link} picks (ITEMS_INGEST_LINK_PER_DAY)` };
  try {
    const { checkTokenBudget } = await import('../lib/token-budget.js');
    const b = await checkTokenBudget('ambient');
    if (!b.ok) return { ok: false, why: b.message };
  } catch { /* no meter: nothing to enforce */ }
  return { ok: true };
}
const OUT_OF_CREDITS = /credit|quota|insufficient|budget|billing/i;

export interface PassResult { started?: boolean; off?: boolean; read: number; acted: number; skipped: number; rulesOnly: number; held?: string; errors: number }
export interface LiveDeps { budget?: Budget; ingest?: (s: Signal, o: IngestDeps) => Promise<Step[]>; mode?: IngestMode }

let running = false;
/** One pass. The first ever pass only sets the cursor (live from now). */
export async function ingestPass(d: LiveDeps = {}): Promise<PassResult> {
  const mode = d.mode ?? ingestMode();
  const out: PassResult = { read: 0, acted: 0, skipped: 0, rulesOnly: 0, errors: 0 };
  if (mode === 'off') return { ...out, off: true };
  ensureIngestLive();
  if (running) return { ...out, held: 'a pass is already running' };
  running = true;
  const saved = getMemory(GROUP, 'rowid');
  try {
    if (saved == null) {
      let head = 0;
      try { head = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM episodes').get() as { m: number }).m; } catch { /* no record yet */ }
      setMemory(GROUP, 'rowid', String(head));
      return { ...out, started: true };
    }
    let cursor = Number(saved) || 0;
    const rows = db.prepare(`SELECT rowid AS rid, source_ref, sensitivity_topic AS topic, title, body_text FROM episodes WHERE rowid > ? AND deleted_at IS NULL AND source IN (${SOURCES.map(() => '?').join(',')}) ORDER BY rowid LIMIT ?`)
      .all(cursor, ...SOURCES, PER_PASS) as Array<{ rid: number; source_ref: string; topic: string | null; title: string | null; body_text: string | null }>;
    const log = db.prepare('INSERT OR REPLACE INTO ingest_live_log (ref, episode_rowid, signal_at, processed_at, mode, outcome, steps_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
    setIngestDry(mode === 'log');
    for (const r of rows) {
      out.read++;
      const sig = LOADABLE.test(r.source_ref) ? loadSignal(r.source_ref) : null;
      if (!sig || !ACTS_ON.has(sig.source) || !sig.text.trim()) { out.skipped++; cursor = r.rid; continue; }
      if (db.prepare('SELECT 1 FROM ingest_live_log WHERE ref = ?').get(sig.ref)) { out.skipped++; cursor = r.rid; continue; }
      // Health, money and children's rows (tagged at intake), and rows the tagger was unsure of: rules only, no model.
      const rulesOnly = !!r.topic || !!tagText(`${r.title ?? ''} ${r.body_text ?? sig.text}`).unsure || !!tagText(sig.text).topic;
      if (!rulesOnly) {
        const b = await (d.budget ?? realBudget)();
        // Held, not skipped: the cursor stays before this signal, so the next pass (or tomorrow) reads it.
        if (!b.ok) { out.held = b.why; break; }
      }
      const x0 = extract.extractCalls, l0 = link.linkCalls;
      try {
        const steps = await (d.ingest ?? ((s, o) => ingest(s, o)))(sig, { rulesOnly });
        log.run(sig.ref, r.rid, sig.at, new Date().toISOString(), mode, `${rulesOnly ? 'rules-only:' : ''}${outcomeOf(steps)}`, JSON.stringify(steps));
        out.acted++;
        if (rulesOnly) out.rulesOnly++;
      } catch (err) {
        const why = String((err as Error)?.message ?? err).slice(0, 200);
        // Out of credits or over budget: hold here, no try counted.
        if (OUT_OF_CREDITS.test(why)) { out.held = why; addCalls(extract.extractCalls - x0, link.linkCalls - l0); break; }
        out.errors++;
        // A failed model call holds the pass here and is tried again next pass; after 3 failed passes it's logged as an
        // error and the pass moves on, so one bad message can't stall everything behind it.
        const tries = Number(getMemory(GROUP, `tries:${sig.ref}`) ?? 0) + 1;
        if (tries < MAX_TRIES) { setMemory(GROUP, `tries:${sig.ref}`, String(tries)); out.held = `retry ${tries}/${MAX_TRIES}: ${why}`; addCalls(extract.extractCalls - x0, link.linkCalls - l0); break; }
        log.run(sig.ref, r.rid, sig.at, new Date().toISOString(), mode, 'error', JSON.stringify([{ why }]));
      }
      addCalls(extract.extractCalls - x0, link.linkCalls - l0);
      cursor = r.rid;
    }
    setMemory(GROUP, 'rowid', String(cursor));
    return out;
  } finally {
    setIngestDry(false);
    running = false;
  }
}
function outcomeOf(steps: Step[]): string {
  const a = new Set(steps.map((s) => s.action));
  for (const k of ['close', 'close_duty', 'attach', 'nudge', 'create', 'proof_kept', 'did_you_mean'] as const) if (a.has(k)) return k;
  return 'none';
}

/** One local day of the log, in plain lines: what it did (or in log mode, would have done). */
export function daySummary(day = todayLocal()): string {
  ensureIngestLive();
  const rows = db.prepare('SELECT ref, mode, outcome, steps_json, processed_at FROM ingest_live_log ORDER BY processed_at').all() as Array<{ ref: string; mode: string; outcome: string; steps_json: string | null; processed_at: string }>;
  const mine = rows.filter((r) => { try { return new Date(r.processed_at).toLocaleDateString('en-CA', { timeZone: getTimezone() }) === day; } catch { return r.processed_at.startsWith(day); } });
  const count: Record<string, number> = {};
  const lines: string[] = [];
  for (const r of mine) {
    count[r.outcome] = (count[r.outcome] ?? 0) + 1;
    let steps: Step[] = [];
    try { steps = JSON.parse(r.steps_json ?? '[]') as Step[]; } catch { /* none */ }
    for (const s of steps) if (s.action !== 'none') lines.push(`- ${s.action}: ${s.why}${s.item ? ` (item ${s.item.slice(-8)})` : ''} [${r.ref}${r.mode === 'log' ? ', log only' : ''}]`);
  }
  const c = callsToday(day);
  return [`Signals ${mine.length}: ${Object.entries(count).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, `Model calls: ${c.extract} reads (cap ${extractCap()}), ${c.link} picks (cap ${linkCap()}).`, ...lines].join('\n');
}

let timer: ReturnType<typeof setInterval> | null = null;
/** Gated start key `items-ingest` (memory module). Off unless ITEMS_INGEST_LIVE is log or on. */
export function startIngestLive(): void {
  if (timer) return;
  if (ingestMode() === 'off') { console.log('[items-ingest] off (ITEMS_INGEST_LIVE=log or on to start)'); return; }
  const run = async () => {
    try {
      const r = await ingestPass();
      if (r.started) console.log(`[items-ingest] ${ingestMode()} mode, live from now`);
      else if (r.acted || r.errors || r.held) console.log(`[items-ingest] ${r.acted} read (${r.rulesOnly} rules only), ${r.errors} errors${r.held ? `, held: ${r.held}` : ''}`);
    } catch (err) { console.error('[items-ingest] pass:', err); }
  };
  timer = setInterval(() => { void run(); }, INGEST_EVERY_MS);
  timer.unref?.();
  // After the record's first fill (2 min), so the cursor starts behind fresh rows.
  setTimeout(() => { void run(); }, 3 * 60_000).unref?.();
}
