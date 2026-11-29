// More moves on a task by text (src/loop-moves.ts, src/tools/day-plan.ts): break into steps drafts first and adds
// nothing until the owner keeps some; merge folds one task into another; look-alikes by shared words.
// Stub model, isolated DB.
//   npm run test:loop-moves
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-loop-moves-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
const profile = join(tempRoot, 'profile.json');
writeFileSync(profile, JSON.stringify({ botName: 'Assistant', owner: { id: 'owner', name: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] }, members: [], people: [], groupsEnabled: ['admin'] }));
process.env.ASSISTANT_PROFILE_PATH = profile;
const db = await import('../src/db.js');
const lm = await import('../src/loop-moves.js');
const { dayPlanTools } = await import('../src/tools/day-plan.js');
const tool = (name: string) => dayPlanTools.find((t) => t.definition.name === name)!;
const OWNER = { groupKey: 'admin', userId: 'owner' };
const SYSTEM = { groupKey: 'admin', userId: 'owner', systemAuthored: true };

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }

try {
  await check('parseSteps: 3 to 5, no numbering or bullets, no repeats, nothing too long', () => {
    assert.deepEqual(lm.parseSteps('{"steps":["1. Pick a date.","- Book the room","Book the room","Send invites"]}'), ['Pick a date', 'Book the room', 'Send invites']);
    assert.deepEqual(lm.parseSteps('• one\n2) two\nthree'), ['one', 'two', 'three'], 'plain lines when it isn\'t JSON');
    assert.equal(lm.parseSteps(`{"steps":["${'x'.repeat(120)}","ok step"]}`).length, 1);
    assert.equal(lm.parseSteps('{"steps":["step a","step b","step c","step d","step e","step f"]}').length, 5);
  });

  await check('break into steps: the draft adds nothing; the owner\'s kept steps become their own tasks pointing back', async () => {
    const id = db.createTask({ title: 'Plan the team offsite for Sam', group_id: 'work', sync_to_google: false });
    let sys = '';
    lm.setStepModel(async (system) => { sys = system; return '{"steps":["Pick two dates","Book a room","Send the invite to Sam","Order lunch"]}'; });
    const before = (db.default.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
    const draft = String(await tool('break_into_steps').handler({ task_id: id }, OWNER));
    assert.match(draft, /^Draft steps \(nothing added yet; ask which to keep\):\n1\. Pick two dates\n2\. Book a room/);
    assert.match(sys, /The owner is Alex: never make them the one a step sends to/);
    assert.equal((db.default.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, before, 'nothing added by the draft');
    assert.match(String(await tool('break_into_steps').handler({ task_id: id, steps: ['Pick two dates'] }, SYSTEM)), /Only the owner/, 'the assistant\'s own run cannot add them');
    const added = String(await tool('break_into_steps').handler({ task_id: id, steps: ['Pick two dates', 'Send the invite to Sam'] }, OWNER));
    assert.equal(added, 'Added 2 tasks. Next: Pick two dates.');
    const steps = db.default.prepare("SELECT title, group_id, source, source_ref FROM tasks WHERE source = 'loop-steps' ORDER BY id").all() as Array<{ title: string; group_id: string; source: string; source_ref: string }>;
    assert.deepEqual(steps.map((s) => s.title), ['Pick two dates', 'Send the invite to Sam']);
    assert.ok(steps.every((s) => s.group_id === 'work' && s.source_ref === `task:${id}`));
    assert.match(db.getTaskById(id)!.notes ?? '', /^Steps \(\d\d-\d\d\): #\d+, #\d+$/);
    lm.setStepModel(async () => 'not json');
    assert.match(String(await tool('break_into_steps').handler({ task_id: id }, OWNER)), /didn't come out right/);
    lm.setStepModel(async () => { throw new Error('rate limited'); });
    assert.match(String(await tool('break_into_steps').handler({ task_id: id }, OWNER)), /Couldn't draft steps right now/);
    lm.setStepModel(null);
  });

  await check('merge: look-alikes by shared words first; merging closes one and notes it on the other', async () => {
    const a = db.createTask({ title: 'Renew the car registration online', group_id: 'admin', sync_to_google: false });
    const b = db.createTask({ title: 'Car registration renewal', group_id: 'admin', sync_to_google: false, notes: 'expires soon' });
    db.createTask({ title: 'Buy running shoes', group_id: 'admin', sync_to_google: false });
    const look = String(await tool('merge_tasks').handler({ from_task_id: b }, OWNER));
    assert.match(look, new RegExp(`^Looks like: #${a} Renew the car registration online\\. Ask which`));
    assert.doesNotMatch(look, /running shoes/);
    assert.match(String(await tool('merge_tasks').handler({ from_task_id: b, into_task_id: a }, SYSTEM)), /Only the owner/);
    assert.equal(String(await tool('merge_tasks').handler({ from_task_id: b, into_task_id: a }, OWNER)), 'Merged into Renew the car registration online.');
    assert.equal(db.getTaskById(b)!.status, 'cancelled');
    assert.match(db.getTaskById(a)!.notes ?? '', new RegExp(`Merged #${b}: Car registration renewal \\(expires soon\\)`));
    assert.match(String(await tool('merge_tasks').handler({ from_task_id: a, into_task_id: a }, OWNER)), /Can't merge into that one|isn't open/);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
