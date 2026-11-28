// Statements from the record, by hand: durable facts about the owner's people, each with the exact quote it came from
// (src/memory/statement-extract.ts; a quote that isn't in its source is rejected). Dry run by default: it prints what it
// would keep and writes nothing. With --apply it saves them and moves its cursor on.
//   npm run memory:statements -- [--limit 50] [--days 30] [--max-usd 2] [--apply]
//   npm run memory:statements -- --cleanup "<subject>" [--apply]     review one subject's statements (keep/retire/end/…)
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const apply = process.argv.includes('--apply');
const db = (await import('../src/db.js')).default;
const { findPersonByEmail, findPersonByPhone, getMemory, setMemory } = await import('../src/db.js');
const { getOwner } = await import('../src/config.js');
const St = await import('../src/memory/statements.js');
const X = await import('../src/memory/statement-extract.js');
const S = await import('../src/memory/search.js');
St.ensureStatements();

const cleanup = arg('cleanup');
if (cleanup) {
  const C = await import('../src/memory/statement-cleanup.js');
  const ids = (db.prepare("SELECT id FROM statements WHERE status IN ('active', 'placeholder') AND (subject_text = ? COLLATE NOCASE OR subject_ref = ?) ORDER BY id").all(cleanup, cleanup) as Array<{ id: number }>).map((r) => r.id);
  const acts = await C.cleanupStatements(ids, { apply });
  console.log(JSON.stringify({ subject: cleanup, statements: ids.length, applied: apply, actions: acts }, null, 1));
  process.exit(0);
}

const limit = Number(arg('limit') ?? 50);
const days = Number(arg('days') ?? 30);
const maxUsd = Number(arg('max-usd') ?? 2);
const startedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
const spent = () => Number((db.prepare("SELECT COALESCE(SUM(cost_micros), 0) AS c FROM llm_usage WHERE caller = 'memory:statements' AND created_at >= ?").get(startedAt) as { c: number }).c) / 1e6;
const from = Number(getMemory('statements', 'rowid') ?? 0) || 0;
const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
const rows = db.prepare(`SELECT rowid AS rid, id, source, source_ref, thread_ref, t_ref, trust, title, body_text FROM episodes
  WHERE rowid > ? AND deleted_at IS NULL AND trust IN ('owner', 'person') AND source IN ('messages', 'imessage', 'omi', 'email')
    AND t_ref >= ? AND length(body_text) >= 20 ORDER BY rowid LIMIT ?`).all(from, sinceIso, limit) as Array<Record<string, string | number | null>>;
let ownerNames: string[] = [];
try { const o = getOwner(); ownerNames = [o.name, o.fullName ?? '', 'the owner', 'owner', 'me'].map((n) => n.toLowerCase()).filter(Boolean); } catch { ownerNames = ['the owner', 'owner', 'me']; }
const resolve = (type: 'phone' | 'email', raw: string) => { const p = type === 'phone' ? findPersonByPhone(raw) : findPersonByEmail(raw); return p ? { personId: p.id } : null; };
const out = { read: 0, kept: 0, placeholders: 0, dropped: 0, rejected: 0, spentUsd: 0, stopped: null as string | null, samples: [] as unknown[] };
let last = from;
for (const r of rows) {
  if (spent() >= maxUsd) { out.stopped = 'budget'; break; }
  const context = (db.prepare('SELECT body_text FROM episodes WHERE thread_ref = ? AND t_ref < ? AND deleted_at IS NULL ORDER BY t_ref DESC LIMIT 3').all(r.thread_ref, r.t_ref) as Array<{ body_text: string }>).reverse().map((x) => x.body_text).join('\n');
  const got = await X.extractStatements({ text: String(r.body_text), from: r.trust === 'owner' ? 'owner' : 'person', sender: r.title ? String(r.title) : undefined, at: String(r.t_ref), context });
  out.read++; out.dropped += got.dropped.length;
  for (const p of got.statements) {
    const byId = X.subjectByIdentifier(resolve, p);
    const named = byId ?? (() => { const m = S.mentionsIn(p.subject.replace(/\b\w/g, (c) => c.toUpperCase()), r.trust === 'owner'); return m.length === 1 ? m[0] : null; })();
    const owner = ownerNames.includes(p.subject.trim().toLowerCase());
    const subject_ref = owner ? 'owner' : named ? `people:${named}` : null;
    const row = { kind: p.kind, subject_ref, subject_text: p.subject, predicate: p.kind, object: p.object, quote: p.quote, source_episode: String(r.id), source_ref: String(r.source_ref),
      valid_from: p.valid_from, valid_to: p.valid_to, learned_at: String(r.t_ref), set_by: 'extractor' as const, status: subject_ref ? 'active' as const : 'placeholder' as const, sensitive: p.sensitive,
      why: subject_ref ? (byId ? 'phone or email in the fact' : owner ? 'the owner' : 'one person by that name') : 'no one on file by that name yet' };
    if (out.samples.length < 30) out.samples.push({ subject: p.subject, kind: p.kind, object: p.object, quote: p.quote, subject_ref });
    if (!apply) { if (subject_ref) out.kept++; else out.placeholders++; continue; }
    const w = St.putStatement(row);
    if (w.status === 'rejected') out.rejected++; else if (w.status === 'active') out.kept++; else out.placeholders++;
  }
  last = Number(r.rid);
}
if (apply && last > from) setMemory('statements', 'rowid', String(last));
out.spentUsd = Math.round(spent() * 100) / 100;
console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry run (nothing written)', ...out }, null, 1));
process.exit(0);
