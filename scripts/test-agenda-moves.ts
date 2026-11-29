// Moves on the day by text (src/agenda-moves.ts, src/tools/day-plan.ts): what kind of row a task is, later with a
// date (and "still want it?" on the third), not for me on an event, and moves only on the owner's own message.
// Dates are computed from now, so it runs the same on any weekday.
//   npm run test:agenda-moves
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-agenda-moves-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
for (const k of Object.keys(process.env)) if (k.startsWith('DAY_PLAN_') || k.startsWith('TASK_FIT_')) delete process.env[k];
const db = await import('../src/db.js');
const am = await import('../src/agenda-moves.js');
const { localAt, addDays, ymdOf, dowOf, partsAt } = await import('../src/lib/day-clock.js');
const { setDayEvents } = await import('../src/day-events.js');
const { dayPlanTools } = await import('../src/tools/day-plan.js');
const tool = (name: string) => dayPlanTools.find((t) => t.definition.name === name)!;
const OWNER = { groupKey: 'admin', userId: 'owner' };
const SYSTEM = { groupKey: 'admin', userId: 'owner', systemAuthored: true };

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }

try {
  await check('fill: one rule for forms, sign-ups, "confirm you\'re joining", RSVPs and enrollments', () => {
    for (const t of ['Fill the field trip form', 'Sign up for the 5k', "Confirm you're joining the trip", 'RSVP to the party', 'Re-enroll in the plan', 'Home: enroll in autopay']) assert.equal(am.taskKind({ title: t }), 'fill', t);
    assert.equal(am.taskKind({ title: 'Buy a birthday gift' }), 'task');
  });

  await check('waiting: "check X sent/shared…" names who; "check whether…" is still the owner\'s own', () => {
    assert.equal(am.waitingFromTitle('check Sam sent the slides'), 'Sam');
    assert.equal(am.waitingFromTitle("Work: check Jordan's team shared the budget"), 'Jordan');
    assert.equal(am.waitingFromTitle('check the report came around'), 'them');
    assert.equal(am.waitingFromTitle('check whether the store is open'), null);
    assert.equal(am.taskKind({ title: 'check Sam sent the slides' }), 'waiting');
    assert.equal(am.taskKind({ title: 'Plan the menu', assignee: 'Morgan' }), 'waiting');
    assert.equal(am.waitingWho({ title: 'Plan the menu', assignee: 'Morgan' }), 'Morgan');
  });

  await check('later takes a word or a day: tonight, tomorrow, weekend, nextweek, a date; nonsense is refused', () => {
    const now = Date.now();
    const today = ymdOf(now);
    assert.equal(am.laterUntil('tomorrow', now), localAt(addDays(today, 1), 8 * 60));
    assert.ok(am.laterUntil('tonight', now)! >= now);
    const wk = am.laterUntil('weekend', now)!;
    assert.ok([6, 0].includes(partsAt(wk).dow), 'a weekend day');
    const nw = am.laterUntil('next week', now)!;
    assert.equal(partsAt(nw).dow, 1, 'a Monday');
    assert.ok(nw > now && nw - now <= 8 * 86_400_000);
    const day = addDays(today, 10);
    assert.equal(am.laterUntil(day, now), localAt(day, 8 * 60));
    assert.equal(am.laterUntil('2020-01-01', now), null, 'a day in the past');
    assert.equal(am.laterUntil('someday', now), null);
    assert.ok([0, 1, 2, 3, 4, 5, 6].includes(dowOf(today)));
  });

  await check('move_task later: snoozes (due date unchanged); the third later asks whether it\'s still wanted', async () => {
    const id = db.createTask({ title: 'Renew the library card', group_id: 'admin', sync_to_google: false, due_date: addDays(ymdOf(Date.now()), 1) });
    const r1 = String(await tool('move_task').handler({ task_id: id, action: 'later', later: 'tomorrow' }, OWNER));
    assert.match(r1, /^Renew the library card: later, /);
    assert.doesNotMatch(r1, /Still want it/);
    const t = db.getTaskById(id)!;
    assert.ok(t.snoozed_until, 'snoozed');
    assert.equal(t.due_date, addDays(ymdOf(Date.now()), 1), 'due date unchanged');
    await tool('move_task').handler({ task_id: id, action: 'later', later: 'weekend' }, OWNER);
    const r3 = String(await tool('move_task').handler({ task_id: id, action: 'later', later: 'nextweek' }, OWNER));
    assert.match(r3, /Still want it, or drop it\?/);
    assert.match(String(await tool('move_task').handler({ task_id: id, action: 'later', later: 'someday' }, OWNER)), /Later when\?/);
  });

  await check('moves only on the owner\'s own message: the assistant\'s own runs and other people are refused', async () => {
    const id = db.createTask({ title: 'Call the plumber', group_id: 'admin', sync_to_google: false, due_date: ymdOf(Date.now()) });
    for (const ctx of [SYSTEM, { groupKey: 'admin', userId: 'someone-else' }, undefined]) {
      assert.match(String(await tool('move_task').handler({ task_id: id, action: 'later', later: 'tomorrow' }, ctx as never)), /Only the owner/);
      assert.match(String(await tool('not_for_me').handler({ title: 'standup' }, ctx as never)), /Only the owner/);
    }
    assert.equal(db.getTaskById(id)!.snoozed_until, null);
  });

  await check('not_for_me: finds the event by its words, hides that date from the plan, never changes the calendar; show again undoes', async () => {
    process.env.GOOGLE_CALENDAR_REFRESH_TOKEN = '';
    const today = ymdOf(Date.now());
    const start = new Date(localAt(addDays(today, 2), 10 * 60)).toISOString();
    const end = new Date(localAt(addDays(today, 2), 11 * 60)).toISOString();
    const events = [{ title: 'Company all-hands', start, end, allDay: false, id: 'allhands-1' }, { title: 'Dentist', start: end, allDay: false }];
    let calls = 0;
    setDayEvents(async () => { calls++; return { ok: true, events }; });
    const r = String(await tool('not_for_me').handler({ title: 'all hands' }, OWNER));
    assert.match(r, /^Hidden: "Company all-hands" .*It stays on your calendar/);
    assert.equal(am.splitHidden(events).hidden.length, 1);
    const plan = await import('../src/day-fit.js');
    const s = await plan.schedule(7);
    assert.ok(s.days.some((d) => d.hidden?.some((h) => h.title === 'Company all-hands')), 'counted as hidden on its day');
    assert.ok(!s.days.some((d) => d.items.some((i) => i.title === 'Company all-hands')), 'off the timeline');
    assert.match(String(await tool('not_for_me').handler({ title: 'all hands', mode: 'show_again' }, OWNER)), /back on your plan/);
    assert.equal(am.splitHidden(events).hidden.length, 0);
    assert.match(String(await tool('not_for_me').handler({ title: 'board dinner' }, OWNER)), /No event like/);
    assert.ok(calls >= 3);
    setDayEvents(async () => ({ ok: false, events: [] }));
    assert.match(String(await tool('not_for_me').handler({ title: 'all hands' }, OWNER)), /calendar didn't load/);
    setDayEvents(null);
  });

  await check('plan_my_day: the plan as text, and replan only on the owner\'s own message', async () => {
    setDayEvents(async () => ({ ok: true, events: [] }));
    const id = db.createTask({ title: 'Write the trip packing list', group_id: 'admin', sync_to_google: false, due_date: addDays(ymdOf(Date.now()), 3) });
    const txt = String(await tool('plan_my_day').handler({ days: 7 }, OWNER));
    assert.match(txt, /^Today \(/);
    assert.match(txt, new RegExp(`Write the trip packing list \\[task #${id}\\]`));
    assert.match(String(await tool('plan_my_day').handler({ replan: true }, SYSTEM)), /Only the owner/);
    assert.match(String(await tool('plan_my_day').handler({ replan: true }, OWNER)), /^Replanned\./);
    setDayEvents(null);
  });

  await check('forget covers the day plan: a task\'s cached sizing, a hidden event\'s title, a doubled appointment', async () => {
    const F = await import('../src/memory/forget.js');
    const cf = await import('../src/clash-fix.js');
    db.default.prepare(`INSERT INTO task_fit (task_id, title, setting, minutes) VALUES (901, 'Plan the surprise for Jordan', 'desk', 30)`).run();
    am.hideEvent({ title: 'Jordan birthday lunch', start: '2026-12-01T17:00:00Z' }, false);
    cf.hideCopy('Jordan dentist', '2026-12-02T15:00:00Z');
    const plan = F.forgetPlan({ phrase: 'Jordan' });
    assert.equal(plan.planKeys?.length, 3);
    assert.match(F.forgetCounts(plan), /3 day-plan entries/);
    const done = F.applyForget(plan);
    assert.equal(done.plan, 3);
    assert.equal((db.default.prepare(`SELECT COUNT(*) AS n FROM task_fit WHERE title LIKE '%Jordan%'`).get() as { n: number }).n, 0);
    assert.equal((db.default.prepare(`SELECT COUNT(*) AS n FROM agenda_hides WHERE title LIKE '%Jordan%'`).get() as { n: number }).n, 0);
    assert.doesNotMatch(db.getMemory('day-plan', 'clash-copies') ?? '', /Jordan/);
    assert.equal(F.forgetPlan({ phrase: 'Jordan' }).planKeys?.length, 0);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
