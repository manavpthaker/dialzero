// Items search (src/items/search.ts, tool search_items): one row per item over its evidence text, open first, people
// on the query through the identity tables, meaning search only with an embedder, forget removes the index rows.
// Isolated DB, no model calls, made-up people.
//   npm run test:items-search
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-items-search-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
delete process.env.ITEMS_ENABLED;
delete process.env.MEMORY_EMBED_MODEL;

const dbm = await import('../src/db.js');
const db = dbm.default;
const mirror = await import('../src/items/mirror.js');
const S = await import('../src/items/search.js');
const I = await import('../src/people/identity.js');
const forget = await import('../src/memory/forget.js');
const { itemSearchTools } = await import('../src/tools/items-search.js');
const { getOwner } = await import('../src/config.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

const owner = dbm.upsertPerson({ name: 'Casey Owner', phones: ['+12025550100'] });
const mom = dbm.upsertPerson({ name: 'Alex Rivera', phones: ['+12025550101'] });
I.seedIdentity();
I.addEdge(owner, 'mother', mom, 'test', 'owner');

const paid = dbm.createTask({ title: 'Pay the Example Health bill', description: 'Pay by Zelle to the billing office', group_id: 'admin', assignee: 'owner' });
dbm.updateTaskStatus(paid, 'done');
const deposit = dbm.createTask({ title: 'Send Sam the deposit', description: 'zelle the $500 deposit', group_id: 'admin', assignee: 'owner' });
const job = dbm.insertJob({ title: 'Alex sent $200', kind: 'text_loop', ref: 'text:+12025550101:owe_reply:alex sent money for the trip', status: 'waiting_on_you' });
dbm.patchJob(job, { ask: 'Confirm to Alex Rivera that it came' });
mirror.mirrorPass();
const itemOf = (ref: string) => (db.prepare('SELECT id FROM items WHERE legacy_ref = ?').get(ref) as { id: string }).id;

await check('one row per item over its evidence text, open first, with what matched', () => {
  const r = S.buildItemSearch();
  assert.ok(r.docs >= 6, `docs ${r.docs}`);
  const hits = S.searchItemsIndexed('zelle');
  assert.equal(hits.length, 2);
  assert.match(hits[0].title, /deposit/, 'the open one first');
  assert.equal(hits[1].state, 'done');
  assert.deepEqual(hits[1].matched, [`task:${paid}`]);
  assert.ok(S.searchItemsIndexed('confirm came').some((h) => h.refs.includes(`job:${job}`)), "a job's ask counts");
});
await check('the rebuild only touches what changed', () => {
  assert.equal(S.buildItemSearch().changed, 0);
  db.prepare("UPDATE tasks SET description = 'pay by check' WHERE id = ?").run(paid);
  assert.equal(S.buildItemSearch().changed, 1);
  assert.equal(S.searchItemsIndexed('zelle').length, 1);
});
await check('people on the query: "mom" finds the items that name her', () => {
  const t = S.identityTerms('mom');
  assert.equal(t.length, 1);
  assert.ok(t[0].terms.includes('alex rivera'), JSON.stringify(t));
  S.resetItemSearch();
  assert.ok(S.searchItemsIndexed('mom').some((h) => h.id === itemOf(`job:${job}`)));
  assert.deepEqual(S.identityTerms('zelle'), [], 'not a person: no expansion');
});
await check('meaning search joins only when the embedder is set and item vectors exist', async () => {
  const embed = async (texts: string[]) => texts.map((t) => { const v = new Float32Array(4); v[/deposit/i.test(t) ? 0 : 1] = 1; return v; });
  // No MEMORY_EMBED_MODEL: no vectors, the same answer as without.
  const plain = await S.searchItemsHybrid('deposit', { embed });
  assert.equal(plain[0].id, itemOf(`task:${deposit}`));
  process.env.MEMORY_EMBED_MODEL = 'test/stub-model';
  const r = await S.embedItemDocs('test/stub-model', embed);
  assert.ok(r.embedded > 0);
  const lists = S.itemSearchLists('deposit', { index: (await import('../src/memory/search.js')).VectorIndex.load('test/stub-model', db, S.itemVecTable('test/stub-model')), qvec: (await embed(['deposit']))[0] });
  assert.ok(lists.some((l) => l.name === 'vec' && l.refs.length > 0));
  const hits = await S.searchItemsHybrid('deposit', { embed });
  assert.equal(hits[0].id, itemOf(`task:${deposit}`));
  delete process.env.MEMORY_EMBED_MODEL;
});
await check('search_items: owner only, plain lines with where it matched', async () => {
  const tool = itemSearchTools[0];
  assert.equal(await tool.handler({ query: 'deposit' }, { userId: 'someone-else' } as never), 'Only the owner can search their list.');
  const out = await tool.handler({ query: 'deposit' }, { userId: getOwner().id } as never) as string;
  assert.match(out, /^- Send Sam the deposit \(waiting on you\)/);
  assert.match(await tool.handler({ query: 'xylophone' }, { userId: getOwner().id } as never) as string, /Nothing on the list matches/);
});
await check('forget takes an item out of the index (rows, words and vectors) and a rebuild never brings it back', () => {
  const id = itemOf(`task:${deposit}`);
  const plan = forget.forgetPlan({ phrase: 'deposit' });
  assert.ok(plan.itemIds?.includes(id));
  forget.applyForget(plan);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM item_search WHERE item_id = ?').get(id) as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM item_search_fts WHERE item_search_fts MATCH 'deposit'").get() as { n: number }).n, 0);
  S.resetItemSearch();
  S.buildItemSearch();
  assert.ok(!S.searchItemsIndexed('deposit').some((h) => h.id === id));
});

console.log(`\n${passed} passed`);
process.exit(0);
