// What the owner asked to forget stays forgotten. Pages and things are rebuilt nightly from contacts, texts and
// project files, so deleting a page alone would bring it back the next night. A row here (lowercased key or name)
// keeps the page builder and the things index from writing it again. Removing a row is the only way back.
import db from '../db.js';

let ready = false;
export function ensureForgotten(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS forgotten (
    name TEXT PRIMARY KEY,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  ready = true;
}

const norm = (s: string) => s.trim().toLowerCase();

export function markForgotten(names: Array<string | null | undefined>): void {
  ensureForgotten();
  const add = db.prepare('INSERT OR IGNORE INTO forgotten (name) VALUES (?)');
  for (const n of names) if (n && norm(n).length >= 2) add.run(norm(n));
}

/** True when any of these keys or names was forgotten. */
export function isForgotten(...names: Array<string | null | undefined>): boolean {
  ensureForgotten();
  const q = db.prepare('SELECT 1 FROM forgotten WHERE name = ?');
  return names.some((n) => !!n && !!q.get(norm(n)));
}
