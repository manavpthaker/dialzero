// The spend guard (src/lib/spend-confirm.ts, lib/approval-code.ts): anything that buys needs the one-time code the
// assistant's code texts the owner, never a plain "go". The code names the exact amount and place, works once, and
// only from the owner's own reply; a changed amount needs a new one; the assistant's own runs can't use it; a website
// job's run checks it again. Isolated DB; the code text is caught, nothing is bought.
//   npm run test:spend-guard
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-spend-guard-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
process.env.SEND_HOLD_SECONDS = '0';

await import('../src/tools/index.js');
const { default: db, ...d } = await import('../src/db.js');
const { getOwner } = await import('../src/config.js');
const spend = await import('../src/lib/spend-confirm.js');
const codes = await import('../src/lib/approval-code.js');
const { actionTools, executeAction } = await import('../src/tools/actions.js');
const wt = await import('../src/web-task.js');

const texts: string[] = [];
spend.setSpendCodeSender(async (text) => { texts.push(text); });
const lastCode = () => texts.at(-1)!.match(/reply (\d{4})/)![1];

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const owner = getOwner().id;
const tool = (n: string) => actionTools.find((t) => t.definition.name === n)!.handler;
const propose = tool('propose_action');
const confirm = tool('confirm_action');
const turn = (msg: string, extra: Record<string, unknown> = {}) => ({ groupKey: 'admin', userId: owner, currentMessage: msg, turnStartedAt: new Date(Date.now() - 1000).toISOString(), ...extra });
const buy = { kind: 'booking', tool_name: 'web_task', summary: 'x', payload: { task: 'Buy 2 air filters, $34.99 total', site: 'example.com' } };

try {
  await check('what counts as a spend: a cost estimate, or buying words with an amount or at a store', () => {
    assert.deepEqual(spend.spendInfo({ tool_name: 'web_task', summary: 'Buy 2 filters', payload_json: '{"task":"buy 2 filters, total $34.99","site":"example.com"}' }), { spend: true, cents: 3499, service: 'example.com' });
    assert.equal(spend.spendInfo({ tool_name: 'place_call', summary: 'Call', payload_json: '{}', estimated_cost_cents: 1200 }).spend, true);
    assert.equal(spend.spendInfo({ tool_name: 'web_task', summary: 'Order paper towels on Amazon', payload_json: '{}' }).spend, true, 'a store, no amount yet');
    assert.equal(spend.spendInfo({ tool_name: 'web_task', summary: 'Export my data', payload_json: '{"task":"export my data","site":"example.com"}' }).spend, false);
    assert.equal(spend.spendInfo({ tool_name: 'web_task', summary: 'Get a quote, do not buy, $40 max', payload_json: '{}' }).spend, false, 'their words say it buys nothing');
  });

  await check('proposed on the owner\'s turn: the code is texted by code, never shown to the model', async () => {
    const out = String(await propose(buy, turn('buy the filters')));
    const id = Number(out.match(/action id (\d+)/)![1]);
    assert.equal(texts.length, 1);
    assert.match(texts[0], /^To approve \$34\.99 at example\.com .*reply \d{4}\. Good for 30 minutes\. Nothing is bought without it\.$/);
    assert.ok(!out.includes(lastCode()), 'the model never sees the code');
    assert.match(out, /a confirm code was just texted to the owner/);
    assert.equal(d.getAction(id)!.estimated_cost_cents, 3499, 'priced from its own words');
    db.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    assert.match(String(await confirm({ id }, turn('go'))), /needs the owner's confirm code/, 'a go is not enough');
    assert.match(String(await confirm({ id }, turn('yes, 0000'))), /isn't the code/, 'a wrong number');
    assert.match(String(await confirm({ id }, turn(`the code is ${lastCode()}`, { systemAuthored: true }))), /^Not run/, 'its own run can\'t use it');
    assert.match(String(await confirm({ id }, turn(`he said "${lastCode()}"`))), /needs the owner's confirm code/, 'quoted, not theirs');
    const ran = String(await confirm({ id }, turn(lastCode())));
    assert.doesNotMatch(ran, /^Not run|confirm code/, ran);
    assert.equal(d.getAction(id)!.status === 'proposed', false, 'it ran');
    assert.match(String(await confirm({ id }, turn(lastCode()))), /not pending/, 'once');
  });

  await check('a changed amount needs a new code; the old one stops working', async () => {
    const out = String(await propose(buy, turn('buy the filters')));
    const id = Number(out.match(/action id (\d+)/)![1]);
    const old = lastCode();
    db.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    await confirm({ id, edits: { task: 'Buy 3 air filters, $52.48 total' } }, turn('make it 3'));
    assert.match(texts.at(-1)!, /^To approve \$52\.48/);
    if (old !== lastCode()) assert.match(String(await confirm({ id }, turn(old))), /confirm code/, 'the old code is dead');
    assert.ok(codes.codeOpen(`action:${id}`, '5248|examplecom'), 'the new code is for the new amount');
  });

  await check('a background proposal: no code until the owner\'s own go, then the code', async () => {
    const before = texts.length;
    const out = String(await propose(buy, turn('[Scheduled run]', { systemAuthored: true })));
    const id = Number(out.match(/action id (\d+)/)![1]);
    assert.equal(texts.length, before, 'nothing texted from a background run');
    assert.match(out, /when the owner says go, a confirm code is texted/);
    db.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    assert.match(String(await confirm({ id }, turn('go'))), /a confirm code was just texted/);
    assert.equal(texts.length, before + 1);
  });

  await check('no context, no code: the last check still refuses; a website job\'s run refuses too', async () => {
    const id = d.proposeAction({ kind: 'web_task', tool_name: 'web_task', summary: 'Buy filters $20 on example.com', payload_json: JSON.stringify({ task: 'buy filters $20', site: 'example.com' }), estimated_cost_cents: 2000, created_by_group: 'admin' });
    assert.match(await executeAction(id), /needs the owner's confirm code/);
    assert.equal(d.getAction(id)!.status, 'proposed');
    d.confirmAction(id);
    const r = await wt.runWebTask(id, { task: 'buy filters $20', site: 'https://example.com' } as never);
    assert.equal(r.status, 'failed');
    assert.match(r.summary, /confirm code/);
  });

  await check('codes: once, five wrong tries burn it, terms must match', () => {
    const c = codes.issueCode('action:999', '100|example');
    assert.deepEqual(codes.checkCode('action:999', '200|example', c), { ok: false, why: 'changed' });
    const c2 = codes.issueCode('action:999', '100|example');
    for (let i = 0; i < 4; i++) assert.equal((codes.checkCode('action:999', '100|example', c2 === '0000' ? '1111' : '0000') as { why: string }).why, 'wrong');
    assert.equal((codes.checkCode('action:999', '100|example', c2 === '0000' ? '1111' : '0000') as { why: string }).why, 'burned');
    assert.equal((codes.checkCode('action:999', '100|example', c2) as { why: string }).why, 'none', 'burned for good');
  });

  await check('a job that stops at a price: the owner\'s yes needs a code, a no goes straight through', async () => {
    const jobs = await import('../src/jobs.js');
    const id = jobs.openJob('web_task', 'Get a ride to the airport.');
    jobs.waitOnOwner(id, 'decision', 'UberX from home to the airport, $34, car 4 min away. Request it?');
    const before = texts.length;
    const first = await jobs.answerItem('', 'yes');
    assert.match(first, /confirm code was just texted/);
    assert.equal(texts.length, before + 1);
    assert.match(texts.at(-1)!, /\$34\.00/);
    assert.equal((db.prepare('SELECT answer FROM jobs WHERE id = ?').get(id) as { answer: string | null }).answer, null, 'the yes never reached the job');
    const code = lastCode();
    assert.match(await jobs.answerItem('', code === '0000' ? 'yes 1111' : 'yes 0000'), /isn't the code/);
    assert.ok(!/confirm code|isn't the code|spends money/.test(await jobs.answerItem('', `yes ${code}`)), 'the code lets the answer through');
    assert.equal(await spend.jobSpendGate(999, 'UberX, $34. Request it?', 'no thanks'), null, 'a no is never held');
    assert.equal(await spend.jobSpendGate(999, 'Which time works, 7 or 7:30?', 'yes'), null, 'no price, not a spend');
    assert.equal(spend.jobAskCents('Table for 4 at 7, no deposit. Book it?'), null, 'booking words with no amount are not a spend');
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
