// Playbooks: the assistant follows each project's how-to instead of asking the owner how. A project's folder
// already says how it does things (its CLAUDE.md, a docs/ page on outreach), and so do the owner's own how-to
// files. This indexes those files per thing in src/entities.ts and picks the one a request needs.
//
// What counts:
//   - for each project with a Folder in context/shared/projects.md: its top-level *.md (CLAUDE.md, AGENTS.md,
//     README.md...), docs/**/*.md and skills/*/SKILL.md, filed under that project
//   - each project's Playbook file (the projects file's Playbook column), filed under that project
//   - the owner's own how-to files: context/playbooks/*.md and context/playbooks/*/SKILL.md (gitignored, personal),
//     plus any folders in ASSISTANT_PLAYBOOKS_DIR. Each is filed under every project or area it names; one that
//     names nothing is offered to any request on a stricter bar.
// Never: anything under a `private` folder, hidden folders, worktrees, node_modules or build output.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import db from './db.js';
import { contextRoot, expandHome, findEntities, getEntity, type Entity } from './entities.js';

export interface Playbook { id: number; entity_id: number; path: string; title: string; about: string; kind: 'skill' | 'guide' | 'doc'; heads: string }

db.exec(`CREATE TABLE IF NOT EXISTS playbooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  about TEXT NOT NULL,
  kind TEXT NOT NULL,
  heads TEXT NOT NULL DEFAULT '',
  mtime INTEGER NOT NULL,
  UNIQUE (entity_id, path)
)`);

/** Entity id for how-to files that belong to no one thing: offered to any request. */
export const ANY = 0;

/** The owner's own how-to folders: context/playbooks/ plus ASSISTANT_PLAYBOOKS_DIR (comma list). */
export const playbookDirs = (): string[] => [join(contextRoot(), 'playbooks'), ...(process.env.ASSISTANT_PLAYBOOKS_DIR ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(expandHome)];
const SKIP = new Set(['node_modules', 'worktrees', 'dist', 'build', 'out', 'coverage', 'private', 'archive', 'vendor']);
const MAX_FILES_PER_FOLDER = 400;
/** Files whose name says "this is how we do X". */
const GUIDE = /(playbook|guide|how-?to|process|sop|runbook|rules|standard|voice|template|checklist|positioning|outreach|flow|pipeline)/i;

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const tilde = (p: string) => { const h = homedir(); return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };

/** Title and one-line summary of a markdown file: frontmatter name/description, else first heading and paragraph. */
export function summarize(md: string, fallback: string): { title: string; about: string } {
  const fm = md.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    const name = fm[1]!.match(/^name:\s*(.+)$/m)?.[1]?.replace(/^["']|["']$/g, '').trim();
    const desc = fm[1]!.match(/^description:\s*(.+)$/m)?.[1]?.replace(/^["']|["']$/g, '').trim();
    if (desc) return { title: name || fallback, about: clip(desc, 400) };
  }
  const body = md.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const title = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallback;
  const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith('#') && !p.startsWith('|') && !p.startsWith('```') && p.length > 30) ?? '';
  return { title: clip(title, 120), about: clip(para.replace(/[*_`>]/g, ''), 300) };
}

function mdFiles(dir: string, out: string[], depth = 0): void {
  if (out.length >= MAX_FILES_PER_FOLDER || depth > 5 || !existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || SKIP.has(name)) continue;
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) mdFiles(p, out, depth + 1);
    else if (/\.md$/i.test(name) && st.size <= 200_000) out.push(p);
    if (out.length >= MAX_FILES_PER_FOLDER) return;
  }
}

/** The files in a project's folder that say how it does things. */
export function folderFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) if (/\.md$/i.test(name) && !/^(CHANGELOG|LICENSE)/i.test(name)) out.push(join(dir, name));
  mdFiles(join(dir, 'docs'), out);
  const skills = join(dir, 'skills');
  if (existsSync(skills)) for (const s of readdirSync(skills)) if (existsSync(join(skills, s, 'SKILL.md'))) out.push(join(skills, s, 'SKILL.md'));
  return out;
}

const kindOf = (path: string): Playbook['kind'] => (basename(path) === 'SKILL.md' ? 'skill' : GUIDE.test(basename(path)) || /^(CLAUDE|AGENTS)\.md$/.test(basename(path)) ? 'guide' : 'doc');

/** The section headings of a file, as one line: what it covers. */
export const headingsOf = (md: string) => clip([...md.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1]).join(' · '), 1500);

// The owner's own how-to files: each *.md, and each folder's SKILL.md, in every playbook folder.
function ownFiles(): Array<{ path: string; name: string }> {
  const out: Array<{ path: string; name: string }> = [];
  for (const dir of playbookDirs()) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.') || SKIP.has(name)) continue;
      const p = join(dir, name);
      if (/\.md$/i.test(name) && !/^README\.md$/i.test(name)) out.push({ path: p, name: basename(name, '.md') });
      else if (existsSync(join(p, 'SKILL.md'))) out.push({ path: join(p, 'SKILL.md'), name });
    }
  }
  return out;
}

/** Rebuild the index from every project's folder and playbook, and the owner's own how-to files. */
export function refreshPlaybooks(): { files: number; own: number } {
  const projects = db.prepare("SELECT * FROM entities WHERE kind IN ('project', 'business') AND (folder IS NOT NULL OR playbook IS NOT NULL)").all() as Entity[];
  const rows: Array<Omit<Playbook, 'id'> & { mtime: number }> = [];
  const read = (p: string) => { try { return { md: readFileSync(p, 'utf8'), mtime: statSync(p).mtimeMs | 0 }; } catch { return null; } };
  const add = (entityId: number, f: string, kind: Playbook['kind'], fallback: string) => {
    const r = read(f);
    if (!r) return false;
    const { title, about } = summarize(r.md, fallback);
    rows.push({ entity_id: entityId, path: f, title, about, kind, heads: headingsOf(r.md), mtime: r.mtime });
    return true;
  };
  for (const e of projects) {
    // The project's own named how-to: the owner wrote it for this very thing.
    if (e.playbook && !/(^|\/)private\//.test(e.playbook)) add(e.id, e.playbook, 'skill', basename(e.playbook, '.md'));
    if (e.folder && existsSync(e.folder)) for (const f of folderFiles(e.folder)) if (f !== e.playbook) add(e.id, f, kindOf(f), basename(f, '.md'));
  }
  // The owner's own how-tos: filed under every project or area the file's name and summary name.
  let own = 0;
  for (const { path, name } of ownFiles()) {
    const r = read(path);
    if (!r) continue;
    const { title, about } = summarize(r.md, name);
    const owners = findEntities(`${name.replace(/[-_]/g, ' ')} ${title} ${about}`, { kinds: ['project', 'business', 'area'] });
    const heads = headingsOf(r.md);
    for (const o of owners.slice(0, 3)) { rows.push({ entity_id: o.id, path, title, about, kind: 'skill', heads, mtime: r.mtime }); own++; }
    if (!owners.length) { rows.push({ entity_id: ANY, path, title, about, kind: 'skill', heads, mtime: r.mtime }); own++; }
  }
  db.transaction(() => {
    db.exec('DELETE FROM playbooks');
    const ins = db.prepare('INSERT OR REPLACE INTO playbooks (entity_id, path, title, about, kind, heads, mtime) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.entity_id, r.path, r.title, r.about, r.kind, r.heads, r.mtime);
  })();
  return { files: rows.length, own };
}

export function playbooksFor(entityId: number): Playbook[] {
  return db.prepare("SELECT * FROM playbooks WHERE entity_id = ? ORDER BY CASE kind WHEN 'skill' THEN 0 WHEN 'guide' THEN 1 ELSE 2 END, mtime DESC").all(entityId) as Playbook[];
}

const STOP = new Set('a an the and or for to of in on at with by from my our your their they them this that it is be do make draft write send new one some about please can you me up get'.split(' '));
const stem = (w: string) => w.replace(/(ings?|ed|es|s)$/, '');
/** Words people use for the same thing a file calls something else. */
const SAME: Record<string, string> = { intro: 'outreach', introduction: 'outreach', pitch: 'outreach', dm: 'outreach', reachout: 'outreach', reel: 'video', short: 'video', caption: 'post' };
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => (w.length >= 3 || w === 'dm') && !STOP.has(w)).flatMap((w) => (SAME[w] && SAME[w] !== w ? [stem(w), SAME[w]!] : [stem(w)]));

/**
 * The playbook a request needs, among the things it's about (or the things given). Scored on the words the
 * request shares with the file's name, title and summary; the file name counts most. Null below a clear match,
 * so an ordinary message brings nothing in.
 */
export function pickPlaybook(request: string, entityIds?: number[]): (Playbook & { score: number; entity: string }) | null {
  const ids = entityIds ?? findEntities(request, { kinds: ['project', 'business', 'area'] }).map((e) => e.id);
  const q = new Set(words(request));
  // The thing's own names don't tell playbooks apart.
  for (const id of ids) for (const w of words(getEntity(id)?.name ?? '')) q.delete(w);
  if (!q.size) return null;
  let best: (Playbook & { score: number; entity: string }) | null = null;
  // The things it's about first; how-tos that belong to nothing are offered to every request, on a stricter bar.
  for (const id of [...ids, ANY]) {
    for (const p of playbooksFor(id)) {
      const file = new Set(words(basename(p.path) === 'SKILL.md' ? basename(dirname(p.path)) : basename(p.path, '.md')));
      const title = new Set(words(p.title));
      const body = new Set(words(`${p.about} ${p.heads}`));
      let score = 0;
      let named = 0;
      for (const w of q) { const s = file.has(w) ? 3 : title.has(w) ? 2 : body.has(w) ? 1 : 0; score += s; if (s >= 2) named++; }
      score += p.kind === 'skill' ? 0.5 : p.kind === 'guide' ? 0.3 : 0;
      // The owner's own how-to for this very thing needs only one word in common; any other file needs a clear match.
      const bar = id === ANY ? (named >= 2 ? 6 : Infinity) : p.kind === 'skill' ? 1.5 : 3;
      if (score >= bar && (!best || score > best.score)) best = { ...p, score, entity: getEntity(id)?.name ?? '' };
    }
  }
  return best;
}

/** The playbook as the model reads it: where it is, then its text cut to fit. */
export function renderPlaybook(p: Playbook, maxChars = 6000): string {
  let md = '';
  try { md = readFileSync(p.path, 'utf8'); } catch { return ''; }
  const where = tilde(p.path);
  const body = md.length > maxChars ? `${md.slice(0, maxChars)}\n…(cut; the rest is in ${where})` : md;
  return `How ${p.kind === 'skill' ? "this is done (the owner's own how-to)" : 'this is done'}: ${p.title} (${where})\n${body}`;
}

/** The "How we do it" list for a thing: the files, best first. */
export function howLines(entityId: number, max = 8): Array<{ t: string; src: string[] }> {
  return playbooksFor(entityId).filter((p) => p.kind !== 'doc').slice(0, max).map((p) => ({ t: clip(`${p.title}: ${p.about}`, 200), src: [`doc:${tilde(p.path)}`] }));
}
