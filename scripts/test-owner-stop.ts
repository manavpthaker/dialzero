// One stop stops all of it (src/owner-stop.ts): the owner's stop of one piece (a job, a call) drops the thing it was
// for and stops its other pieces; "undo that" puts them all back; a cart add stops only itself and its shopping task
// stays open; an engine finishing a piece on its own never cascades. Isolated DB, nothing sent.
//   npm run test:owner-stop
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-owner-stop-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
for (const k of ['PHONE_PUBLIC_URL', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_NUMBER']) process.env[k] = '';
delete process.env.ITEMS_ENABLED;

const dbm = await import('../src/db.js');
const db = dbm.default;
const mirror = await import('../src/items/mirror.js');
const jobs = await import('../src/jobs.js');
const { stepOnly } = await import('../src/owner-stop.js');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const settle = () => new Promise((r) => setTimeout(r, 60));
const status = (table: string, id: number) => (db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id) as { status: string }).status;

try {
  await check('the owner stops one piece: the thing it was for and its other pieces stop too; undo brings them back', async () => {
    const task = dbm.createTask({ title: 'Find a box like the hardware store ones', group_id: 'admin', assignee: 'assistant' });
    const look = dbm.insertJob({ title: 'Watch the hardware store listing', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    const ask = dbm.insertJob({ title: 'Ask the second store about boxes', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    mirror.mirrorPass();
    const out = await jobs.stopItem('hardware store listing');
    assert.match(out, /^Stopped: Watch the hardware store listing\. That was part of "Find a box like the hardware store ones", so I've stopped all of it/);
    await settle();
    assert.equal(status('jobs', look), 'stopped');
    assert.equal(status('jobs', ask), 'stopped', 'its other piece stopped too');
    assert.equal(status('tasks', task), 'cancelled', 'and the task it was for');
    const back = await jobs.undoItem('box hardware store');
    assert.match(back, /^Back as it was/);
    await settle();
    assert.equal(status('tasks', task), 'open');
    assert.equal(status('jobs', ask), 'watching', 'undo puts the other piece back');
    assert.equal(status('jobs', look), 'waiting_on_you', 'and the piece they stopped, waiting on them (it never restarts by itself)');
  });

  await check('a cart add is one step: the owner\'s stop ends it, the shopping task and its other work stay open', async () => {
    const task = dbm.createTask({ title: 'Stock up for the weekend', group_id: 'admin', assignee: 'assistant' });
    const cart = dbm.insertJob({ title: 'Fill the grocery cart', kind: 'web_task', ref: `task:${task}`, status: 'waiting_on_you' });
    const other = dbm.insertJob({ title: 'Watch for the sale email', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    mirror.mirrorPass();
    const parent = (await import('../src/items/store.js')).itemForRef(`job:${cart}`) ?? null;
    assert.equal(stepOnly(`job:${cart}`, parent), true);
    const out = await jobs.stopItem('grocery cart');
    assert.match(out, /^Stopped: Fill the grocery cart\. "Stock up for the weekend" stays open\.$/);
    await settle();
    assert.equal(status('jobs', cart), 'stopped');
    assert.equal(status('jobs', other), 'watching');
    assert.equal(status('tasks', task), 'open');
  });

  await check('a piece that finishes or fails on its own never stops the rest', async () => {
    const task = dbm.createTask({ title: 'Plan the move', group_id: 'admin', assignee: 'assistant' });
    const a = dbm.insertJob({ title: 'Get mover quote A', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    const b = dbm.insertJob({ title: 'Get mover quote B', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    mirror.mirrorPass();
    jobs.finishJob(a, 'failed', 'no answer after 3 tries');
    await settle();
    assert.equal(status('jobs', b), 'watching');
    assert.equal(status('tasks', task), 'open');
  });

  await check('ITEMS_ENABLED=false: a stop stops only the piece named, as before', async () => {
    const task = dbm.createTask({ title: 'Sort the garage', group_id: 'admin', assignee: 'assistant' });
    const a = dbm.insertJob({ title: 'Book a junk pickup', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    const b = dbm.insertJob({ title: 'Find a shelf', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    mirror.mirrorPass();
    process.env.ITEMS_ENABLED = 'false';
    const out = await jobs.stopItem('junk pickup');
    assert.match(out, /^Stopped: Book a junk pickup\.$/);
    delete process.env.ITEMS_ENABLED;
    await settle();
    assert.equal(status('jobs', a), 'stopped');
    assert.equal(status('jobs', b), 'watching');
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
