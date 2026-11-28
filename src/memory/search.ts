// Search over the record. Ranked lists merged by weighted reciprocal-rank fusion (RRF):
//   fts     keyword search (SQLite FTS5, BM25) over every doc's text
//   vec     meaning search (optional, off by default): local embedding vectors, one table per model, never mixed
//   people  the docs of the people a question names (names on file, profile aliases, "Mom" from the profile)
// plus "reply": the next line after a question of the owner's that ranked (the answer usually sits right after the ask),
// and a recency boost. Docs are episodes plus the rows a question can point at (facts, people, tasks), keyed by ref.
// No model calls here. Embeddings run on this Mac only when MEMORY_EMBED_MODEL is set (`npm run memory:embed`).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import db from '../db.js';
import { getOwner, getProfileConfig } from '../config.js';
import { ensureEpisodes, hasTable, OWN_GROUPS } from './episodes.js';

let searchReady = false;
export function ensureSearch(): void {
  ensureEpisodes();
  if (searchReady) return;
  db.exec(`
  CREATE TABLE IF NOT EXISTS memory_docs (ref TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, episode_id TEXT, thread_ref TEXT, t_ref TEXT, trust TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, src_hash TEXT);
  CREATE INDEX IF NOT EXISTS memory_docs_thread ON memory_docs (thread_ref, t_ref);
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(body, tokenize = 'porter unicode61');
  CREATE TABLE IF NOT EXISTS doc_people (ref TEXT NOT NULL, person_id INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY (ref, person_id, role));
  CREATE INDEX IF NOT EXISTS doc_people_person ON doc_people (person_id);`);
  searchReady = true;
}

// ---------- who a doc is about ----------

const COMMON = new Set(('will may june july april august march bill art mark grace hope joy rose faith sunny summer winter autumn ' +
  'monday tuesday wednesday thursday friday saturday sunday january february september october november december ' +
  'amazon apple google target costco uber lyft venmo zelle claude chatgpt openai assistant ' +
  'the and you your this that what when where good great thanks happy dear love home work office team family baby ' +
  'mom dad mama papa sir doctor dr miss mrs mr ms').split(' '));
const KIN_WORDS = /\b(mom|mommy|mum|mother|dad|daddy|father|wife|husband|partner|son|daughter|brother|sister)\b/gi;
const KIN_REL: Record<string, RegExp> = {
  mom: /\b(mom|mother|mum)\b/i, mommy: /\b(mom|mother|mum)\b/i, mum: /\b(mom|mother|mum)\b/i, mother: /\b(mom|mother|mum)\b/i,
  dad: /\b(dad|father)\b/i, daddy: /\b(dad|father)\b/i, father: /\b(dad|father)\b/i,
  wife: /\b(wife|spouse|partner)\b/i, husband: /\b(husband|spouse|partner)\b/i, partner: /\b(partner|spouse|wife|husband)\b/i,
  son: /\bson\b/i, daughter: /\bdaughter\b/i, brother: /\bbrother\b/i, sister: /\bsister\b/i,
};
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();

let aliasRe: RegExp | null = null;
let aliasMap = new Map<string, number>();
let kinMap = new Map<string, number>();
let built = false;
/** Names that point at exactly one person on file, as one big case-sensitive pattern; and "Mom" from the profile. */
function aliasIndex(): { re: RegExp | null; map: Map<string, number>; kin: Map<string, number> } {
  if (built) return { re: aliasRe, map: aliasMap, kin: kinMap };
  const by = new Map<string, Set<number>>();
  const add = (alias: string, id: number) => {
    const a = norm(alias);
    if (a.length < 3 || COMMON.has(a) || a.split(' ').some((w) => w.length < 2)) return;
    (by.get(a) ?? by.set(a, new Set()).get(a)!).add(id);
  };
  let owner = '';
  try { owner = norm(getOwner().fullName || getOwner().name); } catch { /* none */ }
  const people = db.prepare("SELECT id, name, relationship FROM people WHERE COALESCE(relationship, '') != 'company'").all() as Array<{ id: number; name: string; relationship: string | null }>;
  for (const p of people) {
    const n = norm(p.name);
    if (!n || n === owner || n.includes('@') || /^\+?\d[\d\s().-]+$/.test(n)) continue;
    add(n, p.id);
    const parts = n.split(' ');
    if (parts.length >= 2) add(parts[0], p.id);
  }
  // Profile people: their aliases, and kin words through their relationship ("Mom" → the profile's mother).
  const kin = new Map<string, Set<number>>();
  try {
    for (const pp of getProfileConfig().people ?? []) {
      const full = norm(pp.fullName || pp.name);
      const row = people.find((p) => norm(p.name) === full) ?? people.find((p) => norm(p.name) === norm(pp.name));
      if (!row) continue;
      for (const a of pp.aliases ?? []) add(a, row.id);
      for (const [w, re] of Object.entries(KIN_REL)) if (re.test(pp.relationship ?? '')) (kin.get(w) ?? kin.set(w, new Set()).get(w)!).add(row.id);
    }
  } catch { /* no profile */ }
  aliasMap = new Map([...by].filter(([, ps]) => ps.size === 1).map(([a, ps]) => [a, [...ps][0]]));
  kinMap = new Map([...kin].filter(([, ps]) => ps.size === 1).map(([a, ps]) => [a, [...ps][0]]));
  const words = [...aliasMap.keys()].sort((a, b) => b.length - a.length).map((a) => a.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'));
  aliasRe = words.length ? new RegExp(`(?<![\\p{L}])(${words.join('|')})(?![\\p{L}])`, 'gu') : null;
  built = true;
  return { re: aliasRe, map: aliasMap, kin: kinMap };
}
/** People changed (a merge, a new contact): the next lookup rebuilds the name index. */
export function resetAliasIndex(): void { aliasRe = null; aliasMap = new Map(); kinMap = new Map(); built = false; }

/** People a text names: capitalized names that point at one person, and (for the owner's or the assistant's words) kin words. */
export function mentionsIn(text: string, ownersWords: boolean): number[] {
  const { re, map, kin } = aliasIndex();
  const out = new Set<number>();
  if (re) for (const m of text.matchAll(re)) { const p = map.get(norm(m[1])); if (p) out.add(p); }
  if (ownersWords) for (const m of text.matchAll(KIN_WORDS)) { const p = kin.get(m[1].toLowerCase()); if (p) out.add(p); }
  return [...out];
}

// ---------- the doc index ----------

interface Doc { ref: string; kind: string; episode_id: string | null; thread_ref: string | null; t_ref: string | null; trust: string; body: string; people: Array<[number, string]>; src: string }
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const str = (v: unknown) => (v == null ? '' : String(v));

function* episodeDocs(all: boolean): Generator<Doc> {
  const sql = all
    ? 'SELECT e.id, e.source_ref, e.source, e.thread_ref, e.t_ref, e.trust, e.body_text, e.content_hash FROM episodes e WHERE e.deleted_at IS NULL ORDER BY e.rowid'
    : 'SELECT e.id, e.source_ref, e.source, e.thread_ref, e.t_ref, e.trust, e.body_text, e.content_hash FROM episodes e LEFT JOIN memory_docs d ON d.ref = e.source_ref WHERE e.deleted_at IS NULL AND (d.ref IS NULL OR d.src_hash IS NOT e.content_hash) ORDER BY e.rowid';
  const ppl = db.prepare('SELECT person_id, role FROM episode_people WHERE episode_id = ?');
  for (const e of db.prepare(sql).all() as Array<Record<string, string | null>>) {
    const body = str(e.body_text);
    if (!body.trim()) continue;
    const people: Array<[number, string]> = (ppl.all(e.id) as Array<{ person_id: number; role: string }>).map((r) => [r.person_id, r.role]);
    // The owner's words and the assistant's: "Mom" is the owner's mom. Someone else's "Mom" is theirs, so only names count there.
    for (const p of mentionsIn(body, e.trust === 'owner' || e.trust === 'assistant')) people.push([p, 'mention']);
    yield { ref: str(e.source_ref), kind: str(e.source), episode_id: str(e.id), thread_ref: e.thread_ref, t_ref: e.t_ref, trust: str(e.trust), body, people, src: str(e.content_hash) };
  }
}
/** Facts, people and tasks: the rows a question's answer can point at. Small tables, read whole each time. */
function* rowDocs(): Generator<Doc> {
  // Only the owner's own: facts with no group or from the owner's chats, tasks there or assigned to the owner.
  const own = OWN_GROUPS.map(() => '?').join(',');
  if (hasTable('facts')) for (const f of db.prepare(`SELECT id, subject, predicate, object, person_id, created_at, updated_at FROM facts WHERE active = 1 AND (group_id IS NULL OR group_id IN (${own}))`).all(...OWN_GROUPS) as Array<Record<string, unknown>>) {
    const body = `${f.subject} ${f.predicate} ${f.object}`;
    const people: Array<[number, string]> = f.person_id ? [[Number(f.person_id), 'about']] : [];
    for (const p of mentionsIn(body, true)) people.push([p, 'mention']);
    yield { ref: `facts:${f.id}`, kind: 'fact', episode_id: null, thread_ref: null, t_ref: str(f.updated_at ?? f.created_at) || null, trust: 'assistant', body, people, src: '' };
  }
  for (const p of db.prepare('SELECT id, name, company, role, relationship, notes, created_at FROM people').all() as Array<Record<string, unknown>>) {
    const body = [p.name, p.role, p.company, p.relationship, p.notes].filter((v) => typeof v === 'string' && v.trim()).join(' ');
    yield { ref: `people:${p.id}`, kind: 'person', episode_id: null, thread_ref: null, t_ref: str(p.created_at) || null, trust: 'assistant', body, people: [[Number(p.id), 'card']], src: '' };
  }
  if (hasTable('tasks')) for (const t of db.prepare(`SELECT id, title, description, notes, created_at FROM tasks WHERE status NOT IN ('cancelled') AND (group_id IN (${own}) OR assignee = 'owner')`).all(...OWN_GROUPS) as Array<Record<string, unknown>>) {
    const body = [t.title, t.description, t.notes].filter(Boolean).join(' ');
    if (!body.trim()) continue;
    yield { ref: `tasks:${t.id}`, kind: 'task', episode_id: null, thread_ref: `task:${t.id}`, t_ref: str(t.created_at) || null, trust: 'assistant', body, people: mentionsIn(body, true).map((x) => [x, 'mention']), src: '' };
  }
}

const ROW_KINDS = ['fact', 'person', 'task'];
/**
 * Fill memory_docs, memory_fts and doc_people. `full` re-reads every episode (names may have changed); the default
 * reads only episodes that are new or changed. Facts, people and tasks are always reconciled whole (a forgotten or
 * retired fact leaves the index). Unchanged docs are left alone, so a rerun changes 0 rows.
 */
export function buildIndex(o: { full?: boolean } = {}): { docs: number; added: number; updated: number; removed: number } {
  ensureSearch();
  if (o.full) resetAliasIndex();
  const get = db.prepare('SELECT rowid, hash FROM memory_docs WHERE ref = ?');
  const ins = db.prepare('INSERT INTO memory_docs (ref, kind, episode_id, thread_ref, t_ref, trust, body, hash, src_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const upd = db.prepare('UPDATE memory_docs SET kind = ?, episode_id = ?, thread_ref = ?, t_ref = ?, trust = ?, body = ?, hash = ?, src_hash = ? WHERE rowid = ?');
  const touch = db.prepare('UPDATE memory_docs SET src_hash = ? WHERE rowid = ?');
  const ftsIns = db.prepare('INSERT INTO memory_fts (rowid, body) VALUES (?, ?)');
  const pIns = db.prepare('INSERT OR IGNORE INTO doc_people (ref, person_id, role) VALUES (?, ?, ?)');
  let n = 0, added = 0, updated = 0;
  const seenRows = new Set<string>();
  const all = [...episodeDocs(!!o.full), ...rowDocs()];
  db.transaction(() => {
    for (const d of all) {
      n++;
      if (!d.episode_id) seenRows.add(d.ref);
      const hash = sha(JSON.stringify([d.kind, d.thread_ref, d.t_ref, d.trust, d.body, d.people]));
      const had = get.get(d.ref) as { rowid: number; hash: string } | undefined;
      if (had?.hash === hash) { if (d.src) touch.run(d.src, had.rowid); continue; }
      let rowid: number;
      if (had) { upd.run(d.kind, d.episode_id, d.thread_ref, d.t_ref, d.trust, d.body, hash, d.src || null, had.rowid); dropFts(had.rowid); rowid = had.rowid; updated++; }
      else { rowid = Number(ins.run(d.ref, d.kind, d.episode_id, d.thread_ref, d.t_ref, d.trust, d.body, hash, d.src || null).lastInsertRowid); added++; }
      ftsIns.run(rowid, d.body);
      db.prepare('DELETE FROM doc_people WHERE ref = ?').run(d.ref);
      for (const [p, role] of d.people) pIns.run(d.ref, p, role);
    }
  })();
  // Gone from their tables: retired facts, merged people, deleted tasks; and forgotten episodes.
  const stale = (db.prepare(`SELECT ref FROM memory_docs WHERE kind IN (${ROW_KINDS.map(() => '?').join(',')})`).all(...ROW_KINDS) as Array<{ ref: string }>).map((r) => r.ref).filter((r) => !seenRows.has(r));
  const gone = (db.prepare('SELECT d.ref FROM memory_docs d JOIN episodes e ON e.source_ref = d.ref WHERE e.deleted_at IS NOT NULL').all() as Array<{ ref: string }>).map((r) => r.ref);
  const removed = removeDocs([...stale, ...gone]);
  return { docs: n, added, updated, removed };
}

function dropFts(rowid: number): void {
  db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rowid);
}
/** Take docs out of the index (and every vector table). Returns how many went. */
export function removeDocs(refs: string[]): number {
  ensureSearch();
  if (!refs.length) return 0;
  const vecTables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memory_vec_%'").all() as Array<{ name: string }>).map((r) => r.name);
  const get = db.prepare('SELECT rowid FROM memory_docs WHERE ref = ?');
  let n = 0;
  db.transaction(() => {
    for (const ref of refs) {
      const had = get.get(ref) as { rowid: number } | undefined;
      if (had) { dropFts(had.rowid); n += db.prepare('DELETE FROM memory_docs WHERE rowid = ?').run(had.rowid).changes; }
      db.prepare('DELETE FROM doc_people WHERE ref = ?').run(ref);
      for (const t of vecTables) db.prepare(`DELETE FROM ${t} WHERE ref = ?`).run(ref);
    }
  })();
  return n;
}

// ---------- keyword ----------

const STOP = new Set('a an the and or but of to in on at for with from by is are was were be been being do does did have has had what whats when where who whom which why how my me i im it its this that these those you your we our us they them their he she his her can could should would will just about any there here than then so if as not no yes ok okay last first much many get got'.split(' '));
export const queryTokens = (q: string) => [...new Set(q.toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)))];
/** FTS5 BM25, question words (minus stopwords) OR'd together, best first. */
export function ftsSearch(q: string, n = 50): string[] {
  ensureSearch();
  const t = queryTokens(q);
  if (!t.length) return [];
  return (db.prepare('SELECT d.ref FROM memory_fts f JOIN memory_docs d ON d.rowid = f.rowid WHERE memory_fts MATCH ? ORDER BY bm25(memory_fts) LIMIT ?')
    .all(t.map((w) => `"${w.replace(/"/g, '')}"`).join(' OR '), n) as Array<{ ref: string }>).map((r) => r.ref);
}

// ---------- vectors (optional) ----------

/** The embedding model, or null when meaning search is off (the default). */
export const embedModel = (): string | null => process.env.MEMORY_EMBED_MODEL?.trim() || null;
export const vecTable = (model: string) => `memory_vec_${model.replace(/^.*\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
export function ensureVecTable(model: string): string {
  const t = vecTable(model);
  db.exec(`CREATE TABLE IF NOT EXISTS ${t} (ref TEXT PRIMARY KEY, hash TEXT NOT NULL, vec BLOB NOT NULL)`);
  return t;
}
/** The text a doc is embedded from (capped), and its hash, so a vector is redone only when its text changes. */
export const embedText = (body: string) => body.slice(0, 1500);
export const embedHash = (body: string) => sha(embedText(body));

/** Every vector of one model in memory, brute-force cosine (vectors are normalized). */
export class VectorIndex {
  readonly pos = new Map<string, number>();
  constructor(readonly refs: string[], readonly data: Float32Array, readonly dim: number) { refs.forEach((r, i) => this.pos.set(r, i)); }
  static load(model: string, conn: Pick<typeof db, 'prepare'> = db, table = vecTable(model)): VectorIndex {
    const rows = conn.prepare(`SELECT ref, vec FROM ${table}`).all() as Array<{ ref: string; vec: Buffer }>;
    const dim = rows.length ? rows[0].vec.byteLength / 4 : 0;
    const data = new Float32Array(rows.length * dim);
    rows.forEach((r, i) => data.set(new Float32Array(r.vec.buffer, r.vec.byteOffset, dim), i * dim));
    return new VectorIndex(rows.map((r) => r.ref), data, dim);
  }
  private dot(i: number, q: Float32Array): number { let d = 0; const o = i * this.dim; for (let k = 0; k < this.dim; k++) d += this.data[o + k] * q[k]; return d; }
  /** Best n refs for a query vector, optionally only among some refs. */
  search(q: Float32Array, n = 50, only?: Iterable<string>): string[] {
    const best: Array<{ i: number; s: number }> = [];
    const consider = (i: number) => {
      const s = this.dot(i, q);
      if (best.length < n || s > best[best.length - 1].s) { best.push({ i, s }); best.sort((a, b) => b.s - a.s); if (best.length > n) best.pop(); }
    };
    if (only) { for (const r of only) { const i = this.pos.get(r); if (i !== undefined) consider(i); } }
    else for (let i = 0; i < this.refs.length; i++) consider(i);
    return best.map((b) => this.refs[b.i]);
  }
}

export type Embed = (texts: string[], kind: 'query' | 'doc') => Promise<Float32Array[]>;
const EMBED_DIR = () => process.env.MEMORY_EMBED_DIR || join(process.env.HOME ?? '', '.cache', 'assistant-embed');
/**
 * A local embedder through transformers.js, installed outside the repo (MEMORY_EMBED_DIR, not a dependency):
 *   mkdir -p ~/.cache/assistant-embed && cd ~/.cache/assistant-embed && npm i @huggingface/transformers
 */
export async function localEmbedder(model: string): Promise<Embed> {
  type Pipe = (texts: string[], o: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array }>;
  const tf = await import(join(EMBED_DIR(), 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')) as {
    env: { cacheDir: string }; pipeline: (task: 'feature-extraction', model: string, o: { dtype: string }) => Promise<Pipe> };
  tf.env.cacheDir = join(EMBED_DIR(), 'models');
  const fe = await tf.pipeline('feature-extraction', model, { dtype: 'q8' });
  const lead = /bge/i.test(model) ? 'Represent this sentence for searching relevant passages: ' : '';
  return async (texts, kind) => {
    const out = await fe(texts.map((t) => (kind === 'query' ? lead + t : embedText(t))), { pooling: /bge/i.test(model) ? 'cls' : 'mean', normalize: true });
    const data = out.data; const dim = data.length / texts.length;
    return texts.map((_t, i) => data.slice(i * dim, (i + 1) * dim));
  };
}

/** Embed docs whose text changed (or that have no vector yet) into the model's own table. */
export async function embedDocs(model: string, embed: Embed, o: { batch?: number; log?: (s: string) => void; only?: Set<string>; max?: number } = {}): Promise<{ embedded: number; kept: number }> {
  ensureSearch();
  const t = ensureVecTable(model);
  const have = new Map((db.prepare(`SELECT ref, hash FROM ${t}`).all() as Array<{ ref: string; hash: string }>).map((r) => [r.ref, r.hash]));
  let todo = (db.prepare('SELECT ref, body FROM memory_docs').all() as Array<{ ref: string; body: string }>).filter((d) => (!o.only || o.only.has(d.ref)) && have.get(d.ref) !== embedHash(d.body));
  if (o.max != null) todo = todo.slice(0, o.max);
  // Similar lengths together, so a batch pads little.
  todo.sort((a, b) => embedText(a.body).length - embedText(b.body).length);
  const put = db.prepare(`INSERT OR REPLACE INTO ${t} (ref, hash, vec) VALUES (?, ?, ?)`);
  const b = o.batch ?? 32;
  for (let i = 0; i < todo.length; i += b) {
    const chunk = todo.slice(i, i + b);
    const vecs = await embed(chunk.map((d) => d.body), 'doc');
    db.transaction(() => chunk.forEach((d, j) => put.run(d.ref, embedHash(d.body), Buffer.from(vecs[j].buffer, vecs[j].byteOffset, vecs[j].byteLength))))();
    if (o.log && (i / b) % 50 === 0) o.log(`[embed ${model}] ${i + chunk.length}/${todo.length}`);
  }
  return { embedded: todo.length, kept: have.size - todo.filter((d) => have.has(d.ref)).length };
}

/**
 * One heavy job at a time: embedding refuses to start with too little free memory. macOS counts cached pages as used,
 * so os.freemem() reads near zero on a healthy Mac: memory_pressure's free percentage is asked first.
 */
export function embedGuard(minFreePct = Number(process.env.MEMORY_EMBED_MIN_FREE_PCT ?? 25), readPct: () => number | null = memoryFreePct): string | null {
  const pct = readPct();
  if (pct != null && pct < minFreePct) return `memory is ${pct}% free (needs ${minFreePct}%); try later`;
  return null;
}
function memoryFreePct(): number | null {
  try { const m = /free percentage:\s*(\d+)/.exec(execFileSync('memory_pressure', { encoding: 'utf8', timeout: 10_000 })); if (m) return Number(m[1]); } catch { /* not macOS */ }
  return Math.round((freemem() / totalmem()) * 100);
}

// Meaning search in the service, only when switched on: the model loads once, the first time it's needed.
let liveEmbed: Promise<Embed | null> | null = null;
let liveVectors: { model: string; at: number; index: VectorIndex } | null = null;
async function liveMeaning(): Promise<{ embed: Embed; vectors: VectorIndex } | null> {
  const model = embedModel();
  if (!model || !hasTable(vecTable(model))) return null;
  liveEmbed ??= localEmbedder(model).catch((err) => { console.error('[memory] embedder unavailable:', (err as Error).message); return null; });
  const embed = await liveEmbed;
  if (!embed) return null;
  if (!liveVectors || liveVectors.model !== model || Date.now() - liveVectors.at > 30 * 60_000) liveVectors = { model, at: Date.now(), index: VectorIndex.load(model) };
  return { embed, vectors: liveVectors.index };
}

// ---------- people in the question ----------

/** The people a question names. The owner is left out. */
export function peopleInQuestion(q: string): number[] { return mentionsIn(q, true); }
export function docsOfPeople(ids: number[]): string[] {
  if (!ids.length) return [];
  return (db.prepare(`SELECT DISTINCT ref FROM doc_people WHERE person_id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ ref: string }>).map((r) => r.ref);
}

// ---------- merging ----------

export interface RankedList { name: string; refs: string[]; weight: number }
/** Weighted reciprocal-rank fusion: each list adds weight / (k + rank) to a ref (rank from 1). Ties keep first-seen order. */
export function rrf(lists: RankedList[], k = 60): Array<{ ref: string; score: number }> {
  const sc = new Map<string, number>();
  for (const l of lists) { if (!l.weight) continue; l.refs.forEach((r, i) => sc.set(r, (sc.get(r) ?? 0) + l.weight / (k + i + 1))); }
  return [...sc.entries()].map(([ref, score]) => ({ ref, score })).sort((a, b) => b.score - a.score);
}

export interface Weights { fts: number; vec: number; people: number; reply: number; recency: number; k: number;
  /** A boost, not a list: a merged hit that names a person from the question scores (1 + peopleBoost)×. */
  peopleBoost?: number }
export const DEFAULT_WEIGHTS: Weights = { fts: 1, vec: 1, people: 0, reply: 0, recency: 0, k: 60 };
/** Tuned on a few hundred real memory questions (keyword 1.5, meaning 1, the reply after an ask 1.5, recency 1). */
export const TUNED_WEIGHTS: Weights = { fts: 1.5, vec: 1, people: 0.5, reply: 1.5, recency: 1, k: 20 };

/** The line right after one of the owner's questions or texts (in its thread): where the answer usually is. */
export function nextInThread(ref: string): string | null {
  const d = db.prepare('SELECT thread_ref, t_ref, trust FROM memory_docs WHERE ref = ?').get(ref) as { thread_ref: string | null; t_ref: string | null; trust: string } | undefined;
  if (!d?.thread_ref || d.trust !== 'owner' || !d.t_ref) return null;
  const n = db.prepare("SELECT ref FROM memory_docs WHERE thread_ref = ? AND t_ref >= ? AND ref != ? AND trust != 'owner' ORDER BY t_ref, rowid LIMIT 1").get(d.thread_ref, d.t_ref, ref) as { ref: string } | undefined;
  return n?.ref ?? null;
}

export interface Lists { fts: string[]; vec: string[]; people: string[]; direct: number[] }
/** The raw lists for a question (each up to n). The people list is ranked by keyword (and meaning) within their docs. */
export async function searchLists(q: string, o: { vectors?: VectorIndex | null; embed?: Embed | null; n?: number; qvec?: Float32Array } = {}): Promise<Lists> {
  const n = o.n ?? 50;
  const fts = ftsSearch(q, n);
  const qvec = o.qvec ?? (o.vectors && o.embed ? (await o.embed([q], 'query'))[0] : undefined);
  const vec = qvec && o.vectors ? o.vectors.search(qvec, n) : [];
  const direct = peopleInQuestion(q);
  const refs = docsOfPeople(direct);
  let people: string[] = [];
  if (refs.length) {
    const set = new Set(refs); const kw = ftsSearch(q, 3000).filter((r) => set.has(r)).slice(0, n);
    people = qvec && o.vectors ? rrf([{ name: 'vec', refs: o.vectors.search(qvec, n, refs), weight: 1 }, { name: 'fts', refs: kw, weight: 1 }], 20).slice(0, n).map((x) => x.ref) : kw;
  }
  return { fts, vec, people, direct };
}

/** Merge the lists with weights, add the reply list from the merged top, and (if weighted) a recency boost. */
export function fuse(l: Lists, w: Weights, o: { now?: number; limit?: number } = {}): string[] {
  const base: RankedList[] = [{ name: 'fts', refs: l.fts, weight: w.fts }, { name: 'vec', refs: l.vec, weight: w.vec }, { name: 'people', refs: l.people, weight: w.people }];
  let merged = rrf(base, w.k);
  if (w.reply) {
    const reply: string[] = [];
    for (const m of merged.slice(0, 20)) { const nx = nextInThread(m.ref); if (nx && !reply.includes(nx)) reply.push(nx); }
    merged = rrf([...base, { name: 'reply', refs: reply, weight: w.reply }], w.k);
  }
  if (w.recency) {
    const now = o.now ?? Date.now();
    const at = db.prepare('SELECT t_ref FROM memory_docs WHERE ref = ?');
    merged = merged.slice(0, 200).map((m) => {
      const t = Date.parse((at.get(m.ref) as { t_ref: string | null } | undefined)?.t_ref ?? '');
      const age = Number.isFinite(t) ? Math.max(0, (now - t) / 86_400_000) : 365;
      return { ref: m.ref, score: m.score * (1 + w.recency * Math.exp(-age / 30)) };
    }).sort((a, b) => b.score - a.score);
  }
  if (w.peopleBoost && l.direct.length) {
    const theirs = new Set(docsOfPeople(l.direct));
    merged = merged.slice(0, 200).map((m) => (theirs.has(m.ref) ? { ref: m.ref, score: m.score * (1 + w.peopleBoost!) } : m)).sort((a, b) => b.score - a.score);
  }
  return merged.slice(0, o.limit ?? 10).map((m) => m.ref);
}

export interface SearchHit { ref: string; kind: string; t_ref: string | null; trust: string; body: string }
/** The tuned search: the docs for a question, best first. Meaning search joins in only when MEMORY_EMBED_MODEL is set. */
export async function search(q: string, o: { vectors?: VectorIndex | null; embed?: Embed | null; weights?: Weights; limit?: number; now?: number; kinds?: string[] } = {}): Promise<SearchHit[]> {
  ensureSearch();
  let { vectors, embed } = o;
  if (vectors === undefined && embed === undefined) {
    const live = await liveMeaning().catch(() => null);
    vectors = live?.vectors ?? null; embed = live?.embed ?? null;
  }
  const lists = await searchLists(q, { vectors, embed });
  const refs = fuse(lists, o.weights ?? TUNED_WEIGHTS, { now: o.now, limit: (o.limit ?? 10) * (o.kinds ? 4 : 1) });
  const get = db.prepare('SELECT ref, kind, t_ref, trust, body FROM memory_docs WHERE ref = ?');
  const hits = refs.map((r) => get.get(r) as SearchHit | undefined).filter((h): h is SearchHit => !!h);
  return (o.kinds ? hits.filter((h) => o.kinds!.includes(h.kind)) : hits).slice(0, o.limit ?? 10);
}
