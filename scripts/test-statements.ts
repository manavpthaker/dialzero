// Statements: the quote check (a quote not in its source episode is rejected), the fixed kind list, knowledge updates
// that end the old row instead of deleting it, extraction with a stub model, and the cleanup vote. Made-up names only.
//   npm run test:statements
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ASSISTANT_DB_PATH = join(mkdtempSync(join(tmpdir(), 'assistant-statements-')), 'isolated.db');
const db = (await import('../src/db.js')).default;
const E = await import('../src/memory/episodes.js');
const S = await import('../src/memory/statements.js');
const X = await import('../src/memory/statement-extract.js');
const C = await import('../src/memory/statement-cleanup.js');
E.ensureEpisodes();
db.prepare("INSERT INTO episodes (id, source, source_ref, body_text, t_ref, ingested_at) VALUES ('ep1', 'messages', 'messages:10739', ?, '2026-10-06T17:47:45Z', '2026-10-06T17:47:45Z')")
  .run('Forgot to mention mom is vegetarian. \n\nSpringfield is far. Closer to them Riverside is a better option');
S.ensureStatements();
let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const base = { kind: 'diet' as const, subject_ref: 'people:12', subject_text: 'Mom', predicate: 'diet', object: 'vegetarian', source_episode: 'ep1', source_ref: 'messages:10739', set_by: 'extractor' as const, status: 'active' as const };

await check('the quote check: a quote in its source is kept, spacing and curly quotes evened out', () => {
  assert.equal(S.quoteInSource('Forgot to mention  mom is vegetarian.', 'Forgot to mention mom is vegetarian. Springfield'), true);
  assert.equal(S.quoteInSource('mom’s vegetarian', "mom's vegetarian"), true);
  assert.equal(S.quoteInSource('dad is vegan', 'mom is vegetarian'), false);
  assert.equal(S.quoteInSource('', 'x'), false);
  assert.equal(S.putStatement({ ...base, quote: 'Forgot to mention mom is vegetarian.' }).status, 'active');
});
await check('a quote that is not in its source is rejected (kept with why), never active', () => {
  const r = S.putStatement({ ...base, object: 'vegan', quote: 'mom is vegan' });
  assert.equal(r.status, 'rejected'); assert.equal(r.why, 'quote not in its source');
  assert.equal((db.prepare('SELECT status FROM statements WHERE id = ?').get(r.id) as { status: string }).status, 'rejected');
});
await check('an extracted quote with no source is rejected; a kind off the list never gets in', () => {
  assert.equal(S.putStatement({ ...base, source_episode: null, quote: 'anything' }).status, 'rejected');
  const bad = S.putStatement({ ...base, kind: 'due_on' as never, quote: 'Forgot to mention mom is vegetarian.' });
  assert.equal(bad.id, null); assert.match(bad.why ?? '', /not on the list/);
  assert.equal(S.STATEMENT_KINDS.length, 21);
  assert.ok(!S.STATEMENT_KINDS.some((k) => /due|assign|done|task/.test(k)), 'no task kinds');
});
await check('a knowledge update ends the old row (valid_to, retired_at), never deletes it', () => {
  const a = S.putStatement({ ...base, kind: 'lives_in', object: 'Springfield', quote: 'Springfield is far.' });
  S.retireStatement(a.id!, '2026-11-01T00:00:00Z');
  const row = db.prepare('SELECT status, valid_to, retired_at FROM statements WHERE id = ?').get(a.id) as { status: string; valid_to: string; retired_at: string };
  assert.deepEqual(row, { status: 'retired', valid_to: '2026-11-01T00:00:00Z', retired_at: '2026-11-01T00:00:00Z' });
});
await check('keyed on a legacy fact: a re-run updates, never duplicates', () => {
  S.putStatement({ ...base, set_by: 'backfill', legacy_fact_id: 42, quote: null, status: 'needs_quote' });
  S.putStatement({ ...base, set_by: 'backfill', legacy_fact_id: 42, quote: 'Forgot to mention mom is vegetarian.', status: 'active' });
  const rows = db.prepare('SELECT status, quote FROM statements WHERE legacy_fact_id = 42').all() as Array<{ status: string; quote: string }>;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'active');
});
await check('extraction: code keeps only listed kinds with a verbatim quote; the assistant\'s words give nothing; secrets never reach the model', async () => {
  let sent = '';
  X.setStatementModel(async (_s, p) => {
    sent = p;
    return JSON.stringify({ statements: [
      { subject: 'Pat', kind: 'works_at', object: 'Example Dental', quote: 'Pat started at Example Dental', speaker: 'person', sensitive: false, valid_from: null, valid_to: null },
      { subject: 'Pat', kind: 'lives_in', object: 'Lisbon', quote: 'Pat moved to Lisbon', speaker: 'person', sensitive: false, valid_from: null, valid_to: null },
      { subject: 'Pat', kind: 'due_on', object: 'Friday', quote: 'Pat started at Example Dental', speaker: 'person', sensitive: false, valid_from: null, valid_to: null },
    ] });
  });
  const got = await X.extractStatements({ text: 'Pat started at Example Dental last week. Card 4111 1111 1111 1111.', from: 'person', at: '2026-11-01T15:00:00Z' });
  assert.deepEqual(got.statements.map((s) => s.kind), ['works_at']);
  assert.deepEqual(got.dropped.map((d) => d.why), ['quote not in the message', 'kind due_on not on the list']);
  assert.ok(!sent.includes('4111 1111 1111 1111'), 'the card number was redacted before the model');
  assert.equal((await X.extractStatements({ text: 'I booked it for you', from: 'assistant' })).statements.length, 0);
  assert.equal(X.subjectByIdentifier((t, raw) => (t === 'phone' && raw.replace(/\D/g, '').endsWith('2025550142') ? { personId: 7 } : null), { object: 'contact at 202-555-0142', quote: '' }), 7);
  X.setStatementModel(null);
});
await check('cleanup: an action most votes agree on is applied with its reason; a split vote keeps the row', async () => {
  const keepMe = S.putStatement({ ...base, quote: 'Forgot to mention mom is vegetarian.' }).id!;
  const old = S.putStatement({ ...base, kind: 'lives_in', object: 'Springfield', quote: 'Springfield is far.' }).id!;
  process.env.CLEANUP_VOTES = '3';
  let run = 0;
  C.setCleanupModel(async () => {
    run++;
    return JSON.stringify({ actions: [{ id: old, do: 'end', valid_to: '2026-10-30', why: 'moved' }, { id: keepMe, do: run === 1 ? 'retire' : run === 2 ? 'review' : 'keep' }] });
  });
  const acts = await C.cleanupStatements([keepMe, old], { now: '2026-11-02T00:00:00Z' });
  assert.equal(acts.find((a) => a.id === old)!.do, 'end');
  assert.equal(acts.find((a) => a.id === keepMe)!.do, 'keep');
  const row = db.prepare('SELECT status, valid_to, why FROM statements WHERE id = ?').get(old) as { status: string; valid_to: string; why: string };
  assert.deepEqual([row.status, row.valid_to], ['retired', '2026-10-30']);
  assert.match(row.why, /cleanup: end \(moved\)/);
  assert.equal((db.prepare('SELECT status FROM statements WHERE id = ?').get(keepMe) as { status: string }).status, 'active');
  C.setCleanupModel(null);
});
console.log(`\n${passed} passed`);
process.exit(0);
