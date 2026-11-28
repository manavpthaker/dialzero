// Omi's live transcript feed, step 1: receive and log only.
// While the Omi app is listening, Omi's cloud POSTs each batch of newly transcribed segments to
// https://<public path to this Mac>/omi/live/<OMI_LIVE_SECRET>?session_id=…&uid=… (a public HTTPS
// path such as Tailscale Funnel or another tunnel, forwarded to the voice server). Omi doesn't sign
// these, so the long secret in the path is the only gate, and it never reaches a log line. With no
// secret set (or one shorter than 24 characters) every request is refused.
// Rows are kept OMI_LIVE_KEEP_H (48) hours so a real day can be measured (`npm run -s omi-live -- stats`):
// how big the batches are, how often they come, and how well "you" and the speaker ids hold.
// Codes and passwords are masked before a line is stored. Nothing here calls a model, texts anyone
// or writes anywhere but omi_live_segments.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import db from './db.js';
import { getBotName } from './config.js';
import { maskSecrets } from './lib/redact.js';

export const OMI_LIVE_PREFIX = '/omi/live/';
const MAX_BODY = 512 * 1024;
const KEEP_H = () => Number(process.env.OMI_LIVE_KEEP_H || 48);

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS omi_live_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    seg_key TEXT NOT NULL,
    text TEXT NOT NULL,
    speaker TEXT,
    speaker_id INTEGER,
    is_user INTEGER,
    start_s REAL,
    end_s REAL,
    batch INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    UNIQUE (session_id, seg_key))`);
  db.exec('CREATE INDEX IF NOT EXISTS omi_live_by_time ON omi_live_segments (received_at)');
  ready = true;
}

export interface LiveSegment { text: string; speaker?: string; speakerId?: number; isUser?: boolean; start?: number; end?: number }

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/** Omi sends a bare array; some versions wrap it as {segments: [...]}. Anything without words is dropped. */
export function parseSegments(body: unknown): LiveSegment[] {
  const list = Array.isArray(body) ? body : Array.isArray((body as { segments?: unknown })?.segments) ? (body as { segments: unknown[] }).segments : [];
  const out: LiveSegment[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const text = typeof r.text === 'string' ? r.text.trim() : '';
    if (!text) continue;
    out.push({
      text,
      speaker: typeof r.speaker === 'string' ? r.speaker : undefined,
      speakerId: num(r.speakerId ?? r.speaker_id),
      isUser: typeof r.is_user === 'boolean' ? r.is_user : typeof r.isUser === 'boolean' ? r.isUser : undefined,
      start: num(r.start),
      end: num(r.end),
    });
  }
  return out;
}

/** Constant-time check of the path secret. Off (always false) until OMI_LIVE_SECRET is 24+ characters. */
export function secretMatches(given: string): boolean {
  const want = process.env.OMI_LIVE_SECRET?.trim() || '';
  if (want.length < 24 || !given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}

/** The same segment sent twice (Omi re-sends while it refines) is kept once, by start time and words. */
function segKey(start: number | undefined, text: string): string {
  return `${start ?? ''}|${createHash('sha1').update(text).digest('hex').slice(0, 12)}`;
}

let batchNo = 0;
export function recordBatch(sessionId: string, segs: LiveSegment[], now = Date.now()): number {
  ensure();
  const batch = ++batchNo;
  const ins = db.prepare(`INSERT OR IGNORE INTO omi_live_segments
    (session_id, seg_key, text, speaker, speaker_id, is_user, start_s, end_s, batch, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  db.transaction(() => {
    db.prepare('DELETE FROM omi_live_segments WHERE received_at < ?').run(now - KEEP_H() * 3600_000);
    for (const s of segs) {
      const text = maskSecrets(s.text);
      const r = ins.run(sessionId, segKey(s.start, text), text, s.speaker ?? null, s.speakerId ?? null,
        s.isUser === undefined ? null : s.isUser ? 1 : 0, s.start ?? null, s.end ?? null, batch, now);
      added += r.changes;
    }
  })();
  return added;
}

/** Deletes every stored live line now (`npm run -s omi-live -- clear`). Returns how many went. */
export function clearLive(): number {
  ensure();
  return db.prepare('DELETE FROM omi_live_segments').run().changes;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function done(res: ServerResponse, status: number): void {
  res.setHeader('X-Voice-Status', String(status));
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(status === 200 ? '{}' : '{"ok":false}');
}

/** POST /omi/live/<secret>?session_id=…&uid=… — answers before any work beyond the insert. */
export async function handleOmiLive(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://x');
  let secret = '';
  try { secret = decodeURIComponent(url.pathname.slice(OMI_LIVE_PREFIX.length)); } catch { /* bad escape: refused below */ }
  if (req.method !== 'POST' || !secretMatches(secret)) {
    console.warn('[omi-live] refused a request (wrong method or secret, or OMI_LIVE_SECRET not set)');
    return done(res, 404);
  }
  let body: unknown;
  try { body = JSON.parse((await readBody(req)) || '[]'); } catch { return done(res, 400); }
  const sessionId = url.searchParams.get('session_id') || 'unknown';
  const segs = parseSegments(body);
  const added = segs.length ? recordBatch(sessionId, segs) : 0;
  console.log(`[omi-live] ${segs.length} segment(s), ${added} new, session …${sessionId.slice(-6)}`);
  done(res, 200);
}

export interface LiveStats {
  segments: number; sessions: number; batches: number; mine: number; unknownSpeaker: number;
  firstAt: number | null; lastAt: number | null; medianGapS: number | null; medianWords: number | null; assistantLines: string[];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What a day of the feed looked like. Words are never returned except lines that say the assistant's name. */
export function liveStats(sinceMs: number): LiveStats {
  ensure();
  const rows = db.prepare('SELECT session_id, text, is_user, batch, received_at FROM omi_live_segments WHERE received_at >= ? ORDER BY received_at')
    .all(sinceMs) as Array<{ session_id: string; text: string; is_user: number | null; batch: number; received_at: number }>;
  const batches = new Map<number, number>();
  for (const r of rows) batches.set(r.batch, r.received_at);
  const times = [...new Set(batches.values())].sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000).filter((g) => g < 600).sort((a, b) => a - b);
  const words = rows.map((r) => r.text.split(/\s+/).length).sort((a, b) => a - b);
  const mid = (xs: number[]) => (xs.length ? xs[Math.floor(xs.length / 2)] : null);
  const name = getBotName().trim();
  const called = name ? new RegExp(`\\b${escapeRe(name)}\\b`, 'i') : null;
  return {
    segments: rows.length,
    sessions: new Set(rows.map((r) => r.session_id)).size,
    batches: batches.size,
    mine: rows.filter((r) => r.is_user === 1).length,
    unknownSpeaker: rows.filter((r) => r.is_user === null).length,
    firstAt: rows[0]?.received_at ?? null,
    lastAt: rows.at(-1)?.received_at ?? null,
    medianGapS: mid(gaps),
    medianWords: mid(words),
    assistantLines: called ? rows.filter((r) => called.test(r.text)).map((r) => r.text).slice(-20) : [],
  };
}
