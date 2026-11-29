// One-time approval codes: a short number the assistant's code texts the owner, which only the owner can send back.
//
// Used where a plain "go" is not enough (anything that spends money, lib/spend-confirm.ts). The code is made here,
// texted straight to the owner by code (never written by the model), kept only as a salted hash, good for
// APPROVAL_CODE_MINUTES, used once, and tied to what it approves (`detail`, e.g. the exact amount and service): if
// that changes, the old code no longer works. Five wrong tries burn it.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import db from '../db.js';
import { parseNumEnv } from './env.js';

const MAX_TRIES = 5;
const DIGITS = 4;

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS approval_codes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    subject    TEXT NOT NULL,          -- what it approves, e.g. "action:12"
    detail     TEXT NOT NULL,          -- the exact terms, e.g. "2418|example.com"
    salt       TEXT NOT NULL,
    code_hash  TEXT NOT NULL,
    issued_at  INTEGER NOT NULL,       -- ms
    expires_at INTEGER NOT NULL,       -- ms
    used_at    INTEGER,                -- ms; set once, by the owner's own reply
    tries      INTEGER NOT NULL DEFAULT 0,
    burned     INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_approval_codes_subject ON approval_codes(subject, id)`);
  ready = true;
}

export const codeMinutes = () => Math.max(1, parseNumEnv('APPROVAL_CODE_MINUTES', 30));
const hash = (code: string, salt: string) => createHash('sha256').update(`${salt}:${code}`).digest();

interface Row { id: number; subject: string; detail: string; salt: string; code_hash: string; issued_at: number; expires_at: number; used_at: number | null; tries: number; burned: number }

/** A new code for `subject`: any earlier open code for it stops working. Returns the code (to text, never to store). */
export function issueCode(subject: string, detail: string, now = Date.now()): string {
  ensure();
  const code = String(randomInt(0, 10 ** DIGITS)).padStart(DIGITS, '0');
  const salt = randomBytes(8).toString('hex');
  db.transaction(() => {
    db.prepare('UPDATE approval_codes SET burned = 1 WHERE subject = ? AND used_at IS NULL AND burned = 0').run(subject);
    db.prepare('INSERT INTO approval_codes (subject, detail, salt, code_hash, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(subject, detail, salt, hash(code, salt).toString('hex'), now, now + codeMinutes() * 60_000);
  })();
  return code;
}

function openRow(subject: string, now: number): Row | undefined {
  ensure();
  return db.prepare('SELECT * FROM approval_codes WHERE subject = ? AND used_at IS NULL AND burned = 0 AND expires_at > ? ORDER BY id DESC LIMIT 1').get(subject, now) as Row | undefined;
}

/** A code is waiting for the owner's reply (issued, unused, unexpired), for these exact terms. */
export function codeOpen(subject: string, detail: string, now = Date.now()): boolean {
  const r = openRow(subject, now);
  return !!r && r.detail === detail;
}

export type CodeCheck = { ok: true } | { ok: false; why: 'none' | 'changed' | 'missing' | 'wrong' | 'burned' };

/**
 * The owner's own words (`words`, already stripped of quotes) carry the code for `subject` on these terms.
 * A match uses it up. A wrong number counts as a try; five burn the code.
 */
export function checkCode(subject: string, detail: string, words: string, now = Date.now()): CodeCheck {
  const r = openRow(subject, now);
  if (!r) return { ok: false, why: 'none' };
  if (r.detail !== detail) { db.prepare('UPDATE approval_codes SET burned = 1 WHERE id = ?').run(r.id); return { ok: false, why: 'changed' }; }
  const tokens = words.match(new RegExp(`(?<!\\d)\\d{${DIGITS}}(?!\\d)`, 'g')) ?? [];
  if (!tokens.length) return { ok: false, why: 'missing' };
  const want = Buffer.from(r.code_hash, 'hex');
  if (tokens.some((t) => timingSafeEqual(hash(t, r.salt), want))) {
    const used = db.prepare('UPDATE approval_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, r.id).changes > 0;
    return used ? { ok: true } : { ok: false, why: 'none' };
  }
  const tries = r.tries + 1;
  db.prepare('UPDATE approval_codes SET tries = ?, burned = ? WHERE id = ?').run(tries, tries >= MAX_TRIES ? 1 : 0, r.id);
  return { ok: false, why: tries >= MAX_TRIES ? 'burned' : 'wrong' };
}

/** The owner already confirmed `subject` on exactly these terms with a code (the last check before it runs). */
export function codeConfirmed(subject: string, detail: string): boolean {
  ensure();
  return !!db.prepare('SELECT 1 FROM approval_codes WHERE subject = ? AND detail = ? AND used_at IS NOT NULL LIMIT 1').get(subject, detail);
}
