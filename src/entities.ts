// Things and links: one index of the things in the owner's life and how they connect. Facts, people and pages
// already existed but nothing joined them: a name in a fact, a calendar title and a text were three unrelated
// strings. A thing (entity) is one person, project, business, org or area with every name it goes by; a link
// says how two things relate (works on, works at, part of).
//
// The store of truth stays where it was: the people table and person pages, the areas (src/lib/context-areas.ts),
// the profile's people (their `aliases` are nicknames), and the owner's own projects file. seedEntities() rebuilds
// this index from them every night and is safe to run any time. Links learned some other way (source not 'seed')
// survive a reseed.
//
// THE PROJECTS FILE (optional, personal, gitignored): context/shared/projects.md. One markdown table per section;
// a section whose heading says "business" or "client" holds businesses, the rest projects. Columns, any order,
// only Project is required:
//   ## Projects
//   | Project | Folder | Stage | Next step | Area | Playbook |
//   |---|---|---|---|---|---|
//   | Garden plan (the garden) | ~/Projects/garden | Planning | Order seeds | garden | ~/Projects/garden/how-we-plant.md |
// Folder: where the project's notes live (its CLAUDE.md, AGENTS.md, README.md, docs/ and skills/ become its playbooks,
// src/playbooks.ts). Area: the key of the area it is part of. Playbook: one how-to file for it. A name in brackets
// is another name it goes by.
//
// Read side: findEntities(text) names the things a message is about; neighbors(id) is what's linked to one.
// `forget` (src/memory/forget.ts) deletes a thing by its name, with its names and links.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import { isForgotten } from './memory/forgotten.js';
import { getProfileConfig } from './config.js';
import { areas } from './lib/context-areas.js';
import { scheduleCron } from './lib/cron.js';
import { parseStrEnv } from './lib/env.js';
import './context-pages.js'; // its tables, read when seeding people

export type EntityKind = 'me' | 'person' | 'project' | 'business' | 'org' | 'area';
export interface Entity { id: number; kind: EntityKind; key: string; name: string; folder: string | null; status: string | null; page_key: string | null; note: string | null; playbook: string | null }
export interface EntityLink { a: number; b: number; rel: string; source: string }
export interface Found extends Entity { alias: string; weight: number }

db.exec(`CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  folder TEXT,
  status TEXT,
  page_key TEXT,
  note TEXT,
  playbook TEXT,
  seen_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS entity_aliases (
  alias TEXT NOT NULL,
  entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  weight INTEGER NOT NULL,
  PRIMARY KEY (alias, entity_id)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS entity_links (
  a INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  b INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  rel TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed',
  valid_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (a, b, rel)
)`);
db.exec('CREATE INDEX IF NOT EXISTS entity_links_b ON entity_links(b)');
try { db.exec('ALTER TABLE facts ADD COLUMN entity_id INTEGER'); } catch { /* already there */ }
db.exec('CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(entity_id)');

const __dirname = dirname(fileURLToPath(import.meta.url));
export const contextRoot = (): string => process.env.ASSISTANT_CONTEXT_ROOT?.trim() || join(__dirname, '..', 'context');
export const projectsFile = (): string => join(contextRoot(), 'shared', 'projects.md');
/** "~/x" → the home folder; anything else as written. */
export const expandHome = (p: string): string => (p.startsWith('~/') || p === '~' ? join(homedir(), p.slice(1)) : p);

/** Lower case, accents and punctuation off, single spaces. */
export const norm = (s: string): string => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9#@]+/g, ' ').trim();

/** Words that are names of things but also plain English: kept as names (weight 0) but never enough to find the thing. */
const PLAIN = new Set(['home', 'money', 'health', 'family', 'office', 'work', 'project', 'meeting', 'support', 'team']);

/** Relationships that make a contact one of the owner's people (not a lead or a company record). */
const PERSONAL = /^(wife|husband|spouse|partner|son|daughter|kid|child|mom|mother|dad|father|parent|brother|sister|sibling|family|friend|colleague|boss|manager|coworker|neighbor|in-?law|cousin|aunt|uncle|grand\w*)$/i;
const NOT_A_PERSON = /\b(inc|llc|ltd|support|team|store|bank|card|company|corp|group|services)\b/i;

// ── Writing ──────────────────────────────────────────────────────────────────

type Extra = { folder?: string | null; status?: string | null; page_key?: string | null; note?: string | null; playbook?: string | null };
function upsert(kind: EntityKind, key: string, name: string, extra: Extra = {}): number {
  if (isForgotten(key, name)) return 0; // the owner asked to forget it (src/memory/forgotten.ts)
  db.prepare(`INSERT INTO entities (kind, key, name, folder, status, page_key, note, playbook) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, name = excluded.name, folder = excluded.folder,
      status = COALESCE(excluded.status, entities.status), page_key = COALESCE(excluded.page_key, entities.page_key),
      note = COALESCE(excluded.note, entities.note), playbook = excluded.playbook, seen_at = datetime('now')`)
    .run(kind, key, name, extra.folder ?? null, extra.status ?? null, extra.page_key ?? null, extra.note ?? null, extra.playbook ?? null);
  return (db.prepare('SELECT id FROM entities WHERE key = ?').get(key) as { id: number }).id;
}

export function addAlias(entityId: number, alias: string, weight: number): void {
  const a = norm(alias);
  if (!entityId || a.length < 2) return;
  const w = PLAIN.has(a) ? 0 : weight;
  db.prepare('INSERT INTO entity_aliases (alias, entity_id, weight) VALUES (?, ?, ?) ON CONFLICT(alias, entity_id) DO UPDATE SET weight = MAX(weight, excluded.weight)').run(a, entityId, w);
}

/** Link two things. Learned links (source other than 'seed') survive reseeds. */
export function link(a: number, b: number, rel: string, source = 'seed', validUntil: string | null = null): void {
  if (!a || !b || a === b) return;
  db.prepare('INSERT INTO entity_links (a, b, rel, source, valid_until) VALUES (?, ?, ?, ?, ?) ON CONFLICT(a, b, rel) DO UPDATE SET valid_until = excluded.valid_until')
    .run(a, b, rel, source, validUntil);
}

// ── Seeding from what already exists ─────────────────────────────────────────

export interface ProjectRow { name: string; folder: string | null; stage: string; next: string; area: string | null; playbook: string | null; section: string }

/** The project tables in the projects file (format at the top of this file). */
export function parseProjects(md: string): ProjectRow[] {
  const out: ProjectRow[] = [];
  let section = '';
  let cols: string[] = [];
  for (const line of md.split('\n')) {
    const h = line.match(/^##\s+(.+)/);
    if (h) { section = h[1]!.trim(); cols = []; continue; }
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().split('|').slice(1, -1).map((c) => c.trim());
    if (/^-+$/.test(cells[0]?.replace(/[:\s]/g, '') ?? '')) continue;
    if (cells[0]?.toLowerCase() === 'project') { cols = cells.map((c) => c.toLowerCase()); continue; }
    if (!cols.length || !cells[0]) continue;
    const at = (...names: string[]) => { for (const c of names) { const i = cols.indexOf(c); if (i >= 0) return cells[i] ?? ''; } return ''; };
    const folder = at('folder', 'repo');
    const playbook = at('playbook', 'how-to', 'howto');
    const area = at('area').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    out.push({ name: cells[0], folder: folder || null, stage: at('stage'), next: at('next step', 'next'), area: area || null, playbook: playbook || null, section });
  }
  return out;
}

/** The plain words in an area's match pattern: /\b(garden|tomatoes|compost)\b/ → garden, tomatoes, compost. */
export function areaWords(re: RegExp): string[] {
  const m = re.source.match(/^\\b\((.*)\)\\b$/);
  if (!m) return [];
  return m[1]!.split('|').map((w) => w.replace(/\\s\+?|\[ -\]\??|\\s/g, ' ').replace(/-\?/g, '-')).filter((w) => /^[a-z][a-z -]+[a-z]$/.test(w));
}

const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

const projectKind = (section: string): EntityKind => (/business|client/i.test(section) ? 'business' : 'project');
const slug = (s: string) => norm(s).replace(/\s+/g, '-');

/** Names a project goes by: "Garden plan (the garden)" → garden plan, the garden, gp; folder ~/x/garden-plan → garden plan. */
export function projectAliases(p: ProjectRow): string[] {
  const out = new Set<string>();
  const base = p.name.replace(/\(.*?\)/g, '').trim();
  out.add(base);
  for (const m of p.name.matchAll(/\(([^)]+)\)/g)) if (m[1]!.split(' ').length <= 3) out.add(m[1]!);
  if (p.folder) { const f = basename(p.folder.replace(/\/+$/, '')); if (f && f !== '~') { out.add(f); out.add(f.replace(/[-_]/g, ' ')); } }
  const initials = base.split(/\s+/).filter(Boolean);
  if (initials.length >= 2 && initials.length <= 3) out.add(initials.map((w) => w[0]).join(''));
  return [...out].filter((a) => norm(a).length >= 2);
}

export interface SeedResult { entities: number; aliases: number; links: number; factsLinked: number }

const ownerName = (): string => { try { return getProfileConfig().owner.name || 'the owner'; } catch { return 'the owner'; } };
const profilePeople = () => { try { return getProfileConfig().people ?? []; } catch { return []; } };

/** Rebuild the index from people, pages, the profile, the areas and the projects file. Safe to run any time. */
export function seedEntities(opts: { projectsMd?: string | null } = {}): SeedResult {
  const projectsMd = opts.projectsMd !== undefined ? opts.projectsMd : (existsSync(projectsFile()) ? readFileSync(projectsFile(), 'utf8') : null);
  const started = (db.prepare("SELECT datetime('now', '-1 second') t").get() as { t: string }).t;
  db.transaction(() => {
    db.exec("DELETE FROM entity_links WHERE source = 'seed'");
    db.exec('DELETE FROM entity_aliases');
    const me = upsert('me', 'me', ownerName());
    addAlias(me, ownerName(), 3);

    // Areas of the owner's life.
    const areaIds = new Map<string, number>();
    for (const a of areas()) {
      const id = upsert('area', `area:${a.key}`, a.title, { page_key: `area:${a.key}` });
      areaIds.set(a.key, id);
      addAlias(id, a.title, 2);
      addAlias(id, a.key.replace(/-/g, ' '), 2);
      for (const alt of areaWords(a.match)) addAlias(id, alt, 2);
    }

    // Projects and businesses.
    if (projectsMd) {
      for (const p of parseProjects(projectsMd)) {
        const key = `project:${slug(p.name.replace(/\(.*?\)/g, ''))}`;
        const id = upsert(projectKind(p.section), key, p.name.replace(/\s*\(.*?\)\s*/g, ' ').trim(), {
          folder: p.folder ? expandHome(p.folder) : null, status: p.stage || null, note: p.next || null, playbook: p.playbook ? expandHome(p.playbook) : null,
        });
        for (const a of projectAliases(p)) addAlias(id, a, a.length <= 3 ? 1 : 3);
        link(me, id, /business|client/i.test(p.section) ? 'runs' : 'works on');
        if (p.area && areaIds.has(p.area)) link(id, areaIds.get(p.area)!, 'part of');
      }
    }

    // People: everyone with a page, everyone with a stated relationship, and anyone with three or more interactions.
    const people = db.prepare(`SELECT p.id, p.name, p.company, p.relationship FROM people p
      WHERE EXISTS (SELECT 1 FROM context_pages c WHERE c.key = 'person:' || p.id)
         OR LOWER(TRIM(COALESCE(p.relationship, ''))) NOT IN ('', 'lead', 'company', 'other', 'recruiter', 'vendor', 'prospect')
         OR (SELECT COUNT(*) FROM interactions i WHERE i.person_id = p.id) >= 3`).all() as Array<{ id: number; name: string; company: string | null; relationship: string | null }>;
    const talks = (id: number) => (db.prepare('SELECT COUNT(*) n FROM interactions WHERE person_id = ?').get(id) as { n: number }).n;
    // A first name belongs to whoever the owner deals with far more than anyone else of that name.
    const byFirst = new Map<string, Array<{ id: number; n: number }>>();
    const orgs = new Map<string, number>();
    const orgOf = (company: string): number => {
      const k = norm(company);
      let id = orgs.get(k);
      if (!id) { id = upsert('org', `org:${slug(company)}`, company.trim()); orgs.set(k, id); addAlias(id, company, company.length <= 4 ? 1 : 3); }
      return id;
    };
    const personIdByName = new Map<string, number>();
    for (const p of people) {
      const hasPage = !!db.prepare('SELECT 1 FROM context_pages WHERE key = ?').get(`person:${p.id}`);
      const id = upsert('person', `person:${p.id}`, p.name, { page_key: hasPage ? `person:${p.id}` : null, note: p.relationship?.trim() || null });
      personIdByName.set(norm(p.name), id);
      addAlias(id, p.name, NOT_A_PERSON.test(p.name) ? 2 : 3);
      const first = p.name.trim().split(/\s+/)[0];
      if (first && first.length >= 3 && first !== p.name.trim() && !NOT_A_PERSON.test(p.name)) {
        const k = norm(first);
        byFirst.set(k, [...(byFirst.get(k) ?? []), { id, n: talks(p.id) }]);
      }
      if (p.relationship?.trim() && PERSONAL.test(p.relationship.trim())) link(id, me, p.relationship.trim().toLowerCase());
      if (p.company?.trim() && p.company.trim().length >= 2) link(id, orgOf(p.company), 'works at');
    }
    for (const [first, list] of byFirst) {
      list.sort((a, b) => b.n - a.n);
      const [top, second] = list;
      const clear = top && (list.length === 1 || top.n >= Math.max(5, 3 * (second?.n ?? 0)));
      for (const x of list) addAlias(x.id, first, clear && x === top ? 2 : 1);
    }
    // The page aliases the builder learned count too (full names 3, known nicknames 2, first names 1).
    for (const r of (hasTable('context_page_aliases') ? db.prepare("SELECT alias, page_key, weight FROM context_page_aliases WHERE page_key LIKE 'person:%' AND alias NOT LIKE '#%'").all() : []) as Array<{ alias: string; page_key: string; weight: number }>) {
      const e = db.prepare('SELECT id FROM entities WHERE key = ?').get(r.page_key) as { id: number } | undefined;
      if (e) addAlias(e.id, r.alias, r.weight >= 3 ? 3 : r.weight === 2 ? 2 : 1);
    }
    // The profile's people: their nicknames are known names for the person of that name.
    for (const pp of profilePeople()) {
      const id = personIdByName.get(norm(pp.fullName || pp.name)) ?? personIdByName.get(norm(pp.name));
      if (!id) continue;
      for (const a of [pp.name, ...(pp.aliases ?? [])]) if (a && norm(a) !== norm(pp.fullName || pp.name)) addAlias(id, a, 2);
      if (pp.relationship?.trim() && PERSONAL.test(pp.relationship.trim())) link(id, me, pp.relationship.trim().toLowerCase());
    }

    // Things no source names any more go, unless a learned link points at them.
    const gone = db.prepare(`SELECT id FROM entities WHERE seen_at < ? AND kind <> 'me'
      AND NOT EXISTS (SELECT 1 FROM entity_links l WHERE (l.a = entities.id OR l.b = entities.id) AND l.source <> 'seed')`).all(started) as Array<{ id: number }>;
    for (const g of gone) {
      db.prepare('UPDATE facts SET entity_id = NULL WHERE entity_id = ?').run(g.id);
      db.prepare('DELETE FROM entity_links WHERE a = ? OR b = ?').run(g.id, g.id);
      db.prepare('DELETE FROM entities WHERE id = ?').run(g.id);
    }
  })();
  const factsLinked = linkFacts();
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
  return { entities: count('entities'), aliases: count('entity_aliases'), links: count('entity_links'), factsLinked };
}

/** Point each fact at its thing: the person it already names, else a strong name that is its whole subject. */
export function linkFacts(): number {
  let n = 0;
  db.transaction(() => {
    n += db.prepare(`UPDATE facts SET entity_id = (SELECT id FROM entities WHERE key = 'person:' || facts.person_id)
      WHERE person_id IS NOT NULL AND entity_id IS NULL AND EXISTS (SELECT 1 FROM entities WHERE key = 'person:' || facts.person_id)`).run().changes;
    const strong = db.prepare('SELECT alias, entity_id, weight FROM entity_aliases WHERE weight >= 2').all() as Array<{ alias: string; entity_id: number; weight: number }>;
    // The strongest names only; a project beats the area named after it.
    const byAlias = new Map<string, { w: number; ids: number[] }>();
    for (const s of strong) {
      const cur = byAlias.get(s.alias);
      if (!cur || s.weight > cur.w) byAlias.set(s.alias, { w: s.weight, ids: [s.entity_id] });
      else if (s.weight === cur.w) cur.ids.push(s.entity_id);
    }
    const set = db.prepare('UPDATE facts SET entity_id = ? WHERE id = ?');
    for (const f of db.prepare('SELECT id, subject FROM facts WHERE entity_id IS NULL AND active = 1').all() as Array<{ id: number; subject: string }>) {
      const hit = byAlias.get(norm(f.subject));
      if (hit?.ids.length === 1) { set.run(hit.ids[0], f.id); n++; }
    }
  })();
  return n;
}

// ── Reading ──────────────────────────────────────────────────────────────────

const rowToEntity = (r: Entity): Entity => ({ id: r.id, kind: r.kind, key: r.key, name: r.name, folder: r.folder, status: r.status, page_key: r.page_key, note: r.note, playbook: r.playbook });

export function getEntity(idOrKey: number | string): Entity | null {
  const r = (typeof idOrKey === 'number' ? db.prepare('SELECT * FROM entities WHERE id = ?').get(idOrKey) : db.prepare('SELECT * FROM entities WHERE key = ?').get(idOrKey)) as Entity | undefined;
  return r ? rowToEntity(r) : null;
}

/**
 * The things a piece of text is about, best first. Whole names win over parts ("Alex Rivera" beats "Alex");
 * a weak name (a first name, a short form) counts only when nothing stronger covers it and exactly one thing
 * goes by it.
 */
export function findEntities(text: string, opts: { kinds?: EntityKind[]; max?: number } = {}): Found[] {
  const words = norm(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  const look = db.prepare('SELECT a.alias, a.weight, e.* FROM entity_aliases a JOIN entities e ON e.id = a.entity_id WHERE a.alias = ?');
  const covered = new Array<boolean>(words.length).fill(false);
  const out = new Map<number, Found>();
  for (let len = Math.min(5, words.length); len >= 1; len--) {
    for (let i = 0; i + len <= words.length; i++) {
      if (covered.slice(i, i + len).some(Boolean)) continue;
      const phrase = words.slice(i, i + len).join(' ');
      const rows = (look.all(phrase) as Array<Entity & { alias: string; weight: number }>).filter((r) => r.weight > 0 && r.kind !== 'me' && (!opts.kinds || opts.kinds.includes(r.kind)));
      if (!rows.length) continue;
      const top = Math.max(...rows.map((r) => r.weight));
      const best = rows.filter((r) => r.weight === top);
      if (top <= 1 && best.length > 1) continue; // a first name two people share: nobody
      if (top >= 2 && best.length > 1 && best.every((b) => b.kind === 'person')) continue;
      for (const r of best) if (!out.has(r.id) || out.get(r.id)!.weight < r.weight) out.set(r.id, { ...rowToEntity(r), alias: r.alias, weight: r.weight });
      for (let k = i; k < i + len; k++) covered[k] = true;
    }
  }
  return [...out.values()].sort((a, b) => b.weight - a.weight || b.alias.length - a.alias.length).slice(0, opts.max ?? 8);
}

/** What's linked to a thing, both directions. */
export function neighbors(id: number, opts: { rels?: string[]; max?: number } = {}): Array<{ entity: Entity; rel: string; dir: 'out' | 'in' }> {
  const rows = db.prepare(`SELECT l.rel, 'out' dir, e.* FROM entity_links l JOIN entities e ON e.id = l.b WHERE l.a = ? AND (l.valid_until IS NULL OR l.valid_until > datetime('now'))
    UNION ALL SELECT l.rel, 'in' dir, e.* FROM entity_links l JOIN entities e ON e.id = l.a WHERE l.b = ? AND (l.valid_until IS NULL OR l.valid_until > datetime('now'))`).all(id, id) as Array<Entity & { rel: string; dir: 'out' | 'in' }>;
  return rows.filter((r) => !opts.rels || opts.rels.includes(r.rel)).slice(0, opts.max ?? 40).map((r) => ({ entity: rowToEntity(r), rel: r.rel, dir: r.dir }));
}

/** Facts filed under a thing, newest first. */
export function factsFor(id: number, max = 30): Array<{ id: number; subject: string; predicate: string; object: string; fact_type: string; created_at: string }> {
  return db.prepare('SELECT id, subject, predicate, object, fact_type, created_at FROM facts WHERE entity_id = ? AND active = 1 ORDER BY created_at DESC LIMIT ?').all(id, max) as never;
}

/** "Alex Rivera (person; works at Example Bakery)": one line for prompts and pages. */
export function describe(id: number): string {
  const e = getEntity(id);
  if (!e) return '';
  const ns = neighbors(id, { max: 6 }).map((n) => (n.dir === 'out' ? `${n.rel} ${n.entity.name}` : `${n.entity.name} ${n.rel}`));
  const bits = [e.kind === 'me' ? 'the owner' : e.kind, e.status, ...ns].filter(Boolean);
  return `${e.name} (${bits.join('; ')})`;
}

// ── Overnight ────────────────────────────────────────────────────────────────

/** Reseed the things, then reindex the playbooks under them. */
export async function refreshThings(): Promise<void> {
  const r = seedEntities();
  const { refreshPlaybooks } = await import('./playbooks.js');
  const p = refreshPlaybooks();
  console.log(`[entities] ${r.entities} things, ${r.aliases} names, ${r.links} links, ${r.factsLinked} facts filed; ${p.files} playbooks`);
}

/** Nightly at ENTITIES_CRON (before the pages rebuild), and once shortly after start so a fresh install has an index. */
export function startEntities(): void {
  // ENTITIES_ENABLED=false turns the reseed off.
  if (process.env.ENTITIES_ENABLED?.trim().toLowerCase() === 'false') return;
  const run = () => refreshThings().catch((err) => console.warn('[entities] reseed failed:', err instanceof Error ? err.message : err));
  scheduleCron(parseStrEnv('ENTITIES_CRON', '10 3 * * *'), run);
  setTimeout(run, 30_000).unref();
}
