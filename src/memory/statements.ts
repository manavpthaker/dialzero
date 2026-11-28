// Statements: one row per thing that's true about a person, place or org, with where it came from and when it was
// true. The `facts` table stays as it is; statements are the checked layer on top, filled by extraction from the
// record (src/memory/statement-extract.ts, `npm run memory:statements`).
//
// Four dates: valid_from / valid_to (when it was true in the world), learned_at / retired_at (when the assistant learned
// it and when it stopped believing it). Knowledge updates end the old row (valid_to + retired_at), never delete it.
// The quote is the exact words in the source episode; a statement whose quote isn't in its source is rejected.
import db from '../db.js';
import { ensureEpisodes } from './episodes.js';

/** The fixed kinds. No task kinds: due dates, assignments and done-ness live in tasks. */
export const STATEMENT_KINDS = [
  'works_at', 'role', 'lives_in', 'located_at', 'family_of', 'social_tie', 'contact_handle', 'member_of', 'attends',
  'provider_of', 'contact_for', 'school_of', 'prefers', 'dislikes', 'diet', 'routine', 'owns', 'price_paid',
  'price_quoted', 'plan', 'goal',
] as const;
export type StatementKind = typeof STATEMENT_KINDS[number];

export type SetBy = 'extractor' | 'owner' | 'backfill' | 'rule';
/** active: believed now; retired: ended by a later statement or by the owner; placeholder: kept but its subject or source
 *  couldn't be resolved yet; needs_quote: no verbatim quote found yet; rejected: failed the quote check. */
export type StatementStatus = 'active' | 'retired' | 'placeholder' | 'needs_quote' | 'rejected';

let ready = false;
export function ensureStatements(): void {
  if (ready) return;
  ensureEpisodes();
  db.exec(`CREATE TABLE IF NOT EXISTS statements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT,
    subject_ref TEXT,                 -- 'people:N' or 'things:N'; null for a placeholder
    subject_text TEXT NOT NULL,       -- the words it was about, as written
    predicate TEXT NOT NULL,
    object TEXT NOT NULL,
    quote TEXT,                       -- verbatim from the source episode
    source_episode TEXT,              -- episodes.id
    source_ref TEXT,                  -- the episode's source_ref ('imessage_log:N'), or the legacy ref when unresolved
    valid_from TEXT, valid_to TEXT, learned_at TEXT, retired_at TEXT,
    set_by TEXT NOT NULL,
    status TEXT NOT NULL,
    sensitive INTEGER NOT NULL DEFAULT 0,
    legacy_fact_id INTEGER UNIQUE,
    why TEXT,                         -- how it was attached, or why not
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS statements_subject ON statements (subject_ref, kind, status);
  CREATE INDEX IF NOT EXISTS statements_source ON statements (source_episode)`);
  ready = true;
}

const norm = (s: string) => s.normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();
/** The quote check: the quote, after spaces and curly quotes are evened out, is inside the source text. */
export function quoteInSource(quote: string | null | undefined, source: string | null | undefined): boolean {
  if (!quote || !source) return false;
  const q = norm(quote);
  return q.length >= 3 && norm(source).includes(q);
}

export interface NewStatement {
  kind: StatementKind | null; subject_ref: string | null; subject_text: string; predicate: string; object: string;
  quote: string | null; source_episode: string | null; source_ref: string | null;
  valid_from?: string | null; valid_to?: string | null; learned_at?: string | null; retired_at?: string | null;
  set_by: SetBy; status: StatementStatus; sensitive?: boolean; legacy_fact_id?: number | null; why?: string | null;
}

/**
 * Write one statement. The quote check runs here, so nothing gets in around it: a quote that isn't in the source
 * episode's text makes the row 'rejected' (kept, with why, so a re-run doesn't retry it blindly).
 */
export function putStatement(s: NewStatement): { id: number | null; status: StatementStatus; why?: string } {
  ensureStatements();
  if (s.kind && !(STATEMENT_KINDS as readonly string[]).includes(s.kind)) return { id: null, status: 'rejected', why: `kind ${s.kind} is not on the list` };
  let status = s.status, why = s.why ?? null;
  if (s.quote && s.source_episode) {
    const body = (db.prepare('SELECT body_text FROM episodes WHERE id = ?').get(s.source_episode) as { body_text: string | null } | undefined)?.body_text;
    if (!quoteInSource(s.quote, body)) { status = 'rejected'; why = 'quote not in its source'; }
  } else if (s.quote && !s.source_episode && s.set_by === 'extractor') { status = 'rejected'; why = 'a quote with no source'; }
  const r = db.prepare(`INSERT INTO statements (kind, subject_ref, subject_text, predicate, object, quote, source_episode, source_ref,
      valid_from, valid_to, learned_at, retired_at, set_by, status, sensitive, legacy_fact_id, why)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(legacy_fact_id) DO UPDATE SET kind = excluded.kind, subject_ref = excluded.subject_ref, quote = excluded.quote,
      source_episode = excluded.source_episode, source_ref = excluded.source_ref, status = excluded.status, why = excluded.why`)
    .run(s.kind, s.subject_ref, s.subject_text, s.predicate, s.object, s.quote, s.source_episode, s.source_ref,
      s.valid_from ?? null, s.valid_to ?? null, s.learned_at ?? null, s.retired_at ?? null, s.set_by, status, s.sensitive ? 1 : 0, s.legacy_fact_id ?? null, why);
  return { id: Number(r.lastInsertRowid) || null, status, ...(why ? { why } : {}) };
}

/** A knowledge update: the old statement ends (valid_to, retired_at, status retired); it is never deleted. */
export function retireStatement(id: number, at: string, validTo: string | null = at): void {
  ensureStatements();
  db.prepare("UPDATE statements SET status = 'retired', retired_at = ?, valid_to = COALESCE(valid_to, ?) WHERE id = ? AND status != 'retired'").run(at, validTo, id);
}
