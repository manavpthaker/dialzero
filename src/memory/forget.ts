// Forgetting, across every memory store, when the owner asks ("forget that", "delete what you know about Sam"):
//   facts        deleted (the old forget)
//   statements   deleted: the ones about that subject, and any whose source is a forgotten record entry
//   the record   entries containing the owner's exact words are blanked and kept only as a tombstone, so a refill
//                never brings them back; their search docs and vectors go too
//   pages        the page about that person or area (src/context-pages.ts)
//   things       the thing by that name, its names, links and playbook entries (src/entities.ts); facts filed
//                under it are unfiled
// First a preview with counts per store; nothing changes until the owner confirms.
import db, { deleteFacts, factsForSubject } from '../db.js';
import { ensureEpisodes, hasTable } from './episodes.js';
import { removeDocs } from './search.js';
import { ensureStatements } from './statements.js';
import { markForgotten } from './forgotten.js';

export interface ForgetAsk { factIds?: number[]; subject?: string; phrase?: string }
export interface ForgetPlan { factIds: number[]; statementIds: number[]; episodeIds: string[]; episodeRefs: string[]; pageIds: number[]; thingIds: number[]; preview: string[] }

const MIN_PHRASE = 3;
const pageTable = () => hasTable('context_pages');
const thingTable = () => hasTable('entities');
const hasColumn = (t: string, c: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((r) => r.name === c);

/** What would be forgotten. Read-only. */
export function forgetPlan(ask: ForgetAsk): ForgetPlan {
  ensureEpisodes(); ensureStatements();
  const subject = ask.subject?.trim() ?? '';
  const phrase = ask.phrase?.trim() ?? '';
  const facts = subject ? factsForSubject(subject) : [];
  const factIds = [...new Set([...(ask.factIds ?? []).map(Number).filter((n) => n > 0), ...facts.map((f) => f.id)])];
  const eps = phrase.length >= MIN_PHRASE
    ? db.prepare("SELECT id, source_ref, substr(replace(body_text, char(10), ' '), 1, 90) AS head FROM episodes WHERE deleted_at IS NULL AND (instr(lower(body_text), lower(?)) > 0 OR instr(lower(COALESCE(title, '')), lower(?)) > 0) ORDER BY t_ref").all(phrase, phrase) as Array<{ id: string; source_ref: string; head: string }>
    : [];
  const episodeIds = eps.map((e) => e.id);
  const statementIds = new Set<number>();
  if (subject) for (const r of db.prepare('SELECT id FROM statements WHERE subject_text = ? COLLATE NOCASE').all(subject) as Array<{ id: number }>) statementIds.add(r.id);
  for (let i = 0; i < episodeIds.length; i += 500) {
    const chunk = episodeIds.slice(i, i + 500);
    for (const r of db.prepare(`SELECT id FROM statements WHERE source_episode IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Array<{ id: number }>) statementIds.add(r.id);
  }
  const pageIds = subject && pageTable() ? (db.prepare('SELECT id FROM context_pages WHERE title = ? COLLATE NOCASE OR key = ? COLLATE NOCASE').all(subject, subject) as Array<{ id: number }>).map((r) => r.id) : [];
  const thingIds = subject && thingTable() ? (db.prepare('SELECT id FROM entities WHERE name = ? COLLATE NOCASE').all(subject) as Array<{ id: number }>).map((r) => r.id) : [];
  const preview = [
    ...facts.slice(0, 15).map((f) => `fact #${f.id} ${f.subject} ${f.predicate}: ${f.object}`),
    ...eps.slice(0, 10).map((e) => `record ${e.source_ref}: ${e.head}`),
  ];
  return { factIds, statementIds: [...statementIds], episodeIds, episodeRefs: eps.map((e) => e.source_ref), pageIds, thingIds, preview };
}

export function forgetCounts(p: ForgetPlan): string {
  const parts: Array<[number, string, string]> = [[p.factIds.length, 'fact', 'facts'], [p.statementIds.length, 'statement', 'statements'], [p.episodeIds.length, 'record entry', 'record entries'], [p.pageIds.length, 'page', 'pages'], [p.thingIds.length, 'thing', 'things']];
  const out = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  return out.length ? out.join(', ') : 'nothing';
}

/** Forget what the plan lists. Returns the counts actually removed. */
export function applyForget(p: ForgetPlan): { facts: number; statements: number; record: number; pages: number; things: number } {
  ensureEpisodes(); ensureStatements();
  const out = { facts: 0, statements: 0, record: 0, pages: 0, things: 0 };
  out.facts = deleteFacts(p.factIds);
  removeDocs(p.factIds.map((id) => `facts:${id}`));
  db.transaction(() => {
    for (const id of p.statementIds) out.statements += db.prepare('DELETE FROM statements WHERE id = ?').run(id).changes;
    for (const id of p.episodeIds) {
      out.record += db.prepare("UPDATE episodes SET title = NULL, body_text = NULL, body_json = NULL, participants_json = NULL, deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL").run(id).changes;
      db.prepare('DELETE FROM episode_people WHERE episode_id = ?').run(id);
    }
    if (pageTable()) for (const id of p.pageIds) {
      const row = db.prepare('SELECT key, title FROM context_pages WHERE id = ?').get(id) as { key: string; title: string } | undefined;
      const key = row?.key;
      markForgotten([row?.key, row?.title]);
      if (key && hasTable('context_page_aliases')) db.prepare('DELETE FROM context_page_aliases WHERE page_key = ?').run(key);
      out.pages += db.prepare('DELETE FROM context_pages WHERE id = ?').run(id).changes;
    }
    if (thingTable()) for (const id of p.thingIds) {
      const t = db.prepare('SELECT key, name FROM entities WHERE id = ?').get(id) as { key: string; name: string } | undefined;
      markForgotten([t?.key, t?.name]);
      if (hasTable('entity_links')) db.prepare('DELETE FROM entity_links WHERE a = ? OR b = ?').run(id, id);
      if (hasColumn('facts', 'entity_id')) db.prepare('UPDATE facts SET entity_id = NULL WHERE entity_id = ?').run(id);
      if (hasTable('playbooks')) db.prepare('DELETE FROM playbooks WHERE entity_id = ?').run(id);
      if (hasTable('entity_aliases')) db.prepare('DELETE FROM entity_aliases WHERE entity_id = ?').run(id);
      out.things += db.prepare('DELETE FROM entities WHERE id = ?').run(id).changes;
    }
  })();
  removeDocs(p.episodeRefs);
  return out;
}
