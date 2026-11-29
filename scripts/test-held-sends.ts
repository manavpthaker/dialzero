// Held sends (src/held-sends.ts, lib/hold-length.ts): a text or email the owner asked for, or said go to, waits its
// undo window; "undo" inside it stops it (nothing sent), after it says too late; a restart sends what was due and
// drops what wasn't; a stop on the list or ACTIONS_ENABLED=false during the window stops it. Isolated DB, stub senders.
//   npm run test:held-sends
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-held-sends-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
process.env.SEND_HOLD_SECONDS = '1';

await import('../src/tools/index.js');
const { default: db, ...d } = await import('../src/db.js');
const { getOwner } = await import('../src/config.js');
const held = await import('../src/held-sends.js');
const { holdFor, isFirstMessageTo } = await import('../src/lib/hold-length.js');
const sendNow = await import('../src/tools/send-now.js');
const { actionTools } = await import('../src/tools/actions.js');

const sent: string[] = [];
sendNow.setSendNowSenders({
  imessage: async (a) => { sent.push(String(JSON.parse(a.payload_json).text)); return { outcome: 'sent', actual_cost_cents: 0 }; },
  email: async (a) => { sent.push(String(JSON.parse(a.payload_json).subject)); return { outcome: 'sent', actual_cost_cents: 0 }; },
});
// Every held send ends in this stub (the real executors would text someone).
held.setHeldRunner(async (a) => { const p = JSON.parse(a.payload_json); sent.push(String(p.text ?? p.subject)); return { outcome: 'sent', actual_cost_cents: 0 }; });
const notes: string[] = [];
held.setHeldNotify(async (_s, text) => { notes.push(text); });

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const owner = getOwner().id;
const handler = sendNow.sendNowTools[0].handler;
const confirm = actionTools.find((t) => t.definition.name === 'confirm_action')!.handler;
const cancel = actionTools.find((t) => t.definition.name === 'cancel_action')!.handler;
db.prepare("INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES ('+15555550111', '+15555550111', 'in', 'hi', datetime('now'))").run();
d.upsertPerson({ name: 'Sam Lee', phones: ['555-555-0111'] });
const ask = (text: string) => ({ groupKey: 'admin', userId: owner, currentMessage: `text Sam Lee ${text}` });

try {
  await check('the hold table: every message the same window, money never sends, a reply is never a first message', () => {
    assert.equal(holdFor('own').ms, 1000);
    assert.equal(holdFor('rule').notify, true, 'under a rule the code texts the owner itself');
    assert.equal(holdFor('money').sends, false);
    assert.equal(isFirstMessageTo({ isReply: true, recipientHasWritten: false }), false);
    assert.equal(isFirstMessageTo({ isReply: false, recipientHasWritten: false }), true);
  });

  await check('the owner\'s ask holds first, then sends; the line says "reply undo"', async () => {
    const out = String(await handler({ owner_request: 'text Sam Lee running late', channel: 'imessage', person: 'Sam Lee', text: 'Running late!' }, ask('running late')));
    assert.match(out, /^Sending to Sam Lee in 1s \[action #\d+\]/);
    assert.match(out, /Reply undo to stop it/);
    const id = Number(out.match(/#(\d+)\]/)![1]);
    assert.equal(d.getAction(id)!.status, 'held');
    assert.equal(sent.length, 0, 'nothing sent inside the window');
    assert.equal(held.listHeld().length, 1);
    await wait(1400);
    assert.deepEqual(sent, ['Running late!']);
    assert.equal(d.getAction(id)!.status, 'done');
    assert.equal(held.getHeld(id)!.status, 'sent');
  });

  await check('undo inside the window stops the send: nothing goes, the row is cancelled', async () => {
    const out = String(await handler({ owner_request: 'text Sam Lee the game moved', channel: 'imessage', person: 'Sam Lee', text: 'Game moved to 5' }, ask('the game moved')));
    const id = Number(out.match(/#(\d+)\]/)![1]);
    assert.equal(held.undoFromText('what time is it'), null, 'not an undo');
    const line = held.undoFromText('undo');
    assert.match(String(line), /^Undone\. Nothing was sent \(to Sam Lee\)\./);
    await wait(1400);
    assert.ok(!sent.includes('Game moved to 5'), 'it never went');
    assert.equal(d.getAction(id)!.status, 'cancelled');
    assert.equal(held.getHeld(id)!.status, 'undone');
    assert.equal(held.undoFromText('undo'), null, 'nothing left to undo');
  });

  await check('undo after the window: too late, and it says so', async () => {
    const out = String(await handler({ owner_request: 'text Sam Lee see you there', channel: 'imessage', person: 'Sam Lee', text: 'See you there' }, ask('see you there')));
    const id = Number(out.match(/#(\d+)\]/)![1]);
    await wait(1400);
    assert.equal(held.undoHeld(id).ok, false);
    assert.match(held.undoHeld(id).line, /already went/);
    assert.match(String(await cancel({ id }, ask('undo'))), /not pending|already went/);
  });

  await check('cancel_action undoes a held send', async () => {
    const out = String(await handler({ owner_request: 'text Sam Lee bring chairs', channel: 'imessage', person: 'Sam Lee', text: 'Bring chairs' }, ask('bring chairs')));
    const id = Number(out.match(/#(\d+)\]/)![1]);
    assert.match(String(await cancel({ id }, ask('wait'))), /undone before it went/);
    await wait(1400);
    assert.ok(!sent.includes('Bring chairs'));
  });

  await check('a go on a proposal holds the message too', async () => {
    const id = d.proposeAction({ kind: 'message', tool_name: 'send_imessage', summary: 'Text Sam Lee: "Dinner at 7?"', payload_json: JSON.stringify({ to: '+15555550111', text: 'Dinner at 7?', name: 'Sam Lee' }), created_by_group: 'admin' });
    db.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    held.setHeldNotify(async (_s, text) => { notes.push(text); });
    const out = String(await confirm({ id }, { groupKey: 'admin', userId: owner, currentMessage: 'yes', turnStartedAt: new Date(Date.now() - 1000).toISOString() }));
    assert.match(out, /^Sending to Sam Lee in 1s/);
    assert.equal(d.getAction(id)!.status, 'held');
    assert.equal(held.undoFromText("don't send it"), `Undone. Nothing was sent (to Sam Lee).`);
  });

  await check('a stop on the list or ACTIONS_ENABLED=false during the window stops it', async () => {
    const out = String(await handler({ owner_request: 'text Sam Lee on my way', channel: 'imessage', person: 'Sam Lee', text: 'On my way' }, ask('on my way')));
    const id = Number(out.match(/#(\d+)\]/)![1]);
    d.markActionStopped(id, 'the owner stopped it');
    await wait(1400);
    assert.ok(!sent.includes('On my way'), 'a stopped held send never goes');
    const out2 = String(await handler({ owner_request: 'text Sam Lee five minutes', channel: 'imessage', person: 'Sam Lee', text: 'Five minutes' }, ask('five minutes')));
    const id2 = Number(out2.match(/#(\d+)\]/)![1]);
    process.env.ACTIONS_ENABLED = 'false';
    await wait(1400);
    process.env.ACTIONS_ENABLED = 'true';
    assert.ok(!sent.includes('Five minutes'));
    assert.equal(d.getAction(id2)!.status, 'failed');
    assert.match(notes.at(-1)!, /^Didn't send/);
  });

  await check('after a restart: due soon goes, long past is dropped and the owner is told', async () => {
    const mk = (text: string, sendAtAgo: number) => {
      const id = d.proposeAction({ kind: 'message', tool_name: 'send_imessage', summary: `Text Sam Lee: "${text}"`, payload_json: JSON.stringify({ to: '+15555550111', text }), created_by_group: 'admin' });
      db.prepare("UPDATE actions SET status = 'held' WHERE id = ?").run(id);
      db.prepare("INSERT INTO held_actions (action_id, send_at_ms, label, status) VALUES (?, ?, 'Sending to Sam Lee', 'held')").run(id, Date.now() - sendAtAgo);
      return id;
    };
    const soon = mk('Due now', 10_000);
    const late = mk('Long ago', 30 * 60_000);
    const before = notes.length;
    assert.equal(await held.sweepHeld(), 1);
    await wait(300);
    assert.equal(d.getAction(late)!.status, 'failed');
    assert.match(notes.slice(before).join('\n'), /I restarted before it went/);
    assert.equal(held.getHeld(soon)!.status, 'sent');
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
