// Where and how long (src/task-fit.ts) and how the fitted day uses it: errands and home jobs in daytime off, watch
// items and meetings kept off, "with Sam Tuesday" on Tuesday, calls at lunch; the model pass is off by default,
// capped per day, and cached per title. Fixed dates, stub calendar, stub model.
//   npm run test:day-fit-context
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-day-fit-ctx-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
for (const k of Object.keys(process.env)) if (k.startsWith('DAY_PLAN_') || k.startsWith('TASK_FIT_')) delete process.env[k];
const db = await import('../src/db.js');
const f = await import('../src/day-fit.js');
const tf = await import('../src/task-fit.js');
const { localAt } = await import('../src/lib/day-clock.js');
const { setDayEvents } = await import('../src/day-events.js');
type FitTask = import('../src/day-fit.js').FitTask;

// Tuesday 2026-11-10, 9:00 AM local.
const TUE_9 = Date.parse('2026-11-10T14:00:00Z');
const local = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' });
const hourOf = (ms: number) => Number(new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
const fitOf = (title: string, isWork = false) => tf.ruleFit(title, isWork, '2026-11-09');
const task = (key: string, title: string, area: FitTask['area'] = 'other', due = '2026-11-10'): FitTask => {
  const fit = fitOf(title, area === 'work');
  return { key, title, area, minutes: Math.max(10, fit.minutes ?? tf.wordsMinutes(title)), setting: fit.setting, ...(fit.with ? { with: fit.with } : {}), ...(fit.onDay ? { onDay: fit.onDay } : {}), dueDay: due, dueMs: localAt(due, 24 * 60) };
};
const plan = (tasks: FitTask[]) => f.planDays({ nowMs: TUE_9, days: 7, kept: [], events: [], tasks });
const startOf = (out: ReturnType<typeof plan>, key: string) => out.placements.find((p) => p.key === key)?.startMs;

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log(`PASS  ${name}`); }

try {
  await check('a haircut is an errand: lunch or a day off, an hour, never an evening slot', () => {
    assert.deepEqual(fitOf('Get a haircut'), { setting: 'errand', minutes: 60, from: 'rules' });
    const t = startOf(plan([task('task:1', 'Get a haircut')]), 'task:1')!;
    assert.ok(/^S(at|un)/.test(local(t)) && hourOf(t) < 17, `daytime on a day off, got ${local(t)}`);
  });

  await check('a hands-on house job waits for daytime on a day off', () => {
    assert.equal(fitOf('Repair the garage door').setting, 'home');
    const t = startOf(plan([task('task:2', 'Repair the garage door')]), 'task:2')!;
    assert.ok(/^S(at|un)/.test(local(t)) && hourOf(t) < 17, `daytime on a day off, got ${local(t)}`);
  });

  await check('"check Sam sent the slides" is the assistant watching, not the owner\'s time', () => {
    assert.equal(fitOf('Check Sam sent the slides').setting, 'watch');
    const out = plan([task('task:3', 'Check Sam sent the slides')]);
    assert.equal(startOf(out, 'task:3'), undefined);
    assert.match(out.off[0].reason!, /watching/);
  });

  await check('an in-person planning meeting is an event, not a task; acting on a meeting is a task', () => {
    assert.equal(fitOf('In-person planning meeting').setting, 'event');
    assert.equal(fitOf('Prepare for the in-person planning meeting').setting, 'desk');
    assert.equal(tf.notReallyEvent('Book a follow-up meeting with the clinic'), true);
  });

  await check('"with Sam in person Thu" goes on Thursday; with no day it stays off with a reason', () => {
    const fit = fitOf('Spend time with Sam in person Thu');
    assert.equal(fit.setting, 'together');
    assert.equal(fit.with, 'Sam');
    assert.equal(fit.onDay, '2026-11-12');
    const t = startOf(plan([task('task:4', 'Spend time with Sam in person Thu')]), 'task:4')!;
    assert.match(local(t), /^Thu/);
    const off = plan([task('task:5', 'Catch up with Alex in person')]);
    assert.match(off.off[0].reason!, /with Alex/);
  });

  await check('a one-page sketch for work is an hour of work time', () => {
    const t = task('task:6', 'Work: write a one-page sketch of the plan', 'work');
    assert.equal(t.setting, 'work');
    assert.equal(t.minutes, 60);
    const s = startOf(plan([t]), 'task:6')!;
    assert.ok(hourOf(s) >= 9 && hourOf(s) < 17);
  });

  await check('a quick text is a phone thing and can go in work hours; a call to an office lands at lunch', () => {
    assert.equal(fitOf('Text Sam the pickup details').setting, 'phone');
    const out = plan([task('task:7', 'Text Sam the pickup details'), task('task:8', 'Call the billing office about the refund')]);
    assert.equal(hourOf(startOf(out, 'task:7')!), 9);
    assert.equal(local(startOf(out, 'task:8')!), 'Tue 12:00 PM');
  });

  await check('a call with no lunch or Saturday free says why', () => {
    const t = task('task:9', 'Call the clinic');
    const out = f.planDays({ nowMs: TUE_9, days: 2, kept: [], events: [], hours: { ...f.DEFAULT_HOURS, lunch: null }, tasks: [t] });
    assert.match(out.unplaced[0].reason!, /business hours/);
  });

  await check('the model pass is off by default; on, it is cached per title and read again when the title changes', async () => {
    let calls = 0;
    tf.setFitDeps({ complete: async (_s, prompt) => { calls++; const id = Number(/^(\d+)\./.exec(prompt)![1]); return JSON.stringify({ tasks: [{ id, setting: 'desk', minutes: 90, with: null, day: null }] }); } });
    tf.clearFits();
    assert.equal(tf.fitModelOn(), false);
    assert.equal(await tf.refineFits([{ id: 41, title: 'Redo the pricing page', created: '2026-11-09', isWork: false }]), 0, 'off: no call');
    assert.equal(calls, 0);
    assert.equal(await tf.refineFits([{ id: 41, title: 'Redo the pricing page', created: '2026-11-09', isWork: false }], { force: true }), 1);
    assert.equal(await tf.refineFits([{ id: 41, title: 'Redo the pricing page', created: '2026-11-09', isWork: false }], { force: true }), 0, 'cached');
    assert.equal(await tf.refineFits([{ id: 41, title: 'Redo the pricing page and the FAQ', created: '2026-11-09', isWork: false }], { force: true }), 1, 'title changed');
    assert.equal(calls, 2);
    assert.deepEqual(tf.cachedFits().get(41)?.fit, { setting: 'desk', minutes: 90, from: 'model' });
  });

  await check('the model pass stops at TASK_FIT_DAILY_CALLS a day', async () => {
    let calls = 0;
    tf.setFitDeps({ complete: async () => { calls++; return '{"tasks":[]}'; } });
    tf.clearFits();
    process.env.TASK_FIT_DAILY_CALLS = '1';
    const many = Array.from({ length: 60 }, (_, i) => ({ id: 100 + i, title: `Task number ${i}`, created: '2026-11-09', isWork: false }));
    await tf.refineFits(many, { force: true });
    // Two calls already counted today above, so the cap of 1 stops it at once.
    assert.equal(calls, 0, 'over the cap: no call');
    process.env.TASK_FIT_DAILY_CALLS = '10';
    await tf.refineFits(many, { force: true });
    assert.equal(calls, 3, '60 tasks: three calls of 25');
    delete process.env.TASK_FIT_DAILY_CALLS;
    tf.setFitDeps(null);
  });

  await check('schedule(): a saved read wins over the rules, and kept-off items come back with reasons', async () => {
    setDayEvents(async () => ({ ok: true, events: [] }));
    tf.clearFits();
    const a = db.createTask({ title: 'Look over the pilot questions', group_id: 'work', sync_to_google: false, due_date: '2026-11-10' });
    const b = db.createTask({ title: 'Work: check Sam sent the vendor spreadsheet', group_id: 'work', sync_to_google: false, due_date: '2026-11-10' });
    db.default.prepare(`INSERT INTO task_fit (task_id, title, setting, minutes) VALUES (?, ?, 'work', 45)`).run(a, 'Look over the pilot questions');
    const s = await f.schedule(7, TUE_9);
    const item = s.days[0].items.find((i) => i.key === `task:${a}`);
    assert.equal(item?.minutes, 45);
    assert.equal(item?.why, 'Work · work hours · 45 min');
    assert.ok(s.off.some((m) => m.key === `task:${b}` && /watching/.test(m.reason ?? '')));
    assert.ok(!s.days[0].didntFit.some((m) => m.key === `task:${b}`), 'a watch item never counts against the day');
    setDayEvents(null);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
