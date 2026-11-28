// The items store: one record per real thing the owner or the assistant has to do or follow, with its state and who
// owns it. Everything that lists open work reads it (check-ins, "what are you working on?", the waiting block, the
// morning list). IDs are UUIDv7 (they sort by time); times are ISO 8601 UTC text.
//   items          one row per thing: kind, title, state, owner, the person it's with, due/snooze/check-back times
//   item_duties    its duties: the primary one (naming what closes it), a reply owed, what it waits on
//   item_evidence  what it came from and what moved it (a task, job, action, call, email loop, text, email, check)
//   item_events    append-only: every change with who and why; unique (source, source_event_key) so reruns add nothing
//   item_labels    the owner's own corrections (a rename, "no reply needed"), kept so rules can learn from them
// Only src/items/apply.ts writes these tables.
import { randomBytes } from 'node:crypto';
import db from '../db.js';

/** UUIDv7: 48 bits of ms time, then random, with version and variant bits. */
export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const isoNow = () => new Date().toISOString();

export const STATES = ['proposed', 'needs_you', 'waiting', 'scheduled', 'working', 'snoozed', 'done', 'dropped', 'dismissed'] as const;
export type ItemState = typeof STATES[number];
export const OPEN_STATES: ItemState[] = ['proposed', 'needs_you', 'waiting', 'scheduled', 'working', 'snoozed'];
export const CLOSED_STATES: ItemState[] = ['done', 'dropped', 'dismissed'];
export const isOpenState = (s: string) => (OPEN_STATES as string[]).includes(s);
/** Who the work is on: the owner, the assistant, or someone else. */
export type Owner = 'owner' | 'assistant' | 'other';
export type Role = 'origin' | 'update' | 'closure' | 'nudge';

let ready = false;
export function ensureItems(): void {
  if (ready) return;
  db.exec(`
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL,
    counterparty_entity_id TEXT, due_at TEXT, snooze_until TEXT, seen_at TEXT, priority INTEGER,
    idempotency_key TEXT NOT NULL UNIQUE, legacy_ref TEXT, action_kind TEXT, check_back_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS items_state ON items (state);
  CREATE INDEX IF NOT EXISTS items_legacy ON items (legacy_ref);
  CREATE TABLE IF NOT EXISTS item_duties (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), kind TEXT NOT NULL, label TEXT NOT NULL,
    slots TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'open', closed_by_event INTEGER,
    UNIQUE (item_id, kind, label)
  );
  CREATE TABLE IF NOT EXISTS item_evidence (
    item_id TEXT NOT NULL REFERENCES items(id), ref TEXT NOT NULL, episode_id TEXT, role TEXT NOT NULL, added_at TEXT NOT NULL,
    PRIMARY KEY (item_id, ref)
  );
  CREATE INDEX IF NOT EXISTS item_evidence_ref ON item_evidence (ref);
  CREATE TABLE IF NOT EXISTS item_labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL, kind TEXT NOT NULL, before TEXT, after TEXT,
    origin TEXT, at TEXT NOT NULL, UNIQUE (item_id, kind, at)
  );
  CREATE TABLE IF NOT EXISTS item_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL, type TEXT NOT NULL, by TEXT NOT NULL, reason TEXT NOT NULL,
    evidence_id TEXT, data TEXT, at TEXT NOT NULL, source TEXT NOT NULL, source_event_key TEXT NOT NULL,
    UNIQUE (source, source_event_key)
  );
  CREATE INDEX IF NOT EXISTS item_events_item ON item_events (item_id, seq);`);
  ready = true;
}
/** What an item needs from the owner: their Go, an unblock (a sign-in, a pick), an answer, or nothing (fyi). */
export const ACTION_KINDS = ['approve', 'unblock', 'answer', 'fyi'] as const;
export type ActionKind = typeof ACTION_KINDS[number];

export interface ItemRow {
  id: string; kind: string; title: string; state: ItemState; owner: Owner; counterparty_entity_id: string | null; due_at: string | null;
  snooze_until: string | null; seen_at: string | null; priority: number | null; idempotency_key: string; legacy_ref: string | null;
  action_kind: ActionKind | null; check_back_at: string | null; created_at: string; updated_at: string;
}
export function getItem(id: string): ItemRow | undefined { ensureItems(); return db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined; }
export function itemByKey(key: string): ItemRow | undefined { ensureItems(); return db.prepare('SELECT * FROM items WHERE idempotency_key = ?').get(key) as ItemRow | undefined; }
/** The item a ref is evidence of (its own item first, then any). */
export function itemForRef(ref: string): ItemRow | undefined {
  ensureItems();
  return (db.prepare('SELECT * FROM items WHERE legacy_ref = ? ORDER BY updated_at DESC LIMIT 1').get(ref)
    ?? db.prepare('SELECT i.* FROM items i JOIN item_evidence e ON e.item_id = i.id WHERE e.ref = ? ORDER BY i.updated_at DESC LIMIT 1').get(ref)) as ItemRow | undefined;
}
/** Items whose own row is this ref. */
export function itemsOfRef(ref: string): ItemRow[] { ensureItems(); return db.prepare('SELECT * FROM items WHERE legacy_ref = ?').all(ref) as ItemRow[]; }

/** The counterparty an item names, as a person id: 'people:12' or a bare '12'. */
export function counterpartyPersonId(cp: string | null | undefined): number | null {
  const m = /^(?:people:)?(\d+)$/.exec((cp ?? '').trim());
  return m ? Number(m[1]) : null;
}
