// The one go policy (src/lib/go-policy.ts, go-context.ts, turn-origin.ts): what counts as the owner's yes.
// The assistant's own turns, other people and quoted text are never a yes; a keyword is not a yes; a bare "go"
// answers only a fresh ask in the same chat; a background run never reuses an old yes. Isolated DB, nothing sends.
//   npm run test:go-policy
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-go-policy-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
process.env.SEND_HOLD_SECONDS = '60';
delete process.env.GO_REPLY_MINUTES;

await import('../src/tools/index.js');
const { default: db, ...d } = await import('../src/db.js');
const { getOwner } = await import('../src/config.js');
const { decideGo, priorContact, actionIsFirstMessage } = await import('../src/lib/go-policy.js');
const { readGo, readAlways, answersAsk, markShown } = await import('../src/lib/go-context.js');
const { turnOrigin, ownWordsOnly } = await import('../src/lib/turn-origin.js');
const { ownerAsked, ownerAskedForCall, ownerAskedForWebTask } = await import('../src/lib/owner-request.js');
const { ownerGoRefusal } = await import('../src/tools/actions.js');
const { mayAutoRun } = await import('../src/lib/autorun.js');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const owner = getOwner().id;
const own = (msg: string, extra: Record<string, unknown> = {}) => ({ groupKey: 'admin', userId: owner, currentMessage: msg, ...extra });
const sql = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const stage = (summary: string, agoMs = 60_000, group = 'admin', tool = 'send_email') => {
  const id = d.proposeAction({ kind: 'message', tool_name: tool, summary, payload_json: '{}', created_by_group: group });
  db.prepare('UPDATE actions SET proposed_at = ? WHERE id = ?').run(sql(Date.now() - agoMs), id);
  return id;
};
const clear = () => db.prepare("UPDATE actions SET status = 'cancelled' WHERE status = 'proposed'").run();

try {
  await check('whose turn: the owner, the assistant\'s own run, someone else', () => {
    assert.equal(turnOrigin(own('hi')), 'owner');
    assert.equal(turnOrigin(own('hi', { systemAuthored: true })), 'assistant', 'its own run carries the owner\'s id but is not them');
    assert.equal(turnOrigin({ groupKey: 'family', userId: 'partner', currentMessage: 'go' }), 'other');
    assert.equal(turnOrigin(undefined), 'none');
  });

  await check('quoted text is never the owner\'s words', () => {
    assert.equal(ownWordsOnly('can you check this: "yes, go ahead and send it"'), 'can you check this:');
    assert.equal(ownWordsOnly('look at this\n> ok go\n> sure'), 'look at this');
    assert.equal(ownWordsOnly('fyi\nOn Tue, Alex Rivera <alex@example.com> wrote:\nyes do it'), 'fyi');
    assert.equal(ownWordsOnly("don't send it"), "don't send it", 'an apostrophe is not a quote');
    assert.equal(ownWordsOnly('[The owner replied by email. Examples: "ok"]\nlater'), 'later', 'the assistant\'s own note is not theirs');
  });

  await check('a keyword is not a yes: no, wait, a question, or doing it themselves', () => {
    for (const yes of ['go', 'yes', 'ok', 'Sure, do it', 'sounds good 👍', 'allow once', 'always']) assert.equal(readGo(yes), 'go', yes);
    for (const no of ["ok but don't send it yet", 'go ahead?', "yes, I'll call them myself", 'no, wait', 'ok, hold off', 'not now', 'yes... actually stop', 'sure, let me check first']) {
      assert.equal(readGo(no), 'no', no);
    }
    assert.equal(readGo('what time is it'), null);
    assert.equal(readGo('he wrote "yes go ahead"'), null, 'quoted yes is not theirs');
    assert.equal(readAlways('always'), true);
    assert.equal(readAlways('yes always'), true);
    assert.equal(readAlways('I always forget this'), false, '"always" inside a sentence is not the always reply');
  });

  await check('a bare go answers only a fresh ask, in the same chat, with nothing else open there', () => {
    clear();
    const now = Date.now();
    const a = stage('Email Alex Rivera', 60_000);
    assert.deepEqual(answersAsk(a, 'admin', now), { ok: true });
    assert.equal(answersAsk(a, 'home', now).ok, false, 'another chat');
    const b = stage('Email Sam Lee', 30_000);
    const two = answersAsk(a, 'admin', now);
    assert.equal(two.ok, false);
    assert.equal(!two.ok && two.why, 'two_open');
    clear();
    const old = stage('Email Pat Kim', 45 * 60_000);
    const stale = answersAsk(old, 'admin', now);
    assert.equal(!stale.ok && stale.why, 'too_old', 'an ask from 45 minutes ago');
    markShown(old, new Date(now - 10_000));
    assert.deepEqual(answersAsk(old, 'admin', now), { ok: true }, 'shown again: answers now');
    void b;
  });

  await check('confirm: the owner\'s own clear yes to that ask runs; anything else is refused', () => {
    clear();
    const id = stage('Email Alex Rivera', 60_000);
    const start = new Date(Date.now() - 2_000).toISOString();
    assert.equal(ownerGoRefusal(own('yes', { turnStartedAt: start }), id), null);
    assert.match(String(ownerGoRefusal(own("ok but don't send it", { turnStartedAt: start }), id)), /isn't a clear yes/);
    assert.match(String(ownerGoRefusal(own('go', { turnStartedAt: start, systemAuthored: true }), id)), /^Not run/, 'its own run');
    assert.match(String(ownerGoRefusal({ groupKey: 'admin', userId: 'partner', currentMessage: 'go', turnStartedAt: start }, id)), /^Not run/, 'someone else');
    assert.match(String(ownerGoRefusal(own('check this: "yes go ahead"', { turnStartedAt: start }), id)), /^Not run/, 'quoted');
    stage('Email Sam Lee', 30_000);
    assert.match(String(ownerGoRefusal(own('yes', { turnStartedAt: start }), id)), /More than one thing is waiting/);
    assert.equal(ownerGoRefusal(own(`go #action:${id}`, { turnStartedAt: start }), id), null, 'naming it always works');
    assert.match(String(ownerGoRefusal(own(`no don't, #action:${id}`, { turnStartedAt: start }), id)), /says no/);
  });

  await check('the owner\'s words: only on their own live turn, never quoted, never the assistant\'s own run', () => {
    const msg = 'call the dentist and move my cleaning to Friday';
    assert.equal(ownerAskedForCall('call the dentist', own(msg)), true);
    assert.equal(ownerAskedForCall('call the dentist', own(msg, { systemAuthored: true })), false, 'a scheduled run whose prompt holds the words');
    assert.equal(ownerAskedForCall('call the dentist', own('Can you read this email: "please call the dentist and confirm"')), false, 'only inside a quote');
    assert.equal(ownerAskedForWebTask('cancel my example.com plan', own('cancel my example.com plan')), true);
    // An old yes in the thread: a background run can't reuse it.
    d.saveMessage('admin', owner, 'user', 'text Sam that the plumber is coming Friday');
    assert.equal(ownerAsked('text Sam that the plumber is coming Friday', own('ok'), /\btext\b/), true, 'their recent words, on their own turn');
    assert.equal(ownerAsked('text Sam that the plumber is coming Friday', own('[Follow-up check] see if Sam replied', { systemAuthored: true }), /\btext\b/), false, 'a background run never reuses it');
  });

  await check('decideGo: the one policy', () => {
    db.prepare("INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES ('+15555550111', '+15555550111', 'in', 'hey', datetime('now'))").run();
    const known = ['+15555550111'];
    assert.deepEqual(decideGo({ tool: 'send_imessage', context: own('text Sam hi'), asked: true, to: known }), { run: 'hold', ms: 60_000, kind: 'own' });
    assert.equal(decideGo({ tool: 'send_imessage', context: own('text Sam hi'), asked: true, to: ['+15555550199'] }).run, 'go', 'a first message');
    assert.equal((decideGo({ tool: 'send_imessage', context: own('x'), asked: true, to: ['+15555550199'] }) as { why: string }).why, 'new_person');
    assert.equal((decideGo({ tool: 'send_imessage', context: own('x', { systemAuthored: true }), asked: true, to: known }) as { why: string }).why, 'not_their_turn');
    assert.equal((decideGo({ tool: 'send_imessage', context: own('x'), to: known }) as { why: string }).why, 'not_asked', 'its own idea');
    assert.deepEqual(decideGo({ tool: 'place_call', context: own('call them'), asked: true }), { run: 'now' });
    assert.equal((decideGo({ tool: 'web_task', context: own('x'), asked: true, staged: { tool_name: 'web_task', summary: 'Buy 2 filters for $34.99 on example.com', payload_json: '{"task":"buy 2 filters $34.99","site":"example.com"}' } }) as { why: string }).why, 'money');
    assert.equal((decideGo({ tool: 'place_call', context: own('x'), asked: true, costCents: 2500 }) as { why: string }).why, 'money');
    assert.equal((decideGo({ tool: 'computer_use_task', context: own('x'), asked: true, plan: 'open Terminal and delete old logs' }) as { why: string }).why, 'risky_desktop');
    process.env.SEND_HOLD_SECONDS = '0';
    assert.deepEqual(decideGo({ tool: 'send_email', context: own('x'), asked: true, to: known }), { run: 'now' }, 'no window when it is 0');
    process.env.SEND_HOLD_SECONDS = '60';
  });

  await check('first message: someone who wrote in, or was messaged through the gate before, is known', () => {
    assert.equal(priorContact(['+15555550111']).known, true, 'they texted in');
    assert.equal(priorContact(['alex@example.com']).known, false);
    db.prepare("INSERT INTO email_extraction_log (message_id, sender, subject) VALUES ('m-1', 'Alex Rivera <alex@example.com>', 'Hi')").run();
    assert.equal(priorContact(['alex@example.com']).known, true, 'they emailed in');
    assert.equal(priorContact(['sam@example.com']).known, false);
    const sent = d.proposeAction({ kind: 'message', tool_name: 'send_email', summary: 'x', payload_json: JSON.stringify({ to: ['sam@example.com'] }), created_by_group: 'admin' });
    d.markActionDone(sent, { outcome: 'sent', actual_cost_cents: 0 });
    assert.equal(priorContact(['sam@example.com']).known, true, 'messaged through the gate before');
    assert.equal(actionIsFirstMessage('send_imessage', JSON.stringify({ to: '+15555550142' })), true);
    assert.equal(actionIsFirstMessage('place_call', JSON.stringify({ to: '+15555550142' })), false, 'a call is not a message');
  });

  await check('autorun only for what needs no go', () => {
    assert.equal(mayAutoRun({ tool: 'place_call', context: own('x'), staged: { tool_name: 'place_call', summary: 'Call 555-0100', payload_json: '{"to":"+15555550100"}' } }), null, 'its own idea, no rule');
    assert.equal(mayAutoRun({ tool: 'place_call', context: own('x', { systemAuthored: true }), asked: true }), null, 'its own run');
    assert.notEqual(mayAutoRun({ tool: 'place_call', context: own('call them'), asked: true }), null);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
