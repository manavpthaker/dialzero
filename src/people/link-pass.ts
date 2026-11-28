// People linking: the passes over what is already stored. `npm run people:link` runs them once (dry by default), and the
// nightly pass (memory module, start key `people-linking`, PEOPLE_LINKING_ENABLED) keeps them current. No model calls.
//   identity    the identity tables refreshed from contacts, the profile and the things index (src/people/identity.ts);
//               never merges on its own, never changes a contact row
//   businesses  mark contact rows that are businesses (src/people/business.ts); script only, never nightly
//   episodes    record entries' exact handles to people (src/people/link.ts), plus stale episode_people rows repaired
//               (a merged-away person moves to the one it lives in now; a row that's not a person goes)
//   items       the person an item is with: its source entry, its thread, a contact detail it carries, or a full name
//               naming one person (src/people/item-links.ts); bare ids, the owner, businesses and merged-away people
//               repaired; items made or moved in the last 3 days linked to their origin and thread entries (item_episodes)
//   companies   companies from mail domains (src/companies.ts), only with COMPANIES_ENABLED=true
// Every step is idempotent: a second run changes nothing.
import db, { getMemory, setMemory } from '../db.js';
import { businessCandidates, markBusinesses, markedBusinessCount, resetBusinessCache, type BusinessHit } from './business.js';
import { canonicalPerson, ensureIdentity, notAPerson, personName, seedIdentity } from './identity.js';
import { ensureLinks, isOwnerPerson, linkEpisode, newLinkCache, originPerson, ownerPeople, resetOwnerCache } from './link.js';
import { applyCommand } from '../items/apply.js';
import { counterpartyPersonId, ensureItems } from '../items/store.js';
import { isBusinessPerson } from './business.js';
import { matchNames, nameMatchOf, resetNameIndex, stepItemEpisodes, stepItemPeople } from './item-links.js';
import { scheduleCron } from '../lib/cron.js';
import { parseBoolEnv, parseStrEnv } from '../lib/env.js';

const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
const n = (sql: string, ...a: unknown[]) => { try { return (db.prepare(sql).get(...a) as { n: number }).n; } catch { return 0; } };

// ---------- businesses ----------

export function stepBusinesses(o: { apply: boolean }): { before: number; after: number; would_mark: BusinessHit[]; relationship_set: number } {
  const before = markedBusinessCount();
  const hits = businessCandidates();
  const w = o.apply ? markBusinesses(hits) : { marked: 0, relationship: 0 };
  return { before, after: o.apply ? markedBusinessCount() : before, would_mark: hits, relationship_set: w.relationship };
}

// ---------- episodes ----------

function episodeCounts() {
  if (!hasTable('episodes')) return { episodes: 0, with_person: 0, rows: 0, handles: 0 };
  const me = [...ownerPeople().ids];
  const not = me.length ? `AND p.person_id NOT IN (${me.join(',')})` : '';
  return {
    episodes: n('SELECT COUNT(*) AS n FROM episodes WHERE deleted_at IS NULL'),
    with_person: n(`SELECT COUNT(DISTINCT p.episode_id) AS n FROM episode_people p JOIN episodes e ON e.id = p.episode_id WHERE e.deleted_at IS NULL ${not}`),
    rows: n('SELECT COUNT(*) AS n FROM episode_people'),
    handles: hasTable('episode_handles') ? n('SELECT COUNT(*) AS n FROM episode_handles') : 0,
  };
}
/** Rows on a merged-away person move to the one it lives in now; rows on a row that's not a person go. */
export function repairEpisodePeople(o: { apply: boolean }): { moved: number; removed: number } {
  if (!hasTable('episode_people')) return { moved: 0, removed: 0 };
  let moved = 0, removed = 0;
  const ids = (db.prepare('SELECT DISTINCT person_id FROM episode_people').all() as Array<{ person_id: number }>).map((r) => r.person_id);
  db.transaction(() => {
    for (const id of ids) {
      if (notAPerson(id)) {
        removed += o.apply ? db.prepare('DELETE FROM episode_people WHERE person_id = ?').run(id).changes : n('SELECT COUNT(*) AS n FROM episode_people WHERE person_id = ?', id);
        continue;
      }
      const c = canonicalPerson(id);
      if (c === id) continue;
      if (!o.apply) { moved += n('SELECT COUNT(*) AS n FROM episode_people WHERE person_id = ?', id); continue; }
      db.prepare('INSERT OR IGNORE INTO episode_people (episode_id, person_id, role) SELECT episode_id, ?, role FROM episode_people WHERE person_id = ?').run(c, id);
      moved += db.prepare('DELETE FROM episode_people WHERE person_id = ?').run(id).changes;
    }
  })();
  return { moved, removed };
}
/**
 * Every live entry's exact handles to people. `sinceRowid` reads only entries after that rowid (the nightly pass keeps
 * its place, so history is read once); without it, all of them.
 */
export function stepEpisodes(o: { apply: boolean; sinceRowid?: number }) {
  ensureLinks();
  const before = episodeCounts();
  const cache = newLinkCache();
  let gained = 0, newly = 0, rows = 0, last = o.sinceRowid ?? 0;
  const unmatched = new Map<string, number>();
  const eps = hasTable('episodes') ? db.prepare('SELECT rowid AS rid, id, source_ref, thread_ref FROM episodes WHERE deleted_at IS NULL AND rowid > ? ORDER BY rowid').all(o.sinceRowid ?? 0) as Array<{ rid: number; id: string; source_ref: string; thread_ref: string | null }> : [];
  const me = ownerPeople().ids;
  const had = db.prepare('SELECT person_id FROM episode_people WHERE episode_id = ?');
  db.transaction(() => {
    for (const e of eps) {
      last = Math.max(last, e.rid);
      const r = linkEpisode(e.id, e, { cache, dry: !o.apply });
      if (r.added.length) {
        gained++; rows += r.added.length;
        const others = (had.all(e.id) as Array<{ person_id: number }>).filter((x) => !me.has(canonicalPerson(x.person_id)) && !r.added.some(([p]) => p === x.person_id));
        if (!others.length) newly++;
      }
      for (const u of r.unmatched) unmatched.set(u, (unmatched.get(u) ?? 0) + 1);
    }
  })();
  const repair = repairEpisodePeople(o);
  return { before, after: o.apply ? episodeCounts() : before, read: eps.length, last_rowid: last, gained, newly_linked: newly, new_rows: rows, repaired: repair, unmatched_handles: unmatched.size };
}


// ---------- items ----------

const SOURCE = 'people-link';
function itemCounts() {
  if (!hasTable('items')) return { items: 0, with_person: 0, bare_id: 0, owner: 0, business: 0, merged_away: 0 };
  const rows = db.prepare('SELECT counterparty_entity_id AS c FROM items WHERE counterparty_entity_id IS NOT NULL').all() as Array<{ c: string }>;
  let bare = 0, me = 0, biz = 0, merged = 0, person = 0;
  for (const r of rows) {
    const id = counterpartyPersonId(r.c);
    if (id == null) continue;
    person++;
    if (/^\d+$/.test(r.c)) bare++;
    if (isOwnerPerson(id)) me++;
    else if (isBusinessPerson(id)) biz++;
    if (canonicalPerson(id) !== id) merged++;
  }
  return { items: n('SELECT COUNT(*) AS n FROM items'), with_person: person, bare_id: bare, owner: me, business: biz, merged_away: merged };
}
/** What a person link should be after repair: the canonical 'people:<id>', or null for the owner or a business. undefined: leave it. */
function repaired(cp: string): string | null | undefined {
  const id = counterpartyPersonId(cp);
  if (id == null) return undefined;
  const c = canonicalPerson(id);
  if (isOwnerPerson(c) || notAPerson(c) || isBusinessPerson(c)) return null;
  const want = `people:${c}`;
  return want === cp ? undefined : want;
}
/** The person every item is with: filled from its origin (source entry, thread) or a full name; repaired when stale. */
export function stepItems(o: { apply: boolean; names?: boolean }) {
  ensureItems(); ensureLinks();
  resetNameIndex();
  const before = itemCounts();
  const filled = { source_episode: 0, thread: 0, name: 0 };
  const fixed = { bare_id: 0, merged_away: 0, cleared: 0 };
  let ambiguous = 0, none = 0;
  const samples: Array<{ item: string; title: string; person: string; via: string }> = [];
  if (!hasTable('items')) return { before, after: before, filled, repaired: fixed, ambiguous, no_person: none, samples };
  const items = db.prepare('SELECT id, title, state, counterparty_entity_id AS cp FROM items ORDER BY created_at').all() as Array<{ id: string; title: string; state: string; cp: string | null }>;
  const ev = db.prepare('SELECT ref, role FROM item_evidence WHERE item_id = ? ORDER BY added_at');
  db.transaction(() => {
    for (const it of items) {
      if (it.cp) {
        const want = repaired(it.cp);
        if (want === undefined) continue;
        const kind = want === null ? 'cleared' : /^\d+$/.test(it.cp) ? 'bare_id' : 'merged_away';
        const ok = o.apply
          ? applyCommand({ type: 'set_counterparty', item: it.id, entity: want, repair: true, by: 'rule', reason: want === null ? 'not a person it is with (the owner or a business)' : 'repaired link', source: SOURCE, sourceKey: `repair:${it.id}:${it.cp}->${want ?? 'none'}` }).changed
          : true;
        if (ok) fixed[kind]++;
        continue;
      }
      const evs = ev.all(it.id) as Array<{ ref: string; role: string }>;
      const refs = evs.filter((r) => r.role === 'origin').map((r) => r.ref);
      const use = refs.length ? refs : evs.map((r) => r.ref);
      let pick: { person: number; via: 'source_episode' | 'thread' | 'name' } | null = null;
      const w = originPerson(use);
      if (w && 'person' in w) pick = { person: w.person, via: w.via === 'thread' ? 'thread' : 'source_episode' };
      else if (w) { ambiguous++; continue; }
      else if (o.names !== false) {
        const task = use.find((r) => /^task:\d+$/.test(r));
        const m = task ? nameMatchOf(task) : matchNames(it.title);
        if (m && 'person' in m) {
          const p = canonicalPerson(m.person);
          if (!isOwnerPerson(p) && !notAPerson(p) && !isBusinessPerson(p)) pick = { person: p, via: 'name' };
        } else if (m) { ambiguous++; continue; }
      }
      if (!pick) { none++; continue; }
      const entity = `people:${pick.person}`;
      const ok = o.apply
        ? applyCommand({ type: 'set_counterparty', item: it.id, entity, by: 'rule', reason: pick.via === 'name' ? 'name-match' : pick.via.replace('_', ' '), source: SOURCE, sourceKey: `person:${it.id}:${pick.person}` }).changed
        : true;
      if (ok) { filled[pick.via]++; if (samples.length < 10) samples.push({ item: it.id, title: it.title, person: personName(pick.person), via: pick.via }); }
    }
  })();
  return { before, after: o.apply ? itemCounts() : before, filled, repaired: fixed, ambiguous, no_person: none, samples };
}
/** The nightly item-to-entries sync reads items made or moved in this many days. */
export const NIGHTLY_ITEM_DAYS = 3;

// ---------- the nightly pass ----------

const CURSOR = ['people-link', 'episode_rowid'] as const;
/** Identity refreshed, new record entries linked, stale links repaired, and (when on) companies. One run a night. */
export async function runNightly(): Promise<Record<string, unknown>> {
  resetOwnerCache(); resetBusinessCache(); ensureIdentity();
  const identity = seedIdentity();
  const since = Number(getMemory(...CURSOR) ?? 0) || 0;
  const episodes = stepEpisodes({ apply: true, sinceRowid: since });
  if (episodes.last_rowid > since) setMemory(...CURSOR, String(episodes.last_rowid));
  // Who each item is with (a fill and a repair), then new and moving items to the conversations they came from.
  let items: Record<string, unknown> = { off: true };
  if (hasTable('items')) {
    const i = stepItems({ apply: true });
    const contact = stepItemPeople({ apply: true });
    const eps = stepItemEpisodes({ apply: true, recentDays: NIGHTLY_ITEM_DAYS });
    items = { filled: i.filled, repaired: i.repaired, ambiguous: i.ambiguous, contact: contact.filled, item_episodes: { items: eps.items_read, added: eps.added, removed: eps.removed, changed: eps.changed } };
  }
  let companies: Record<string, number> | { off: true } = { off: true };
  try {
    const c = await import('../companies.js');
    if (c.companiesOn()) companies = await c.companiesTick();
  } catch (err) { console.warn('[people-link] companies failed:', err instanceof Error ? err.message : err); }
  return { identity, episodes: { read: episodes.read, linked: episodes.new_rows, repaired: episodes.repaired }, items, companies };
}
export const peopleLinkingOn = (): boolean => parseBoolEnv('PEOPLE_LINKING_ENABLED', true);
/** At PEOPLE_LINKING_CRON (03:40 by default, after the things index and the pages). */
export function startPeopleLinking(): void {
  if (!peopleLinkingOn()) { console.log('[people-link] nightly pass off (PEOPLE_LINKING_ENABLED=false)'); return; }
  scheduleCron(parseStrEnv('PEOPLE_LINKING_CRON', '40 3 * * *'), async () => {
    if (!peopleLinkingOn()) return;
    try { console.log('[people-link] nightly', JSON.stringify(await runNightly())); } catch (err) { console.error('[people-link] nightly failed:', err instanceof Error ? err.message : err); }
  });
}
