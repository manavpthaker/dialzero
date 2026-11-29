// Forgetting, across every memory store, when the owner asks ("forget that", "delete what you know about Sam"):
//   facts        deleted (the old forget)
//   statements   deleted: the ones about that subject, and any whose source is a forgotten record entry
//   the record   entries containing the owner's exact words are blanked and kept only as a tombstone, so a refill
//                never brings them back; their search docs and vectors go too
//   pages        the page about that person or area (src/context-pages.ts)
//   things       the thing by that name, its names, links and playbook entries (src/entities.ts); facts filed
//                under it are unfiled
//   people       a person or company record by that name or domain (src/people/identity.ts, src/companies.ts) with
//                its identifiers, names, links and merges; the name as a nickname on anyone; the open questions that
//                mention it; who the owner looked up (src/frecency.ts); the raw handles of forgotten record entries.
//                Contact rows themselves are never deleted here (that's the owner's address book)
//   items        an item whose title, duties or history carry the words, or that is with a forgotten person, keeps its
//                state but loses its words (title "(forgotten)", reasons and labels blanked, the person cleared), so the
//                list never rebuilds it; its search index rows and vectors (src/items/search.ts) and its bank-alert
//                proofs and its lines in the live ingest log go; evidence, item_episodes links and ingest log lines of a forgotten
//                record entry go (src/items/store.ts)
//   shopping     taste entries kept for a person by that name or carrying the words (src/taste.ts), and shop results
//                and saved results that carry them (src/shop-results.ts)
//   rules        learned rules that name the words (src/items/clear.ts): a stopped source and its strikes, the block
//                log's lines, the own-mistakes rows; and the strikes and mistakes of the items forgotten above
//   meals        saved dinners and ingredients that carry the words (src/meal-plan.ts), their ratings, the plan nights
//                that used them (left open), and prep-day check lines that name them
//   bookings     visits learned from booking texts and emails (provider_visits) that name the words go; an offer to
//                book that names them (book_offers, src/offer-to-book.ts) keeps its state but loses who and when
// First a preview with counts per store; nothing changes until the owner confirms.
import db, { deleteFacts, factsForSubject } from '../db.js';
import { ensureEpisodes, hasTable } from './episodes.js';
import { removeDocs } from './search.js';
import { ensureStatements } from './statements.js';
import { markForgotten } from './forgotten.js';

export interface ForgetAsk { factIds?: number[]; subject?: string; phrase?: string }
export interface ForgetPlan { factIds: number[]; statementIds: number[]; episodeIds: string[]; episodeRefs: string[]; pageIds: number[]; thingIds: number[]; identityKeys: string[]; itemIds?: string[]; ruleKeys?: string[]; planKeys?: string[]; mealKeys?: string[]; shopKeys?: string[]; bookingKeys?: string[]; preview: string[] }

const MIN_PHRASE = 3;
const pageTable = () => hasTable('context_pages');
const thingTable = () => hasTable('entities');
const nameNorm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’']s\b/g, 's').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** The identity rows a subject or phrase names: 'node:<id>', 'alias:<person>:<alias>', 'ask:<id>', 'opens:<person>'. */
function identityKeys(subject: string, phrase: string): string[] {
  const out: string[] = [];
  if (hasTable('person_nodes') && subject) {
    const byName = db.prepare('SELECT id FROM person_nodes WHERE name = ? COLLATE NOCASE').all(subject) as Array<{ id: number }>;
    const byDomain = hasTable('person_identifiers') ? db.prepare("SELECT person_id AS id FROM person_identifiers WHERE type = 'domain' AND value_norm = ?").all(subject.trim().toLowerCase()) as Array<{ id: number }> : [];
    for (const id of new Set([...byName, ...byDomain].map((r) => r.id))) out.push(`node:${id}`);
  }
  // A name on a record that goes whole anyway is not counted twice.
  if (hasTable('person_aliases') && subject) for (const r of db.prepare('SELECT person_id, alias_norm FROM person_aliases WHERE alias_norm = ?').all(nameNorm(subject)) as Array<{ person_id: number; alias_norm: string }>) if (!out.includes(`node:${r.person_id}`)) out.push(`alias:${r.person_id}:${r.alias_norm}`);
  if (hasTable('identity_asks')) for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    for (const r of db.prepare('SELECT id FROM identity_asks WHERE instr(lower(question), lower(?)) > 0').all(w) as Array<{ id: number }>) out.push(`ask:${r.id}`);
  }
  if (hasTable('frecency_opens') && subject) for (const r of db.prepare('SELECT id FROM people WHERE name = ? COLLATE NOCASE').all(subject) as Array<{ id: number }>) {
    if (db.prepare("SELECT 1 FROM frecency_opens WHERE target_type = 'person' AND target_ref = ? LIMIT 1").get(String(r.id))) out.push(`opens:${r.id}`);
  }
  return [...new Set(out)];
}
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
  const idKeys = identityKeys(subject, phrase);
  const itemIds = itemsFor(subject, phrase, idKeys);
  const ruleKeys = rulesFor(subject, phrase);
  const planKeys = planFor(subject, phrase);
  const mealKeys = mealsFor(subject, phrase);
  const shopKeys = shopFor(subject, phrase);
  const bookingKeys = bookingsFor(subject, phrase);
  const preview = [
    ...idKeys.filter((k) => k.startsWith('node:')).map((k) => `person or company record ${k.slice(5)}`),
    ...facts.slice(0, 15).map((f) => `fact #${f.id} ${f.subject} ${f.predicate}: ${f.object}`),
    ...eps.slice(0, 10).map((e) => `record ${e.source_ref}: ${e.head}`),
  ];
  return { factIds, statementIds: [...statementIds], episodeIds, episodeRefs: eps.map((e) => e.source_ref), pageIds, thingIds, identityKeys: idKeys, itemIds, ruleKeys, planKeys, mealKeys, shopKeys, bookingKeys, preview };
}

/** Learned-rule rows that name the words: 'rule:<type>\t<id>' (a source rule), 'log:<id>' (a block-log line), 'mistake:<id>',
 *  'sender:<scope>' (an email focus sender rule). */
function rulesFor(subject: string, phrase: string): string[] {
  const out = new Set<string>();
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    if (hasTable('source_rules')) for (const r of db.prepare('SELECT source_type, source_id FROM source_rules WHERE instr(lower(COALESCE(label, \'\')), lower(?)) > 0 OR instr(lower(source_id), lower(?)) > 0').all(w, w) as Array<{ source_type: string; source_id: string }>) out.add(`rule:${r.source_type}\t${r.source_id}`);
    if (hasTable('source_block_log')) for (const r of db.prepare('SELECT id FROM source_block_log WHERE instr(lower(what), lower(?)) > 0 OR instr(lower(source_id), lower(?)) > 0').all(w, w) as Array<{ id: number }>) out.add(`log:${r.id}`);
    if (hasTable('item_mistakes')) for (const r of db.prepare('SELECT id FROM item_mistakes WHERE instr(lower(title), lower(?)) > 0 OR instr(lower(COALESCE(source_id, \'\')), lower(?)) > 0').all(w, w) as Array<{ id: number }>) out.add(`mistake:${r.id}`);
    // Email focus's "always flag" / "don't flag" senders (src/email-focus.ts).
    if (hasTable('email_focus_senders')) for (const r of db.prepare('SELECT scope FROM email_focus_senders WHERE instr(lower(scope), lower(?)) > 0').all(w) as Array<{ scope: string }>) out.add(`sender:${r.scope}`);
  }
  return [...out];
}

/** Day-plan rows that carry the words (src/task-fit.ts, src/agenda-moves.ts, src/clash-fix.ts): 'fit:<task id>' (a task's
 *  cached sizing), 'hide:<key>' (a hidden event), 'copy:<entry>' (a hidden or kept doubled appointment). */
function planFor(subject: string, phrase: string): string[] {
  const out = new Set<string>();
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    if (hasTable('task_fit')) for (const r of db.prepare('SELECT task_id FROM task_fit WHERE instr(lower(title), lower(?)) > 0').all(w) as Array<{ task_id: number }>) out.add(`fit:${r.task_id}`);
    if (hasTable('agenda_hides')) for (const r of db.prepare('SELECT key FROM agenda_hides WHERE instr(lower(COALESCE(title, \'\')), lower(?)) > 0').all(w) as Array<{ key: string }>) out.add(`hide:${r.key}`);
    try {
      const raw = (db.prepare("SELECT value FROM memory WHERE group_id = 'day-plan' AND key = 'clash-copies'").get() as { value: string } | undefined)?.value;
      const c = raw ? JSON.parse(raw) as { hidden?: string[]; kept?: string[] } : {};
      for (const e of [...(c.hidden ?? []), ...(c.kept ?? [])]) if (e.toLowerCase().includes(w.toLowerCase())) out.add(`copy:${e}`);
    } catch { /* none */ }
  }
  return [...out];
}

/** Meal plan rows that carry the words: 'recipe:<id>', 'ingredient:<id>', 'prep:<day>\t<line>'. */
function mealsFor(subject: string, phrase: string): string[] {
  const out = new Set<string>();
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    if (hasTable('meal_custom_recipes')) for (const r of db.prepare('SELECT id FROM meal_custom_recipes WHERE instr(lower(value), lower(?)) > 0 OR instr(lower(COALESCE(source_url, \'\')), lower(?)) > 0').all(w, w) as Array<{ id: string }>) out.add(`recipe:${r.id}`);
    if (hasTable('meal_custom_ingredients')) for (const r of db.prepare('SELECT id FROM meal_custom_ingredients WHERE instr(lower(value), lower(?)) > 0').all(w) as Array<{ id: string }>) out.add(`ingredient:${r.id}`);
    if (hasTable('meal_prep_checks')) for (const r of db.prepare('SELECT day, line FROM meal_prep_checks WHERE instr(lower(text), lower(?)) > 0').all(w) as Array<{ day: string; line: string }>) out.add(`prep:${r.day}\t${r.line}`);
  }
  return [...out];
}

/** Shopping rows that name the words: 'taste:<id>', 'search:<id>', 'saved:<id>'. A person's taste by their name goes whole. */
function shopFor(subject: string, phrase: string): string[] {
  const out = new Set<string>();
  const who = subject ? nameNorm(subject) : '';
  if (hasTable('taste') && who) for (const r of db.prepare('SELECT id FROM taste WHERE person = ?').all(who) as Array<{ id: number }>) out.add(`taste:${r.id}`);
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    if (hasTable('taste')) for (const r of db.prepare('SELECT id FROM taste WHERE instr(lower(value), lower(?)) > 0').all(w) as Array<{ id: number }>) out.add(`taste:${r.id}`);
    if (hasTable('shop_searches')) for (const r of db.prepare('SELECT id FROM shop_searches WHERE instr(lower(query), lower(?)) > 0 OR instr(lower(items_json), lower(?)) > 0 OR person = ?').all(w, w, nameNorm(w)) as Array<{ id: number }>) out.add(`search:${r.id}`);
    if (hasTable('shop_saved')) for (const r of db.prepare('SELECT id FROM shop_saved WHERE instr(lower(item_json), lower(?)) > 0 OR person = ?').all(w, nameNorm(w)) as Array<{ id: number }>) out.add(`saved:${r.id}`);
  }
  return [...out];
}

/** Booking rows that name the words: 'visit:<id>' (provider_visits), 'offer:<task id>' (book_offers). */
function bookingsFor(subject: string, phrase: string): string[] {
  const out = new Set<string>();
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    if (hasTable('provider_visits')) for (const r of db.prepare("SELECT id FROM provider_visits WHERE instr(lower(provider || ' ' || COALESCE(place, '') || ' ' || COALESCE(link, '')), lower(?)) > 0").all(w) as Array<{ id: number }>) out.add(`visit:${r.id}`);
    if (hasTable('book_offers')) for (const r of db.prepare("SELECT task_id FROM book_offers WHERE instr(lower(COALESCE(provider_json, '')), lower(?)) > 0").all(w) as Array<{ task_id: number }>) out.add(`offer:${r.task_id}`);
  }
  return [...out];
}

/** Items that carry the words (title, duty, history) or are with a person record being forgotten. */
function itemsFor(subject: string, phrase: string, idKeys: string[]): string[] {
  if (!hasTable('items')) return [];
  const out = new Set<string>();
  for (const w of [subject, phrase].filter((x) => x.length >= MIN_PHRASE)) {
    for (const r of db.prepare('SELECT id FROM items WHERE instr(lower(title), lower(?)) > 0').all(w) as Array<{ id: string }>) out.add(r.id);
    if (hasTable('item_duties')) for (const r of db.prepare('SELECT item_id AS id FROM item_duties WHERE instr(lower(label), lower(?)) > 0').all(w) as Array<{ id: string }>) out.add(r.id);
    if (hasTable('item_events')) for (const r of db.prepare('SELECT DISTINCT item_id AS id FROM item_events WHERE instr(lower(reason), lower(?)) > 0 OR instr(lower(COALESCE(data, \'\')), lower(?)) > 0').all(w, w) as Array<{ id: string }>) out.add(r.id);
  }
  for (const k of idKeys) if (k.startsWith('node:')) for (const r of db.prepare('SELECT id FROM items WHERE counterparty_entity_id IN (?, ?)').all(`people:${k.slice(5)}`, k.slice(5)) as Array<{ id: string }>) out.add(r.id);
  return [...out];
}

export function forgetCounts(p: ForgetPlan): string {
  const parts: Array<[number, string, string]> = [[p.factIds.length, 'fact', 'facts'], [p.statementIds.length, 'statement', 'statements'], [p.episodeIds.length, 'record entry', 'record entries'], [p.pageIds.length, 'page', 'pages'], [p.thingIds.length, 'thing', 'things'], [(p.identityKeys ?? []).filter((k) => !k.startsWith('opens:')).length, 'people entry', 'people entries'], [(p.itemIds ?? []).length, 'list item', 'list items'], [(p.ruleKeys ?? []).length, 'learned-rule entry', 'learned-rule entries'], [(p.planKeys ?? []).length, 'day-plan entry', 'day-plan entries'], [(p.mealKeys ?? []).length, 'meal plan entry', 'meal plan entries'], [(p.shopKeys ?? []).length, 'shopping entry', 'shopping entries'], [(p.bookingKeys ?? []).length, 'booking entry', 'booking entries']];
  const out = parts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  return out.length ? out.join(', ') : 'nothing';
}

/** Forget what the plan lists. Returns the counts actually removed. */
export function applyForget(p: ForgetPlan): { facts: number; statements: number; record: number; pages: number; things: number; people: number; items: number; rules: number; plan: number; meals: number; shopping: number; bookings: number } {
  ensureEpisodes(); ensureStatements();
  const out = { facts: 0, statements: 0, record: 0, pages: 0, things: 0, people: 0, items: 0, rules: 0, plan: 0, meals: 0, shopping: 0, bookings: 0 };
  out.facts = deleteFacts(p.factIds);
  removeDocs(p.factIds.map((id) => `facts:${id}`));
  db.transaction(() => {
    for (const id of p.statementIds) out.statements += db.prepare('DELETE FROM statements WHERE id = ?').run(id).changes;
    for (const id of p.episodeIds) {
      out.record += db.prepare("UPDATE episodes SET title = NULL, body_text = NULL, body_json = NULL, participants_json = NULL, deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL").run(id).changes;
      db.prepare('DELETE FROM episode_people WHERE episode_id = ?').run(id);
      if (hasTable('episode_handles')) db.prepare('DELETE FROM episode_handles WHERE episode_id = ?').run(id);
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
    for (const k of p.identityKeys ?? []) {
      const [kind, a, ...rest] = k.split(':');
      if (kind === 'node') {
        const id = Number(a);
        const node = db.prepare('SELECT name FROM person_nodes WHERE id = ?').get(id) as { name: string } | undefined;
        const domains = (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'domain'").all(id) as Array<{ value_norm: string }>).map((r) => r.value_norm);
        markForgotten([node?.name, ...domains]);
        db.prepare('DELETE FROM person_identifiers WHERE person_id = ?').run(id);
        db.prepare('DELETE FROM person_aliases WHERE person_id = ?').run(id);
        db.prepare('DELETE FROM person_edges WHERE from_person = ? OR to_person = ?').run(id, id);
        db.prepare('DELETE FROM person_attributes WHERE person_id = ?').run(id);
        db.prepare('DELETE FROM person_status WHERE person_id = ?').run(id);
        db.prepare('DELETE FROM merge_events WHERE kept = ? OR merged = ?').run(id, id);
        if (hasTable('episode_people')) db.prepare('DELETE FROM episode_people WHERE person_id = ?').run(id);
        if (hasTable('frecency_opens')) db.prepare("DELETE FROM frecency_opens WHERE target_type = 'person' AND target_ref = ?").run(String(id));
        for (const d of domains) db.prepare("DELETE FROM memory WHERE group_id = 'companies' AND key = ?").run(`last:${d}`);
        out.people += db.prepare('DELETE FROM person_nodes WHERE id = ?').run(id).changes;
      } else if (kind === 'alias') {
        markForgotten([rest.join(':')]);
        out.people += db.prepare('DELETE FROM person_aliases WHERE person_id = ? AND alias_norm = ?').run(Number(a), rest.join(':')).changes;
      } else if (kind === 'ask') {
        out.people += db.prepare('DELETE FROM identity_asks WHERE id = ?').run(Number(a)).changes;
      } else if (kind === 'opens') {
        db.prepare("DELETE FROM frecency_opens WHERE target_type = 'person' AND target_ref = ?").run(a);
      }
    }
    if (hasTable('items')) {
      for (const id of p.itemIds ?? []) {
        out.items += db.prepare("UPDATE items SET title = '(forgotten)', counterparty_entity_id = NULL WHERE id = ?").run(id).changes;
        db.prepare("UPDATE item_duties SET label = '(forgotten) ' || id, slots = '{}' WHERE item_id = ?").run(id);
        db.prepare("UPDATE item_events SET reason = '(forgotten)', data = NULL WHERE item_id = ?").run(id);
        db.prepare('DELETE FROM item_labels WHERE item_id = ?').run(id);
        if (hasTable('item_search')) {
          const rows = db.prepare('SELECT id, ref FROM item_search WHERE item_id = ?').all(id) as Array<{ id: number; ref: string }>;
          if (hasTable('item_search_fts')) for (const r of rows) db.prepare('DELETE FROM item_search_fts WHERE rowid = ?').run(r.id);
          for (const t of (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'item_search_vec_%'").all() as Array<{ name: string }>)) for (const r of rows) db.prepare(`DELETE FROM ${t.name} WHERE ref = ?`).run(r.ref);
          db.prepare('DELETE FROM item_search WHERE item_id = ?').run(id);
        }
        if (hasTable('item_proofs')) db.prepare('DELETE FROM item_proofs WHERE claimed_by = ?').run(id);
      }
      if (hasTable('item_proofs')) for (const k of p.identityKeys) if (k.startsWith('node:')) db.prepare('DELETE FROM item_proofs WHERE person = ?').run(`people:${k.slice(5)}`);
      if (hasTable('item_episodes')) for (const id of p.episodeIds) db.prepare('DELETE FROM item_episodes WHERE episode_id = ?').run(id);
      // The live ingest log (src/items/ingest-live.ts) keeps what each signal did, with titles: those lines go too.
      if (hasTable('ingest_live_log')) {
        for (const ref of p.episodeRefs) db.prepare('DELETE FROM ingest_live_log WHERE ref = ?').run(ref);
        for (const id of p.itemIds ?? []) db.prepare("UPDATE ingest_live_log SET steps_json = NULL WHERE instr(steps_json, ?) > 0").run(`"item":"${id}"`);
      }
      // Evidence that points at a forgotten record entry goes with it.
      for (const id of p.episodeIds) db.prepare('DELETE FROM item_evidence WHERE episode_id = ?').run(id);
      for (const ref of p.episodeRefs) db.prepare("DELETE FROM item_evidence WHERE ref = ? AND role <> 'origin'").run(ref);
      // A forgotten item's strike and mistake row go with its words.
      for (const id of p.itemIds ?? []) {
        if (hasTable('source_marks')) db.prepare('DELETE FROM source_marks WHERE item_id = ?').run(id);
        if (hasTable('item_mistakes')) db.prepare('DELETE FROM item_mistakes WHERE item_id = ?').run(id);
      }
    }
    for (const k of p.ruleKeys ?? []) {
      const [kind, rest] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      if (kind === 'rule' && hasTable('source_rules')) {
        const [type, id] = rest.split('\t');
        // A source the owner stopped stays stopped: forgetting drops its label and history, never the block itself,
        // or forgetting a sender would bring their items back.
        const blocked = (db.prepare('SELECT rule FROM source_rules WHERE source_type = ? AND source_id = ?').get(type, id) as { rule: string } | undefined)?.rule === 'blocked';
        out.rules += blocked
          ? db.prepare('UPDATE source_rules SET label = NULL, ask_item = NULL WHERE source_type = ? AND source_id = ?').run(type, id).changes
          : db.prepare('DELETE FROM source_rules WHERE source_type = ? AND source_id = ?').run(type, id).changes;
        if (hasTable('source_marks')) db.prepare('DELETE FROM source_marks WHERE source_type = ? AND source_id = ?').run(type, id);
        if (hasTable('source_block_log')) out.rules += db.prepare('DELETE FROM source_block_log WHERE source_type = ? AND source_id = ?').run(type, id).changes;
      } else if (kind === 'log' && hasTable('source_block_log')) out.rules += db.prepare('DELETE FROM source_block_log WHERE id = ?').run(Number(rest)).changes;
      else if (kind === 'mistake' && hasTable('item_mistakes')) out.rules += db.prepare('DELETE FROM item_mistakes WHERE id = ?').run(Number(rest)).changes;
      else if (kind === 'sender' && hasTable('email_focus_senders')) out.rules += db.prepare("DELETE FROM email_focus_senders WHERE scope = ? AND rule <> 'block'").run(rest).changes;
    }
    const copies = new Set<string>();
    for (const k of p.planKeys ?? []) {
      const [kind, rest] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      if (kind === 'fit' && hasTable('task_fit')) out.plan += db.prepare('DELETE FROM task_fit WHERE task_id = ?').run(Number(rest)).changes;
      else if (kind === 'hide' && hasTable('agenda_hides')) out.plan += db.prepare('UPDATE agenda_hides SET title = NULL WHERE key = ?').run(rest).changes;
      else if (kind === 'copy') copies.add(rest);
    }
    if (copies.size) {
      // A forgotten doubled appointment loses its words; it may show (and be asked about) again.
      const row = db.prepare("SELECT value FROM memory WHERE group_id = 'day-plan' AND key = 'clash-copies'").get() as { value: string } | undefined;
      try {
        const c = row ? JSON.parse(row.value) as { hidden?: string[]; kept?: string[] } : {};
        const keep = (xs?: string[]) => (xs ?? []).filter((e) => !copies.has(e));
        db.prepare("UPDATE memory SET value = ? WHERE group_id = 'day-plan' AND key = 'clash-copies'").run(JSON.stringify({ hidden: keep(c.hidden), kept: keep(c.kept) }));
        out.plan += copies.size;
      } catch { /* unreadable */ }
    }
    for (const k of p.mealKeys ?? []) {
      const [kind, rest] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      if (kind === 'recipe' && hasTable('meal_custom_recipes')) {
        out.meals += db.prepare('DELETE FROM meal_custom_recipes WHERE id = ?').run(rest).changes;
        if (hasTable('meal_ratings')) db.prepare('DELETE FROM meal_ratings WHERE recipe_id = ?').run(rest);
        // A night that used it is left open, so no plan view shows the name again.
        if (hasTable('meal_plan_nights')) db.prepare("UPDATE meal_plan_nights SET kind = 'out', recipe_id = NULL WHERE recipe_id = ?").run(rest);
      } else if (kind === 'ingredient' && hasTable('meal_custom_ingredients')) {
        out.meals += db.prepare('DELETE FROM meal_custom_ingredients WHERE id = ?').run(rest).changes;
        for (const t of ['meal_pantry', 'meal_prices', 'meal_on_hand', 'meal_trip_removed']) if (hasTable(t)) db.prepare(`DELETE FROM ${t} WHERE ingredient = ?`).run(rest);
      } else if (kind === 'prep' && hasTable('meal_prep_checks')) {
        const [day, line] = rest.split('\t');
        out.meals += db.prepare('DELETE FROM meal_prep_checks WHERE day = ? AND line = ?').run(day, line).changes;
      }
    }
    for (const k of p.shopKeys ?? []) {
      const [kind, id] = [k.slice(0, k.indexOf(':')), Number(k.slice(k.indexOf(':') + 1))];
      const table = kind === 'taste' ? 'taste' : kind === 'search' ? 'shop_searches' : kind === 'saved' ? 'shop_saved' : '';
      if (table && hasTable(table)) out.shopping += db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes;
    }
    for (const k of p.bookingKeys ?? []) {
      const [kind, rest] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
      if (kind === 'visit' && hasTable('provider_visits')) out.bookings += db.prepare('DELETE FROM provider_visits WHERE id = ?').run(Number(rest)).changes;
      if (kind === 'offer' && hasTable('book_offers')) {
        // The offer keeps its state (so it is never asked again) but loses who and when, and the words it kept.
        const row = db.prepare('SELECT job_id FROM book_offers WHERE task_id = ?').get(Number(rest)) as { job_id: number | null } | undefined;
        out.bookings += db.prepare('UPDATE book_offers SET provider_json = NULL, slots_json = NULL WHERE task_id = ?').run(Number(rest)).changes;
        for (const key of ['lookup', 'who', 'lead', 'slots']) db.prepare("DELETE FROM memory WHERE group_id = 'offer-book' AND key = ?").run(`${key}:${rest}`);
        if (row?.job_id) db.prepare("UPDATE jobs SET title = '(forgotten)', ask = NULL, outcome = NULL WHERE id = ?").run(row.job_id);
      }
    }
  })();
  removeDocs(p.episodeRefs);
  return out;
}
