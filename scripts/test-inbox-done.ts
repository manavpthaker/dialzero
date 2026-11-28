// Mail settles a task only with matching evidence (src/inbox-done.ts). An email that says the opposite ("still
// needed", a reminder), comes from another company, or names another amount closes nothing; a payment processor's
// email that names the task's company closes it as a rule's decision when INBOX_DONE=on; the default (off) does nothing and log never
// closes: one "Looks done" line waits for the check-in, and "mark it done" closes the task as the owner's.
// Isolated DB, made-up companies on .test domains; no mail is read, no model.
//   npm run test:inbox-done
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'assistant-inbox-done-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'no-profile.json');
process.env.USER_OWNER_EMAIL = 'owner@example.test';
delete process.env.ITEMS_ENABLED;
process.env.INBOX_DONE = 'on'; // the closing rule's own checks run in on; the default is off (checked below)

const dbm = await import('../src/db.js');
const db = dbm.default;
const { mirrorPass } = await import('../src/items/mirror.js');
const { undoClose } = await import('../src/items/close.js');
const done = await import('../src/inbox-done.js');
const { collectAmbientItems, clearAmbient } = await import('../src/cos-outbound.js');
const { applyCommand } = await import('../src/items/apply.js');
const { jobTools } = await import('../src/tools/jobs.js');
const { getOwner } = await import('../src/config.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

function task(title: string): { id: number; item: string } {
  const id = dbm.createTask({ title, group_id: 'admin', assignee: 'owner', source: 'test' });
  mirrorPass();
  const item = (db.prepare('SELECT id FROM items WHERE legacy_ref = ?').get(`task:${id}`) as { id: string }).id;
  return { id, item };
}
let mid = 0;
const mail = (from: string, subject: string, snippet: string, date = '2026-11-24T15:33:00Z') => {
  const fromEmail = /<([^>]+)>/.exec(from)?.[1] ?? from;
  return { id: `m${++mid}`, from, fromEmail, subject, snippet, date };
};
const status = (id: number) => dbm.getTaskById(id)!.status;
const itemState = (item: string) => (db.prepare('SELECT state FROM items WHERE id = ?').get(item) as { state: string }).state;
const lastState = (item: string) => db.prepare("SELECT by, source, evidence_id FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(item) as { by: string; source: string; evidence_id: string };
const settleOne = (t: { id: number }, m: ReturnType<typeof mail>) => {
  // Only this task is open while it runs, so other fixtures don't count as a second match.
  const others = db.prepare("SELECT id FROM tasks WHERE status = 'open' AND id != ?").all(t.id) as Array<{ id: number }>;
  for (const o of others) db.prepare("UPDATE tasks SET status = 'waiting_test' WHERE id = ?").run(o.id);
  try { return done.settleFromMail([m]); } finally { for (const o of others) db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(o.id); }
};

const FALSE = [
  { title: 'Submit the vaccine form to Maple Preschool', m: mail('Maple Preschool <office@maplepreschool.test>', 'Vaccine form due 11-30', 'Notice received; submission still needed') },
  { title: 'Fix payment: Kestrel Streaming $13.99', m: mail('do_not_reply@harbormotorfinance.test', 'Payment reminder', 'Reminder only; no resolution') },
  { title: 'Fix payment: Brightwater Gutters $25.00', m: mail('Northfield Insurance <billing@northfieldinsurance.test>', 'Auto payment', 'Your $559.33 auto payment is scheduled for 11/27') },
  // Another company's receipt for the same amount on the same card is never this task's close.
  { title: 'Fix payment: Brightwater Gutters $25.00', m: mail('Lumen Labs <billing@lumenlabs.test>', 'Invoice paid', 'Invoice 00111 paid: $25.00 charged to the card ending 4242') },
];

await check('the false closes stay open, and get no Looks done line', () => {
  for (const f of FALSE) {
    const t = task(f.title);
    const r = settleOne(t, f.m);
    assert.equal(r.closed, 0, f.title); assert.equal(r.suggested, 0, f.title);
    assert.equal(status(t.id), 'open', f.title);
    assert.equal(itemState(t.item), 'needs_you', f.title);
    assert.equal(done.looksDone(t.id), null, `${f.title}: a contradicted email suggests nothing`);
    db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.id);
  }
});

await check('each rule on its own: words that say not done, another company, other amounts, a middleman that names it', () => {
  const S = { name: 'Kestrel Streaming', address: 'no-reply@kestrelstreaming.test' };
  assert.equal(done.judgeDone('Fix payment: Kestrel Streaming $13.99', S, 'Kestrel Streaming $13.99 payment received').verdict, 'close');
  assert.equal(done.judgeDone('Fix payment: Kestrel Streaming $13.99', S, 'Payment of $8.99 received').verdict, 'skip', 'amounts differ');
  assert.equal(done.judgeDone('Fix payment: Brightwater Gutters $25.00', { name: 'Northfield Insurance', address: 'x@northfieldinsurance.test' }, 'Payment of $25.00 received').verdict, 'skip', 'another company');
  for (const w of ['payment past due', 'AutoPay failed', 'card declined', 'reminder: payment due', 'no resolution', 'still unpaid']) {
    assert.equal(done.judgeDone('Pay Corvid Power', { name: 'Corvid Power', address: 'x@corvidpower.test' }, w).verdict, 'skip', w);
  }
  assert.equal(done.judgeDone('Pay Corvid Power', { name: 'Corvid Power Billing', address: 'no_reply@email.corvidpower.test' }, 'Corvid Power confirmed your payment was received.').verdict, 'close');
  assert.equal(done.judgeDone('Pay Corvid Power', { name: 'Corvid Power', address: 'x@corvidpower.test' }, 'Your payment was probably received').verdict, 'suggest', 'unsure words');
  assert.equal(done.judgeDone('Find a plumber and book a visit', { name: 'Jordan Lee', address: 'jordan@example.test' }, 'Visit request accepted').verdict, 'suggest', 'no company to check');
  assert.equal(done.judgeDone('Fix payment: Brightwater Gutters', { name: 'PayPal', address: 'service@paypal.com' }, 'You sent a payment to Brightwater Gutters. Payment completed').verdict, 'close', 'a processor that names it');
  assert.ok(!done.MIDDLEMEN.some((m) => /bank|credit|union/.test(m)), 'processors only, never a bank');
  assert.deepEqual(done.taskNames('Fix payment: Brightwater Gutters $120'), ['brightwater', 'gutters']);
  assert.deepEqual(done.taskNames('Find a plumber'), []);
});

const AFFIRM = { title: 'Fix payment: Fernhill Furniture order', m: () => mail('Affirm <noreply@affirm.com>', 'Your plan is approved', 'Affirm approved your $100 Fernhill Furniture payment plan, $18.46/mo for 6 months') };

await check('on: a processor naming the task closes it as a rule (inbox-done), the email as evidence, never as the owner; undo works', () => {
  const t = task(AFFIRM.title);
  const m = AFFIRM.m();
  const r = settleOne(t, m);
  assert.equal(r.closed, 1);
  assert.equal(status(t.id), 'done');
  assert.equal(itemState(t.item), 'done');
  const ev = lastState(t.item);
  assert.deepEqual([ev.by, ev.source, ev.evidence_id], ['rule', 'inbox-done', `mail:${m.id}`]);
  assert.match(dbm.getTaskById(t.id)!.notes ?? '', /Done per email from Affirm/);
  assert.ok(undoClose(t.item, { by: 'owner', source: 'test', reason: 'undo' }).changed);
  assert.equal(itemState(t.item), 'needs_you');
  assert.equal(status(t.id), 'open', 'the task comes back too');
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.id);
});

await check('the owner reopened it after the email: the same email never closes it again', () => {
  const t = task('Pay Corvid Power');
  applyCommand({ type: 'set_state', item: t.item, to: 'done', by: 'owner', reason: 'done', source: 'test', sourceKey: 'p1', at: '2026-11-26T11:00:00.000Z' });
  applyCommand({ type: 'set_state', item: t.item, to: 'needs_you', by: 'owner', reason: 'not yet', source: 'test', sourceKey: 'p2', at: '2026-11-26T12:00:00.000Z' });
  dbm.updateTaskStatus(t.id, 'open', undefined, { follow: false });
  const r = settleOne(t, mail('Corvid Power <no_reply@corvidpower.test>', 'Payment', 'Corvid Power confirmed your payment was received.', '2026-11-25T14:00:00Z'));
  assert.equal(r.closed, 0); assert.equal(r.suggested, 0);
  assert.equal(status(t.id), 'open');
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.id);
});

await check('two open tasks match one email: no close, only the Looks done lines', () => {
  const a = task('Pay Juniper Water deposit');
  const b = task('Pay Juniper Water bill');
  const r = done.settleFromMail([mail('Juniper Water <billing@juniperwater.test>', 'Payment received', 'Juniper Water: thank you for your payment')]);
  assert.equal(r.closed, 0); assert.equal(r.suggested, 2);
  assert.equal(status(a.id), 'open'); assert.equal(status(b.id), 'open');
  for (const t of [a, b]) { done.clearLooksDone(t.id); db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.id); }
});

await check("the owner's own mail is never evidence", () => {
  const t = task('Pay Saffron Garden');
  const r = settleOne(t, mail('Jordan Lee <owner@example.test>', 'Saffron Garden paid', 'Paid Saffron Garden, payment received'));
  assert.equal(r.checked, 0); assert.equal(status(t.id), 'open');
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t.id);
});

await check('INBOX_DONE=log: one Looks done line for the check-in (once per task), never a close; "mark it done" closes it as the owner', async () => {
  process.env.INBOX_DONE = 'log';
  clearAmbient();
  try {
    const t = task('Fix payment: Fernhill Furniture order 2');
    const m = AFFIRM.m();
    const r = settleOne(t, m);
    assert.equal(r.closed, 0); assert.equal(r.suggested, 1);
    assert.equal(status(t.id), 'open'); assert.equal(itemState(t.item), 'needs_you');
    const l = done.looksDone(t.id)!;
    assert.equal(done.looksDoneLine(l), `Looks done: Your plan is approved — Affirm approved your $100 Fernhill Furniture payment plan, $18.46/mo for 6 months (Affirm)`);
    const staged = collectAmbientItems().filter((x) => x.source === 'inbox-done');
    assert.equal(staged.length, 1);
    assert.match(staged[0].line, /^Looks done: Your plan is approved — Affirm approved .*… \(Affirm\)\. Say "mark it done" to close "Fix payment: Fernhill Furniture order 2"\.$/);
    assert.ok(staged[0].line.length <= 200, 'fits the check-in line');
    // The same email again (an overlapping window): nothing new.
    assert.equal(settleOne(t, m).suggested, 0);
    assert.equal(collectAmbientItems().filter((x) => x.source === 'inbox-done').length, 1);
    const ev = db.prepare("SELECT by, source, reason FROM item_events WHERE item_id = ? AND type = 'evidence' AND source = 'inbox-done'").get(t.item) as { by: string; source: string; reason: string };
    assert.equal(ev.by, 'rule'); assert.match(ev.reason, /^Looks done: /);
    // "mark it done" (the owner's own words, through the tool).
    const tool = jobTools.find((x) => x.definition.name === 'mark_looks_done')!;
    const out = await tool.handler({ which: '' }, { userId: getOwner().id } as never);
    assert.match(String(out), /^Done: Fix payment: Fernhill Furniture order 2\./);
    assert.equal(status(t.id), 'done'); assert.equal(itemState(t.item), 'done');
    const st = lastState(t.item);
    assert.deepEqual([st.by, st.evidence_id], ['owner', `mail:${m.id}`]);
    assert.equal(done.looksDone(t.id), null, 'the line goes once it is done');
    assert.match(String(await tool.handler({}, { userId: getOwner().id } as never)), /Nothing is marked "Looks done"/);
  } finally { process.env.INBOX_DONE = 'on'; }
});

await check('the default with no INBOX_DONE set is off: nothing closes or reaches the check-in until the owner turns it on', () => {
  const was = process.env.INBOX_DONE; delete process.env.INBOX_DONE;
  try { assert.equal(done.inboxDoneMode(), 'off'); } finally { process.env.INBOX_DONE = was; }
  const src = readFileSync('src/inbox-done.ts', 'utf8');
  for (const w of ['openAIText', 'extractionComplete', 'haikuPrefilter']) assert.ok(!src.includes(w), `no model: ${w}`);
});

console.log(`\n${passed} passed`);
process.exit(0);
