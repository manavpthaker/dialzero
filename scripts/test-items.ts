// The one list (src/items/*): the store and its one writer, the mirror from the old tables, the one close both ways,
// the readers, "X done" / "stop" / "undo that" by text, snoozes and forget. Isolated DB, no network, nothing sent.
//   npm run test:items
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-items-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
delete process.env.ITEMS_ENABLED;

const dbm = await import('../src/db.js');
const db = dbm.default;
const store = await import('../src/items/store.js');
const { applyCommand } = await import('../src/items/apply.js');
const close = await import('../src/items/close.js');
const mirror = await import('../src/items/mirror.js');
const wake = await import('../src/items/wake.js');
const jobs = await import('../src/jobs.js');
const forget = await import('../src/memory/forget.js');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const settle = () => new Promise((r) => setTimeout(r, 30));
const own = (ref: string) => db.prepare('SELECT * FROM items WHERE legacy_ref = ?').get(ref) as import('../src/items/store.js').ItemRow | undefined;
const status = (table: string, id: number) => (db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id) as { status: string }).status;
const OWNER = { by: 'owner' as const, source: 'test', reason: 'the owner said so' };

// ── The old rows of an install that had no items yet ──
const taskId = dbm.createTask({ title: 'Get a quote for the gutters', group_id: 'admin', assignee: 'owner' });
const doneTask = dbm.createTask({ title: 'Renew the library card', group_id: 'admin', assignee: 'owner' });
dbm.updateTaskStatus(doneTask, 'done');
const helperTask = dbm.createTask({ title: 'Look up the parking rules', group_id: 'admin', assignee: 'assistant' });
const actionId = dbm.proposeAction({ kind: 'call', tool_name: 'call_now', summary: 'Call Example Gutters about a quote', payload_json: '{}', created_by_group: 'admin' } as never);
dbm.confirmAction(actionId);
const errandId = dbm.createErrand({ action_id: actionId, goal: 'get a gutter quote from Example Gutters', deadline: null, envelope_json: JSON.stringify({ goal: 'get a gutter quote', targets: [{ name: 'Example Gutters', phone: '+12025550123' }], notes: [] }) });
const webJob = dbm.insertJob({ title: 'Cancel the Streamly trial', kind: 'web_task', ref: 'action:999', status: 'waiting_on_you' });
dbm.patchJob(webJob, { ask: 'Sign in to Streamly?', waiting_for: 'login' });
const taskJob = dbm.insertJob({ title: 'Find two gutter companies', kind: 'watch', ref: `task:${taskId}`, status: 'watching' });
const practice = dbm.insertJob({ title: 'Practice: time line', kind: 'web_task', status: 'working' });

await check('the mirror makes one item per thing, in its rows\' own state', () => {
  const r = mirror.mirrorPass();
  assert.ok(r.created >= 5, `created ${r.created}`);
  assert.equal(own(`task:${taskId}`)?.state, 'needs_you');
  assert.equal(own(`task:${taskId}`)?.kind, 'todo');
  assert.equal(own(`task:${doneTask}`)?.state, 'done');
  assert.equal(own(`task:${helperTask}`)?.state, 'waiting');
  assert.equal(own(`task:${helperTask}`)?.owner, 'assistant');
  assert.equal(own(`job:${webJob}`)?.state, 'needs_you');
  assert.equal(own(`job:${webJob}`)?.action_kind, 'unblock');
  // A call and its proposal are one item; a watch on a task is evidence of the task's item.
  const act = own(`action:${actionId}`)!;
  assert.equal(act.state, 'working');
  assert.ok(db.prepare('SELECT 1 FROM item_evidence WHERE item_id = ? AND ref = ?').get(act.id, `errand:${errandId}`));
  assert.ok(db.prepare('SELECT 1 FROM item_evidence WHERE item_id = ? AND ref = ?').get(own(`task:${taskId}`)!.id, `job:${taskJob}`));
  assert.equal(own(`job:${practice}`), undefined, 'practice runs are never items');
  assert.ok(db.prepare("SELECT 1 FROM item_duties WHERE item_id = ? AND kind = 'primary'").get(own(`task:${taskId}`)!.id), 'open items have a primary duty');
});

await check('a rerun changes nothing, and the old tables are untouched', () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM item_events').get() as { n: number };
  const r = mirror.mirrorPass();
  assert.equal(r.changed, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM item_events').get() as { n: number }).n, before.n);
  assert.equal(status('tasks', taskId), 'open');
  assert.equal(status('jobs', webJob), 'waiting_on_you');
});

await check('the one writer keeps to who may make which move', () => {
  const it = own(`task:${taskId}`)!;
  assert.match(applyCommand({ type: 'set_state', item: it.id, to: 'dropped', by: 'assistant', reason: 'x', source: 't', sourceKey: 'drop-1' }).why ?? '', /only the owner/);
  assert.match(applyCommand({ type: 'set_state', item: it.id, to: 'done', by: 'assistant', reason: 'x', source: 't', sourceKey: 'done-1' }).why ?? '', /evidence/);
  const d = own(`task:${doneTask}`)!;
  assert.match(applyCommand({ type: 'set_state', item: d.id, to: 'waiting', by: 'owner', reason: 'x', source: 't', sourceKey: 'w-1' }).why ?? '', /closed/);
  assert.equal(applyCommand({ type: 'seen', item: it.id, by: 'owner', reason: 'seen', source: 't', sourceKey: 'seen-1' }).changed, true);
  assert.equal(applyCommand({ type: 'seen', item: it.id, by: 'owner', reason: 'seen', source: 't', sourceKey: 'seen-1' }).changed, false, 'same source key: no-op');
});

await check('row first: an engine finishing its row closes the item', async () => {
  jobs.finishJob(webJob, 'stopped', 'The owner signed in elsewhere.');
  await settle();
  assert.equal(own(`job:${webJob}`)?.state, 'dropped');
  dbm.updateTaskStatus(helperTask, 'done', 'found it');
  await settle();
  assert.equal(own(`task:${helperTask}`)?.state, 'done');
});

await check('item first: dropping a task stops the work under it, and undo brings it all back', async () => {
  const it = own(`task:${taskId}`)!;
  assert.equal(close.dropItem(it.id, OWNER).changed, true);
  await settle();
  assert.equal(status('tasks', taskId), 'cancelled');
  assert.equal(status('jobs', taskJob), 'stopped');
  assert.equal(close.undoClose(it.id, OWNER).changed, true);
  await settle();
  assert.equal(own(`task:${taskId}`)?.state, 'needs_you');
  assert.equal(status('tasks', taskId), 'open');
  assert.equal(status('jobs', taskJob), 'watching');
});

await check('readers: the list follows the items, even when a row disagrees', () => {
  assert.ok(jobs.openItems().some((i) => i.key === `job:${taskJob}`));
  // A closed item hides its job though the row still says open (a crash between the two writes).
  const it = own(`task:${taskId}`)!;
  db.prepare("UPDATE items SET state = 'done' WHERE id = ?").run(it.id);
  assert.ok(!jobs.openItems().some((i) => i.key === `job:${taskJob}`));
  assert.ok(!dbm.getOpenTasks().some((t) => t.id === taskId), 'the task readers follow its item too');
  db.prepare("UPDATE items SET state = 'needs_you' WHERE id = ?").run(it.id);
  assert.ok(dbm.getOpenTasks().some((t) => t.id === taskId));
});

await check('the agreement step: a row closed behind its item\'s back closes the item (closed wins)', () => {
  const j = dbm.insertJob({ title: 'Check the Example Fence reply', kind: 'watch', status: 'watching' });
  mirror.mirrorPass();
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(j);
  assert.ok(!jobs.openItems().some((i) => i.key === `job:${j}`), 'a closed row is never listed');
  const a = close.agreementPass();
  assert.equal(a.closedItems, 1);
  assert.equal(own(`job:${j}`)?.state, 'done');
  assert.deepEqual(close.agreementPass(), { closedItems: 0, closedRows: 0 });
});

await check('ITEMS_ENABLED=false: every list reads its own rows, as before', () => {
  const it = own(`task:${taskId}`)!;
  db.prepare("UPDATE items SET state = 'done' WHERE id = ?").run(it.id);
  process.env.ITEMS_ENABLED = 'false';
  assert.ok(jobs.openItems().some((i) => i.key === `job:${taskJob}`));
  assert.ok(dbm.getOpenTasks().some((t) => t.id === taskId));
  delete process.env.ITEMS_ENABLED;
  db.prepare("UPDATE items SET state = 'needs_you' WHERE id = ?").run(it.id);
});

await check('"X done" by text closes it on the list, and the call under it stops', async () => {
  const out = await jobs.doneItem('gutter quote');
  assert.match(out, /^Done: /);
  await settle();
  assert.equal(own(`action:${actionId}`)?.state, 'done');
  assert.equal(status('errands', errandId), 'cancelled');
  assert.ok(!jobs.openItems().some((i) => i.key === `errand:${errandId}`));
  const undo = await jobs.undoItem('gutter quote');
  assert.match(undo, /Back as it was/);
  await settle();
  assert.equal(status('errands', errandId), 'active');
});

await check('"stop" drops it through its item', async () => {
  const j = dbm.insertJob({ title: 'Watch for the Example Roofing estimate', kind: 'watch', status: 'watching' });
  mirror.mirrorPass();
  const out = await jobs.stopItem('roofing estimate');
  assert.match(out, /^Stopped/);
  await settle();
  assert.equal(own(`job:${j}`)?.state, 'dropped');
  assert.equal(status('jobs', j), 'stopped');
});

await check('a new open row never reopens a closed item: it is its own', () => {
  const t = dbm.createTask({ title: 'Book the Example Dental cleaning', group_id: 'admin', assignee: 'owner' });
  mirror.mirrorPass();
  const it = own(`task:${t}`)!;
  close.closeItem(it.id, OWNER);
  const j = dbm.insertJob({ title: 'Book the cleaning online', kind: 'web_task', ref: `task:${t}`, status: 'working' });
  const r = mirror.mirrorPass();
  assert.equal(r.split, 1);
  assert.equal(own(`job:${j}`)?.state, 'working');
  assert.equal(own(`task:${t}`)?.state, 'done');
});

await check('a snoozed task snoozes its item, and the wake brings it back', async () => {
  const t = dbm.createTask({ title: 'Call Alex Rivera about Saturday', group_id: 'admin', assignee: 'owner' });
  mirror.mirrorPass();
  const until = new Date(Date.now() + 3_600_000).toISOString();
  dbm.snoozeTask(t, until);
  await settle();
  assert.equal(own(`task:${t}`)?.state, 'snoozed');
  assert.ok(!dbm.getOpenTasks().some((x) => x.id === t), 'hidden while snoozed');
  const r = wake.wakeTick(Date.now() + 2 * 3_600_000);
  assert.equal(r.snoozes, 1);
  assert.equal(own(`task:${t}`)?.state, 'needs_you');
});

await check('items with no old row show in the list and answer "stop"', async () => {
  const r = applyCommand({ type: 'create', key: 'test:native:1', kind: 'item', title: 'Reply to Sam Rivera about the move', state: 'needs_you', owner: 'owner', origin: 'test:1', by: 'rule', reason: 'test', source: 'test', sourceKey: 'native-1' });
  assert.ok(jobs.openItems().some((i) => i.key === `item:${r.item}` && i.status === 'waiting_on_you'));
  assert.match(jobs.waitingBlock(), /Reply to Sam Rivera/);
  assert.match(await jobs.stopItem('Sam Rivera move'), /^Stopped/);
  assert.equal(store.getItem(r.item!)?.state, 'dropped');
});

await check('forget blanks an item\'s words but keeps it, so nothing rebuilds it', () => {
  const plan = forget.forgetPlan({ phrase: 'library card' });
  assert.match(forget.forgetCounts(plan), /1 list item/);
  const done = forget.applyForget(plan);
  assert.equal(done.items, 1);
  const it = own(`task:${doneTask}`)!;
  assert.equal(it.title, '(forgotten)');
  assert.ok(!db.prepare("SELECT 1 FROM item_events WHERE item_id = ? AND reason LIKE '%library%'").get(it.id));
  assert.equal(mirror.mirrorPass().created, 0);
});

console.log(`\n${passed} passed`);
process.exit(0);
