// Search over items. One row per item, open items first, then by recency, with the evidence that matched. Each item is
// indexed by its evidence text (table item_search): its title, and per old row the task title/description/notes, the
// job title/ask/outcome/waiting_for/progress and the owner's answers, the action summary, the errand goal/outcome, the
// email loop subject. Lists, fused by rank (weighted reciprocal-rank fusion, src/memory/search.ts):
//   like     every query word inside one evidence row, so nothing a plain search finds is lost;
//   fts      SQLite FTS5 (porter) over the same rows;
//   people   the identity tables on the query: "mom" adds her names and identifiers, a nickname the full name;
//   vec      meaning search over the same rows, only when the record's embedder is set (MEMORY_EMBED_MODEL) and the
//            item vectors have been built (`npm run items:embed`).
// Reads only (plus its own index tables). No model calls. src/memory/forget.ts removes an item's rows.
import { createHash } from 'node:crypto';
import db from '../db.js';
import { ensureItems, OPEN_STATES } from './store.js';
import { embedModel, embedText, localEmbedder, rrf, VectorIndex, type Embed, type RankedList } from '../memory/search.js';
import { ownerId } from '../people/identity.js';

const sha = (s: string) => createHash('sha1').update(s).digest('hex');
const SINGULAR: Record<string, string> = { tasks: 'task', jobs: 'job', actions: 'action', errands: 'errand' };
const singular = (r: string) => { const [p, ...rest] = r.split(':'); return SINGULAR[p] ? `${SINGULAR[p]}:${rest.join(':')}` : r; };

let ready = false;
export function ensureItemSearch(): void {
  if (ready) return;
  ensureItems();
  db.exec(`
  CREATE TABLE IF NOT EXISTS item_search (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS item_search_item ON item_search (item_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS item_search_fts USING fts5(body, tokenize = 'porter unicode61');`);
  ready = true;
}
/** The item vector table for an embedding model. */
export const itemVecTable = (model: string) => `item_search_vec_${model.replace(/^.*\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);

function textOf(ref: string): string {
  const kind = ref.slice(0, ref.indexOf(':'));
  const id = Number(ref.slice(ref.indexOf(':') + 1));
  if (!Number.isFinite(id)) return '';
  const row = <T>(sql: string): T | undefined => { try { return db.prepare(sql).get(id) as T | undefined; } catch { return undefined; } };
  const join = (...xs: Array<string | null | undefined>) => xs.filter((x) => x && x.trim()).join('\n');
  if (kind === 'task') { const t = row<{ title: string; description: string | null; notes: string | null }>('SELECT title, description, notes FROM tasks WHERE id = ?'); return t ? join(t.title, t.description, t.notes) : ''; }
  if (kind === 'job') {
    const j = row<{ title: string; ask: string | null; outcome: string | null; waiting_for: string | null; progress: string | null }>('SELECT title, ask, outcome, waiting_for, progress FROM jobs WHERE id = ?');
    if (!j) return '';
    let said: string[] = [];
    // The owner's answers, except codes and links (the journal never holds those).
    try { said = (db.prepare("SELECT detail FROM job_journal WHERE job_id = ? AND type = 'answer' ORDER BY id DESC LIMIT 5").all(id) as Array<{ detail: string | null }>).map((r) => r.detail ?? '').filter((x) => !/^\((code|link) received\)$/.test(x)); } catch { /* no journal */ }
    return join(j.title, j.ask, j.outcome, j.waiting_for, j.progress, ...said);
  }
  if (kind === 'action') return row<{ summary: string }>('SELECT summary FROM actions WHERE id = ?')?.summary ?? '';
  if (kind === 'errand') { const e = row<{ goal: string; outcome: string | null }>('SELECT goal, outcome FROM errands WHERE id = ?'); return e ? join(e.goal, e.outcome) : ''; }
  if (kind === 'email_open_loops') return row<{ subject: string }>('SELECT subject FROM email_open_loops WHERE id = ?')?.subject ?? '';
  return '';
}

/** Bring the index up to date: one row per evidence row plus one per item title. Only changed rows are rewritten. */
export function buildItemSearch(): { docs: number; changed: number; removed: number } {
  ensureItemSearch();
  const want = new Map<string, { item: string; body: string }>();
  for (const it of db.prepare("SELECT id, title FROM items WHERE title <> '(forgotten)'").all() as Array<{ id: string; title: string }>) want.set(`item:${it.id}`, { item: it.id, body: it.title });
  for (const e of db.prepare("SELECT e.item_id, e.ref FROM item_evidence e JOIN items i ON i.id = e.item_id WHERE i.title <> '(forgotten)'").all() as Array<{ item_id: string; ref: string }>) {
    const ref = singular(e.ref);
    if (want.has(ref)) continue;
    const body = textOf(ref);
    if (body) want.set(ref, { item: e.item_id, body: body.slice(0, 4000) });
  }
  const have = new Map((db.prepare('SELECT id, ref, item_id, hash FROM item_search').all() as Array<{ id: number; ref: string; item_id: string; hash: string }>).map((r) => [r.ref, r]));
  let changed = 0, removed = 0;
  const ins = db.prepare('INSERT INTO item_search (ref, item_id, body, hash) VALUES (?, ?, ?, ?)');
  const upd = db.prepare('UPDATE item_search SET item_id = ?, body = ?, hash = ? WHERE id = ?');
  const del = db.prepare('DELETE FROM item_search WHERE id = ?');
  const ftsDel = db.prepare('DELETE FROM item_search_fts WHERE rowid = ?');
  const ftsIns = db.prepare('INSERT INTO item_search_fts (rowid, body) VALUES (?, ?)');
  db.transaction(() => {
    for (const [ref, d] of want) {
      const h = sha(`${d.item}\n${d.body}`);
      const old = have.get(ref);
      if (old && old.hash === h) continue;
      changed++;
      if (old) { upd.run(d.item, d.body, h, old.id); ftsDel.run(old.id); ftsIns.run(old.id, d.body); }
      else { const id = Number(ins.run(ref, d.item, d.body, h).lastInsertRowid); ftsIns.run(id, d.body); }
    }
    for (const [ref, old] of have) if (!want.has(ref)) { removed++; ftsDel.run(old.id); del.run(old.id); }
    // An index row whose item was forgotten (src/memory/forget.ts deletes item_search rows): its words go too.
    db.prepare('DELETE FROM item_search_fts WHERE rowid NOT IN (SELECT id FROM item_search)').run();
  })();
  return { docs: want.size, changed, removed };
}

const words = (q: string) => q.toLowerCase().split(/\s+/).map((w) => w.replace(/[%_"*()]/g, '')).filter((w) => w.length >= 2).slice(0, 6);

const KIN: Record<string, string> = { mom: 'mother', mother: 'mother', dad: 'father', father: 'father', wife: 'spouse', husband: 'spouse', spouse: 'spouse', partner: 'spouse', son: 'child', daughter: 'child', kid: 'child', brother: 'sibling', sister: 'sibling' };
/** The identity tables on the query: for each person it names, their names, aliases and identifiers (phones, emails, handles). */
export function identityTerms(q: string): Array<{ word: string; terms: string[] }> {
  const out: Array<{ word: string; terms: string[] }> = [];
  try {
    if (!hasTable('person_aliases')) return out;
    const owner = ownerId();
    for (const w of words(q)) {
      let ids = (db.prepare('SELECT DISTINCT person_id FROM person_aliases WHERE alias_norm = ?').all(w) as Array<{ person_id: number }>).map((r) => r.person_id);
      if (!ids.length && owner != null && KIN[w]) ids = (db.prepare('SELECT to_person AS id FROM person_edges WHERE from_person = ? AND rel = ?').all(owner, KIN[w]) as Array<{ id: number }>).map((r) => r.id);
      ids = ids.filter((id) => id !== owner);
      if (!ids.length || ids.length > 3) continue;
      const terms = new Set<string>();
      for (const id of ids) {
        for (const a of db.prepare('SELECT alias_norm FROM person_aliases WHERE person_id = ?').all(id) as Array<{ alias_norm: string }>) if (a.alias_norm.length >= 3) terms.add(a.alias_norm);
        for (const i of db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type IN ('phone', 'email', 'handle')").all(id) as Array<{ value_norm: string }>) terms.add(i.value_norm.replace(/^\+1/, ''));
      }
      terms.delete(w);
      if (terms.size) out.push({ word: w, terms: [...terms].slice(0, 12) });
    }
  } catch { /* identity not seeded here: no expansion */ }
  return out;
}

export interface ItemHit { id: string; title: string; state: string; refs: string[]; matched: string[] }

function likeRefs(ws: string[], swap?: { word: string; terms: string[] }): string[] {
  const clauses: string[] = [], args: string[] = [];
  for (const w of ws) {
    if (swap && w === swap.word) { clauses.push(`(${[w, ...swap.terms].map(() => 'lower(body) LIKE ?').join(' OR ')})`); args.push(...[w, ...swap.terms].map((t) => `%${t}%`)); }
    else { clauses.push('lower(body) LIKE ?'); args.push(`%${w}%`); }
  }
  return (db.prepare(`SELECT ref FROM item_search WHERE ${clauses.join(' AND ')} LIMIT 400`).all(...args) as Array<{ ref: string }>).map((r) => r.ref);
}
function ftsRefs(ws: string[]): string[] {
  try {
    const m = ws.map((w) => `"${w}"`).join(' AND ');
    return (db.prepare('SELECT d.ref FROM item_search_fts f JOIN item_search d ON d.id = f.rowid WHERE item_search_fts MATCH ? ORDER BY bm25(item_search_fts) LIMIT 200').all(m) as Array<{ ref: string }>).map((r) => r.ref);
  } catch { return []; }
}

/** The ranked lists, before fusion (exported for the tests). */
export function itemSearchLists(q: string, vec?: { index: VectorIndex; qvec: Float32Array } | null): RankedList[] {
  const ws = words(q);
  if (!ws.length) return [];
  const lists: RankedList[] = [{ name: 'like', refs: likeRefs(ws), weight: 1.5 }, { name: 'fts', refs: ftsRefs(ws), weight: 1 }];
  for (const t of identityTerms(q)) lists.push({ name: `people:${t.word}`, refs: likeRefs(ws, t), weight: 1 });
  if (vec) lists.push({ name: 'vec', refs: vec.index.search(vec.qvec, 50), weight: 0.75 });
  return lists;
}

/** Fuse the lists to one row per item: open first, then most recent, with the evidence rows that matched. */
export function rankItems(lists: RankedList[], limit = 40): ItemHit[] {
  const fused = rrf(lists, 20);
  const byItem = new Map<string, { score: number; matched: string[] }>();
  const owner = db.prepare('SELECT item_id FROM item_search WHERE ref = ?');
  for (const f of fused) {
    const id = (owner.get(f.ref) as { item_id: string } | undefined)?.item_id;
    if (!id) continue;
    const e = byItem.get(id) ?? { score: 0, matched: [] };
    e.score = Math.max(e.score, f.score);
    if (!f.ref.startsWith('item:')) e.matched.push(f.ref);
    byItem.set(id, e);
  }
  if (!byItem.size) return [];
  const ids = [...byItem.keys()];
  const rows = db.prepare(`SELECT id, title, state, updated_at FROM items WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ id: string; title: string; state: string; updated_at: string }>;
  const open = (s: string) => Number((OPEN_STATES as string[]).includes(s));
  rows.sort((a, b) => (open(b.state) - open(a.state)) || b.updated_at.localeCompare(a.updated_at) || (byItem.get(b.id)!.score - byItem.get(a.id)!.score));
  const refsOf = db.prepare('SELECT ref FROM item_evidence WHERE item_id = ?');
  return rows.slice(0, limit).map((r) => ({ id: r.id, title: r.title, state: r.state,
    refs: (refsOf.all(r.id) as Array<{ ref: string }>).map((x) => singular(x.ref)), matched: byItem.get(r.id)!.matched.slice(0, 6) }));
}

let built = 0;
/** Search items (like + fts + people). The index is refreshed at most once a minute. */
export function searchItemsIndexed(q: string, limit = 40): ItemHit[] {
  if (Date.now() - built > 60_000) { buildItemSearch(); built = Date.now(); }
  return rankItems(itemSearchLists(q), limit);
}
/** Tests: the next search rebuilds the index. */
export function resetItemSearch(): void { built = 0; vecIndex = null; }

let vecIndex: { model: string; at: number; index: VectorIndex } | null = null;
let liveEmbed: Promise<Embed | null> | null = null;
/** The hybrid search: meaning search joins in only when the record's embedder is set and item vectors exist. */
export async function searchItemsHybrid(q: string, o: { embed?: Embed | null; limit?: number } = {}): Promise<ItemHit[]> {
  if (Date.now() - built > 60_000) { buildItemSearch(); built = Date.now(); }
  let vec: { index: VectorIndex; qvec: Float32Array } | null = null;
  try {
    const model = embedModel();
    if (model && hasTable(itemVecTable(model))) {
      let embed = o.embed ?? null;
      if (!embed && o.embed === undefined) { liveEmbed ??= localEmbedder(model).catch(() => null); embed = await liveEmbed; }
      if (embed) {
        if (!vecIndex || vecIndex.model !== model || Date.now() - vecIndex.at > 30 * 60_000) vecIndex = { model, at: Date.now(), index: VectorIndex.load(model, db, itemVecTable(model)) };
        if (vecIndex.index.refs.length) vec = { index: vecIndex.index, qvec: (await embed([q], 'query'))[0] };
      }
    }
  } catch { vec = null; }
  return rankItems(itemSearchLists(q, vec), o.limit ?? 40);
}

/** Embed the index rows whose text changed (or that have no vector yet) into the model's item table. */
export async function embedItemDocs(model: string, embed: Embed, o: { batch?: number; max?: number } = {}): Promise<{ embedded: number }> {
  buildItemSearch();
  const t = itemVecTable(model);
  db.exec(`CREATE TABLE IF NOT EXISTS ${t} (ref TEXT PRIMARY KEY, hash TEXT NOT NULL, vec BLOB NOT NULL)`);
  const have = new Map((db.prepare(`SELECT ref, hash FROM ${t}`).all() as Array<{ ref: string; hash: string }>).map((r) => [r.ref, r.hash]));
  let todo = (db.prepare('SELECT ref, body FROM item_search').all() as Array<{ ref: string; body: string }>).filter((d) => have.get(d.ref) !== sha(embedText(d.body)));
  if (o.max != null) todo = todo.slice(0, o.max);
  const put = db.prepare(`INSERT OR REPLACE INTO ${t} (ref, hash, vec) VALUES (?, ?, ?)`);
  const b = o.batch ?? 32;
  for (let i = 0; i < todo.length; i += b) {
    const chunk = todo.slice(i, i + b);
    const vecs = await embed(chunk.map((d) => d.body), 'doc');
    db.transaction(() => chunk.forEach((d, j) => put.run(d.ref, sha(embedText(d.body)), Buffer.from(vecs[j].buffer, vecs[j].byteOffset, vecs[j].byteLength))))();
  }
  // Vectors of rows that left the index go too.
  db.prepare(`DELETE FROM ${t} WHERE ref NOT IN (SELECT ref FROM item_search)`).run();
  vecIndex = null;
  return { embedded: todo.length };
}

const KIND_WORD: Record<string, string> = { task: 'To-do', job: 'Job', action: 'Proposal', errand: 'Call', email_open_loops: 'Email', item: 'Title' };
/** Where each hit matched, as a short labelled quote around the first query word. */
export function foundIn(hit: ItemHit, q: string, max = 2): Array<{ where: string; quote: string }> {
  const ws = words(q);
  const out: Array<{ where: string; quote: string }> = [];
  for (const ref of hit.matched) {
    const body = (db.prepare('SELECT body FROM item_search WHERE ref = ?').get(ref) as { body: string } | undefined)?.body;
    if (!body) continue;
    const flat = body.replace(/\s+/g, ' ');
    const at = Math.max(0, ...ws.map((w) => flat.toLowerCase().indexOf(w)).filter((i) => i >= 0).slice(0, 1));
    const start = Math.max(0, at - 40), end = Math.min(flat.length, at + 80);
    out.push({ where: KIND_WORD[ref.slice(0, ref.indexOf(':'))] ?? 'Record', quote: `${start ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}` });
    if (out.length >= max) break;
  }
  return out;
}
