// Frecency: ping 2, open 1, a 14-day half-life, order only, merges followed, an off switch; and where it orders
// (find_person, recall, "text Sam"). Made-up people and 555 numbers only.
//   npm run test:frecency
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-frecency-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(root, 'context');
writeFileSync(join(root, 'profile.json'), JSON.stringify({
  botName: 'Pip', householdName: 'Test House',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [], people: [],
}));
process.env.ASSISTANT_PROFILE_PATH = join(root, 'profile.json');
delete process.env.FRECENCY_ENABLED;

const { default: db } = await import('../src/db.js');
const f = await import('../src/frecency.js');
const I = await import('../src/people/identity.js');
const { ensureEpisodes } = await import('../src/memory/episodes.js');
const { resolveWho } = await import('../src/person-context.js');
const tools = (await import('../src/tools/people.js')).peopleTools;
ensureEpisodes();

let passed = 0, n = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const DAY = 86_400_000, NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const person = (name: string) => Number(db.prepare('INSERT INTO people (name, created_at) VALUES (?, ?)').run(name, '2026-01-01 00:00:00').lastInsertRowid);
const ping = (who: number, at: number, source = 'imessage') => {
  const id = `ep-${++n}`;
  db.prepare("INSERT INTO episodes (id, source, source_ref, t_ref, ingested_at, body_text, trust) VALUES (?, ?, ?, ?, ?, 'hi', 'unknown')").run(id, source, `imessage_log:${n}`, iso(at), iso(at));
  db.prepare("INSERT INTO episode_people (episode_id, person_id, role) VALUES (?, ?, 'actor'), (?, ?, 'participant')").run(id, who, id, who);
};

await check('the half-life is 14 days', () => { assert.equal(f.fade(0), 1); assert.equal(f.fade(14 * DAY), 0.5); assert.ok(Math.abs(f.fade(28 * DAY) - 0.25) < 1e-9); });

const samA = person('Sam Ortiz');
const samB = person('Sam Okafor');
await check('people: an open counts 1, a message 2 (once per entry, whatever the roles), each faded by age; past 90 days, nothing', () => {
  f.noteOpen('person', samB, NOW);
  ping(samB, NOW - 14 * DAY);
  f.resetFrecencyCache();
  assert.ok(Math.abs(f.personScore(samB, NOW) - 2) < 1e-6, String(f.personScore(samB, NOW)));
  ping(samA, NOW - 200 * DAY);
  ping(samA, NOW - DAY, 'messages');
  f.resetFrecencyCache();
  assert.equal(f.personScore(samA, NOW), 0, 'too old, and the owner\'s chat with the assistant is not a message with Sam');
});

await check('order only: byFrecency sorts and keeps ties in their order; nothing is added or dropped', () => {
  const list = [{ id: samA }, { id: samB }, { id: 9999 }];
  assert.deepEqual(f.byFrecency(list, (x) => x.id).map((x) => x.id), [samB, samA, 9999]);
  assert.equal(f.byFrecency(list, (x) => x.id).length, 3);
});

await check('merges are followed: a merged-away row counts for the person it lives in', () => {
  const dup = person('Sam O.');
  ping(dup, NOW - DAY);
  I.mergePeople(samA, [dup], { by: 'owner', reason: 'test' });
  f.resetFrecencyCache();
  assert.ok(f.personScore(samA, NOW) > 1.9);
});

await check('where it orders: "text Sam" lists the one the owner deals with most first; find_person too, and a single hit is an open', async () => {
  for (let i = 0; i < 3; i++) ping(samB, NOW - i * DAY);
  f.resetFrecencyCache();
  const who = resolveWho('sam');
  assert.ok(who && 'ambiguous' in who);
  assert.equal(who.ambiguous[0], 'Sam Okafor');
  const out = String(await tools.find((t) => t.definition.name === 'find_person')!.handler({ query: 'Sam' }, { groupKey: 'admin', userId: 'owner' }));
  assert.ok(out.indexOf('Sam Okafor') < out.indexOf('Sam Ortiz'), out);
  const before = (db.prepare('SELECT COUNT(*) AS c FROM frecency_opens').get() as { c: number }).c;
  await tools.find((t) => t.definition.name === 'find_person')!.handler({ query: 'Sam Ortiz' }, { groupKey: 'admin', userId: 'owner' });
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM frecency_opens').get() as { c: number }).c, before + 1);
});

await check('forget clears a person\'s opens', () => {
  assert.ok(f.forgetOpens([samB]) >= 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM frecency_opens WHERE target_ref = ?").get(String(samB)) as { c: number }).c, 0);
});

await check('off: FRECENCY_ENABLED=false logs nothing and every score is 0', () => {
  process.env.FRECENCY_ENABLED = 'false';
  f.resetFrecencyCache();
  const before = (db.prepare('SELECT COUNT(*) AS c FROM frecency_opens').get() as { c: number }).c;
  f.noteOpen('person', samA, NOW);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM frecency_opens').get() as { c: number }).c, before);
  assert.equal(f.personScore(samB, NOW), 0);
  delete process.env.FRECENCY_ENABLED;
});

console.log(`\n${passed} passed`);
process.exit(0);
