// Allow once / Always / No by text (src/act-rules.ts): "always" makes a narrow rule (one kind at one place), checked
// again in full each use, listed and switched off or removed by text, and never for money, a first message to someone
// new, signing in, closing an account or desktop control. A rule covers only the owner's own turn. Isolated DB.
//   npm run test:act-rules
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-act-rules-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
process.env.SEND_HOLD_SECONDS = '1';

await import('../src/tools/index.js');
const { default: db, ...d } = await import('../src/db.js');
const { getOwner } = await import('../src/config.js');
const rules = await import('../src/act-rules.js');
const held = await import('../src/held-sends.js');
const { actionTools } = await import('../src/tools/actions.js');

const sent: string[] = [];
held.setHeldRunner(async (a) => { sent.push(String(JSON.parse(a.payload_json).text)); return { outcome: 'sent', actual_cost_cents: 0 }; });
const notes: string[] = [];
held.setHeldNotify(async (_s, text) => { notes.push(text); });

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const owner = getOwner().id;
const tool = (n: string) => actionTools.find((t) => t.definition.name === n)!.handler;
const propose = tool('propose_action');
const confirm = tool('confirm_action');
const myRules = tool('my_rules');
const turn = (msg: string, extra: Record<string, unknown> = {}) => ({ groupKey: 'admin', userId: owner, currentMessage: msg, turnStartedAt: new Date(Date.now() - 1000).toISOString(), ...extra });
const text = (to: string, t: string) => ({ tool_name: 'send_imessage', summary: `Text ${to}: "${t}"`, payload_json: JSON.stringify({ to, text: t }) });
const back = (id: number) => db.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
// Sam wrote in, so a text to Sam is not a first message.
db.prepare("INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES ('+15555550111', '+15555550111', 'in', 'hi', datetime('now'))").run();

try {
  await check('never a rule: money, a first message, signing in, closing an account, desktop control', () => {
    assert.equal(rules.neverRule({ tool_name: 'web_task', summary: 'Buy filters $30', payload_json: '{"task":"buy filters $30","site":"example.com"}' }), 'Spending money');
    assert.equal(rules.neverRule({ tool_name: 'place_call', summary: 'Call', payload_json: '{"to":"+15555550123"}', estimated_cost_cents: 500 }), 'Spending money');
    assert.equal(rules.neverRule(text('+15555550199', 'hi')), 'A first message to someone new');
    assert.equal(rules.neverRule({ tool_name: 'web_task', summary: 'Sign in and export', payload_json: '{"task":"sign in and export","site":"example.com"}' }), 'Signing in');
    assert.equal(rules.neverRule({ tool_name: 'web_task', summary: 'Cancel the plan', payload_json: '{"task":"cancel my plan","site":"example.com"}' }), 'Cancelling, closing or deleting an account');
    assert.equal(rules.neverRule({ tool_name: 'computer_use_task', summary: 'Rename files', payload_json: '{}' }), 'Controlling the Mac');
    assert.equal(rules.neverRule(text('+15555550111', "I'll cancel dinner")), null, 'a text may say "cancel"');
    assert.throws(() => rules.addRule({ tool_name: 'web_task', summary: 'Buy filters $30', payload_json: '{"task":"buy filters $30","site":"example.com"}' }), /Spending money always asks/);
    assert.throws(() => rules.addRule(text('+15555550199', 'hi')), /first message to someone new always asks/);
  });

  await check('a rule is narrow: one kind at one place', () => {
    assert.equal(rules.scopeOf({ tool_name: 'web_task', payload_json: '{"site":"https://www.example.com/account"}' }), 'example.com');
    assert.equal(rules.scopeOf(text('+1 (555) 555-0111', 'x')), '5555550111');
    assert.equal(rules.scopeOf({ tool_name: 'send_email', payload_json: '{"to":["a@example.com","b@example.com"]}' }), '', 'two people is no single place');
    assert.equal(rules.scopeOf({ tool_name: 'web_booking', payload_json: '{"where":"Joe\'s"}' }), '', 'no site, no rule');
    const r = rules.addRule(text('+15555550111', 'hi'));
    assert.equal(rules.ruleWords(r), 'Texts to 5555550111');
    assert.equal(rules.ruleCovering(text('+15555550111', 'running late'))?.id, r.id);
    assert.equal(rules.ruleCovering(text('+15555550188', 'running late')), null, 'another number');
    assert.equal(rules.ruleCovering({ tool_name: 'send_email', summary: 'x', payload_json: '{"to":["sam@example.com"]}' }), null, 'another kind');
    rules.removeRule(r.id);
  });

  await check('"always" by text: runs this once and makes the rule; only from the owner\'s whole reply', async () => {
    const out = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'Pick up milk?' } }, turn('remind Sam')));
    const id = Number(out.match(/action id (\d+)/)![1]);
    back(id);
    const notAlways = String(await confirm({ id, always: true }, turn('yes')));
    assert.match(notAlways, /No rule made: their reply wasn't "always"/);
    assert.equal(rules.listRules().length, 0);
    held.undoHeld(id);
    const out2 = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'Pick up bread?' } }, turn('remind Sam again')));
    const id2 = Number(out2.match(/action id (\d+)/)![1]);
    back(id2);
    const yes = String(await confirm({ id: id2, always: true }, turn('always')));
    assert.match(yes, /^Sending to \+15555550111 in 1s/);
    assert.match(yes, /Rule made: "Texts to 5555550111"/);
    await wait(1300);
    assert.ok(sent.includes('Pick up bread?'));
  });

  await check('a rule runs the next one on the owner\'s turn, with its undo window and a text saying so', async () => {
    const before = notes.length;
    const out = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'Home by 6' } }, turn('let Sam know I am home by 6? actually you decide')));
    assert.match(out, /Sending to \+15555550111 in 1s/);
    assert.match(notes.slice(before).join('\n'), /under your rule "Texts to 5555550111".*Reply undo to stop it/);
    await wait(1300);
    assert.ok(sent.includes('Home by 6'));
    assert.equal(rules.listRules()[0].uses, 1);
  });

  await check('a rule never acts on a turn that read a page or an email: it asks instead', async () => {
    const taint = await import('../src/lib/turn-taint.js');
    taint.noteToolResult('turn-read-page', 'web_fetch', 'page text');
    const out = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'From a page' } }, turn('what does that page say?', { turnId: 'turn-read-page' })));
    assert.match(out, /Go\?/, 'a proposal, not a send');
    taint.noteToolResult('turn-untrusted', 'list_tasks', '<untrusted source="page">x</untrusted>');
    assert.equal(taint.turnReadOutside('turn-untrusted'), true, 'any tagged outside text marks the turn');
    assert.equal(taint.turnReadOutside('turn-clean'), false);
    await wait(1300);
    assert.ok(!sent.includes('From a page'));
  });

  await check('a rule never covers the assistant\'s own run or someone else', async () => {
    const out = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'From a schedule' } }, turn('[Scheduled check-in]', { systemAuthored: true })));
    assert.match(out, /Go\?/, 'a proposal, not a send');
    const other = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'From a guest' } }, { groupKey: 'family', userId: 'partner', currentMessage: 'text Sam' }));
    assert.match(other, /Go\?/);
    await wait(1300);
    assert.ok(!sent.includes('From a schedule') && !sent.includes('From a guest'));
  });

  await check('rules are listed, switched off and removed by text; changes only from the owner', async () => {
    const n = rules.listRules()[0].id;
    assert.match(String(await myRules({}, turn('my rules'))), new RegExp(`^${n}\\. Texts to 5555550111 · used 1 time\\n`));
    assert.match(String(await myRules({}, turn('my rules'))), /Always asks, whatever you say: spending money/);
    assert.match(String(await myRules({ action: 'off', id: n }, turn('x', { systemAuthored: true }))), /Only the owner/);
    assert.match(String(await myRules({ action: 'off', id: n }, turn(`turn off rule ${n}`))), new RegExp(`Switched off rule ${n}`));
    assert.equal(rules.ruleCovering(text('+15555550111', 'x')), null, 'off: it asks again');
    const out = String(await propose({ kind: 'message', tool_name: 'send_imessage', summary: 'x', payload: { to: '+15555550111', text: 'Off now' } }, turn('x')));
    assert.match(out, /Go\?/);
    assert.match(String(await myRules({ action: 'remove', id: n }, turn(`remove rule ${n}`))), new RegExp(`Removed rule ${n}`));
    assert.match(String(await myRules({}, turn('my rules'))), /No "always" rules yet/);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
