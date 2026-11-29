// The fitted day (src/day-fit.ts): dedupe, overlapping events, work hours from settings, overflow to the next open
// time, a stable plan, the saved placements behind move_task, and the plan as text. Isolated DB, stub calendar.
// Fixed dates (a Friday in November), so it runs the same on any weekday.
//   npm run test:day-fit
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-day-fit-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
for (const k of Object.keys(process.env)) if (k.startsWith('DAY_PLAN_') || k.startsWith('TASK_FIT_')) delete process.env[k];
const db = await import('../src/db.js');
const f = await import('../src/day-fit.js');
const { localAt } = await import('../src/lib/day-clock.js');
const { setDayEvents } = await import('../src/day-events.js');
type FitTask = import('../src/day-fit.js').FitTask;

// Friday 2026-11-06, 9:00 AM local (America/New_York, UTC-5 then).
const FRI_9 = Date.parse('2026-11-06T14:00:00Z');
const at = (ymd: string, hhmm: string) => localAt(ymd, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const ev = (title: string, start: string, end?: string, allDay = false) => ({ title, start, end, allDay });
const local = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' });
const task = (key: string, minutes: number, area: FitTask['area'], due?: string, extra: Partial<FitTask> = {}): FitTask =>
  ({ key, title: key, minutes, area, ...(due ? { dueDay: due, dueMs: localAt(due, 24 * 60) } : {}), ...extra });

// The older checks are about events, overflow and stability, so they run without the lunch break.
const NOLUNCH = { ...f.DEFAULT_HOURS, lunch: null };
let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log(`PASS  ${name}`); }

try {
  await check('the same game on two calendars is one event; different things at the same time stay two', () => {
    const out = f.dedupeEvents([
      ev('Example City FC vs. Riverside United', '2026-11-07T21:00:00Z', '2026-11-07T23:00:00Z'),
      ev('Riverside United at Example City FC', '2026-11-07T21:00:00Z', '2026-11-07T23:00:00Z'),
      ev('Dentist', '2026-11-07T21:00:00Z', '2026-11-07T22:00:00Z'),
      ev('Team standup', '2026-11-06T15:00:00Z', '2026-11-06T15:15:00Z'),
      ev('Team standup', '2026-11-09T15:00:00Z', '2026-11-09T15:15:00Z'),
    ]);
    assert.deepEqual(out.map((e) => e.title), ['Example City FC vs. Riverside United', 'Dentist', 'Team standup', 'Team standup']);
    assert.ok(!f.sameEvent(ev('Budget sync', '2026-11-06T15:00:00Z'), ev('Design sync', '2026-11-06T15:00:00Z')));
  });

  await check('overlapping events block their whole span plus 10 minutes either side', () => {
    const out = f.planDays({ nowMs: FRI_9, days: 1, kept: [], hours: NOLUNCH, events: [
      ev('Quarterly review', '2026-11-06T15:00:00Z', '2026-11-06T16:00:00Z'),   // 10–11
      ev('Design sync', '2026-11-06T15:30:00Z', '2026-11-06T16:30:00Z'),        // 10:30–11:30
    ], tasks: [task('task:1', 30, 'work', '2026-11-06'), task('task:2', 45, 'work', '2026-11-06')] });
    const p = Object.fromEntries(out.placements.map((x) => [x.key, x.startMs]));
    assert.equal(p['task:1'], at('2026-11-06', '09:00'));
    assert.equal(p['task:2'], at('2026-11-06', '11:40'), 'not 9:30: it would run into the 10:00 buffer');
    const d = out.days[0];
    assert.deepEqual(d.items.map((i) => i.kind), ['task', 'free', 'event', 'event', 'task', 'free', 'free']);
    const free = d.items.filter((i) => i.kind === 'free').map((i) => `${local(i.start)}-${local(i.end)}`);
    assert.equal(free[0], 'Fri 9:30 AM-Fri 10:00 AM');
    assert.equal(free.length, 3, 'the 10 minutes after the sync are too short to show');
    assert.equal(free[1], 'Fri 12:25 PM-Fri 5:00 PM');
  });

  await check('work hours: work on work days only, personal in the evening, nothing outside the windows', () => {
    const out = f.planDays({ nowMs: FRI_9, days: 4, kept: [], hours: NOLUNCH, events: [], tasks: [
      task('task:home', 30, 'other', '2026-11-06'),
      task('task:bill', 10, 'money', '2026-11-06'),
      task('task:big', 150, 'other', '2026-11-06'),
      task('task:work', 60, 'work', '2026-11-09'),
    ] });
    const p = Object.fromEntries(out.placements.map((x) => [x.key, x]));
    assert.equal(p['task:home'].startMs, at('2026-11-06', '19:30'), 'a personal task waits for the evening');
    assert.equal(p['task:bill'].startMs, at('2026-11-06', '09:00'), 'a quick bill can go in work hours');
    assert.equal(p['task:work'].startMs, at('2026-11-06', '09:10'), 'work is placed as soon as there is work time');
    // Two and a half hours doesn't fit an evening (7:30–9:30); Saturday morning (9:30–12) does.
    assert.equal(p['task:big'].startMs, at('2026-11-07', '09:30'));
    for (const x of out.placements) { const h = new Date(x.endMs).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }); assert.ok(h <= '21:30', `ends by 9:30 PM (${h})`); }
    // No work on the weekend, even when Friday is full.
    const full = f.planDays({ nowMs: Date.parse('2026-11-06T22:30:00Z'), days: 4, kept: [], hours: NOLUNCH, events: [], tasks: [task('task:a', 60, 'work', '2026-11-06'), task('task:b', 60, 'work', '2026-11-06')] });
    const fp = Object.fromEntries(full.placements.map((x) => [x.key, x.startMs]));
    assert.equal(fp['task:a'], at('2026-11-09', '09:00'), 'Friday 5:30 PM: past work, so Monday');
    assert.equal(fp['task:b'], at('2026-11-09', '10:00'));
  });

  await check('settings: work hours, days, lunch and blocks come from DAY_PLAN_*; none means no work block', () => {
    const h = f.hoursFromEnv({ DAY_PLAN_WORK_HOURS: '8:30-16:00', DAY_PLAN_WORK_DAYS: 'mon,tue,thu', DAY_PLAN_LUNCH: 'none', DAY_PLAN_EVENING: '20:00-22:00', DAY_PLAN_WEEKEND: '10:00-12:00', DAY_PLAN_BUFFER_MIN: '15' });
    assert.equal(h.workStart, 8 * 60 + 30);
    assert.equal(h.workEnd(1), 16 * 60);
    assert.equal(h.workEnd(3), null, 'Wednesday is not a work day');
    assert.equal(h.lunch, null);
    assert.deepEqual(h.evening, [20 * 60, 22 * 60]);
    assert.deepEqual(h.weekend, [[600, 720]]);
    assert.equal(h.buffer, 15);
    const none = f.hoursFromEnv({ DAY_PLAN_WORK_HOURS: 'none' });
    assert.equal(f.hasWork(none), false);
    assert.equal(none.workEnd(2), null, 'every day is personal time');
    const def = f.hoursFromEnv({});
    assert.equal(def.workEnd(5), 17 * 60);
    assert.equal(def.workEnd(6), null);
    assert.deepEqual(def.lunch, [12 * 60, 13 * 60]);
  });

  await check('settings: calls go at lunch or Saturday daytime, errands at lunch or a day off, home jobs only in daytime off', () => {
    const out = f.planDays({ nowMs: FRI_9, days: 3, kept: [], events: [], tasks: [
      task('task:call', 15, 'other', '2026-11-06', { setting: 'call' }),
      task('task:errand', 30, 'other', '2026-11-06', { setting: 'errand' }),
      task('task:home', 90, 'other', '2026-11-06', { setting: 'home' }),
      task('task:watch', 10, 'other', '2026-11-06', { setting: 'watch' }),
      task('task:with', 60, 'other', '2026-11-06', { setting: 'together', with: 'Sam' }),
    ] });
    const p = Object.fromEntries(out.placements.map((x) => [x.key, x.startMs]));
    assert.equal(p['task:call'], at('2026-11-06', '12:00'), 'a call at lunch');
    assert.equal(p['task:errand'], at('2026-11-06', '12:15'), 'a short errand at lunch');
    assert.equal(p['task:home'], at('2026-11-07', '09:30'), 'hands-on job on Saturday morning');
    assert.deepEqual(out.off.map((m) => m.key).sort(), ['task:watch', 'task:with'], 'watch items and "with Sam" with no day stay off');
    assert.match(out.off.find((m) => m.key === 'task:watch')!.reason!, /watching/);
  });

  await check('overflow: overdue rolls to the next open time and is not "over"; due today with no room is', () => {
    const tasks = [
      ...Array.from({ length: 10 }, (_, i) => task(`task:old${i}`, 60, 'work', '2026-10-20')),
      task('task:today', 60, 'work', '2026-11-06'),
    ];
    const out = f.planDays({ nowMs: FRI_9, days: 7, kept: [], hours: NOLUNCH, events: [], tasks });
    const d = out.days[0];
    // Friday has 8 work hours: the 8 oldest fit, the rest roll to Monday.
    assert.equal(d.items.filter((i) => i.kind === 'task').length, 8);
    assert.equal(d.didntFit.length, 3);
    assert.ok(d.didntFit.every((m) => m.placedAt && m.placedAt.startsWith('2026-11-09')), 'they roll to Monday');
    assert.equal(d.load.overMin, 0, 'what is due today alone has room: old overdue never makes the day "over"');
    assert.match(d.load.line, /^8 h open\. 3 won't fit today; they move to the next open time\.$/);
    const lots = f.planDays({ nowMs: FRI_9, days: 2, kept: [], hours: NOLUNCH, events: [], tasks: Array.from({ length: 12 }, (_, i) => task(`task:x${i}`, 60, 'work', '2026-11-06')) });
    assert.equal(lots.unplaced.length, 4, 'more than the horizon holds: listed as unplaced, not lost');
    assert.equal(lots.days[0].load.overMin, 240);
    for (const day of lots.days) assert.doesNotMatch(day.load.line, /of tasks|Over by/, 'guessed lengths are never summed into a headline');
  });

  await check('the plan holds still between reads; a missed slot is placed again; urgent goes first; locked never moves', () => {
    const tasks = [task('task:1', 30, 'work', '2026-11-10'), task('task:2', 30, 'work', '2026-11-11')];
    const one = f.planDays({ nowMs: FRI_9, days: 7, kept: [], hours: NOLUNCH, events: [], tasks });
    const later = Date.parse('2026-11-06T14:20:00Z');
    const two = f.planDays({ nowMs: later, days: 7, kept: one.placements, hours: NOLUNCH, events: [], tasks });
    const s1 = Object.fromEntries(one.placements.map((x) => [x.key, x.startMs])), s2 = Object.fromEntries(two.placements.map((x) => [x.key, x.startMs]));
    assert.equal(s2['task:1'], s1['task:1'], 'under way at 9:20: left alone');
    assert.equal(s2['task:2'], s1['task:2']);
    const missed = f.planDays({ nowMs: Date.parse('2026-11-06T15:00:00Z'), days: 7, kept: one.placements, hours: NOLUNCH, events: [], tasks });
    assert.equal(Object.fromEntries(missed.placements.map((x) => [x.key, x.startMs]))['task:1'], at('2026-11-06', '10:00'), 'missed at 9: placed again from now');
    const urgent = f.planDays({ nowMs: FRI_9, days: 7, kept: one.placements, hours: NOLUNCH, events: [], tasks: [...tasks, task('task:u', 30, 'work', undefined, { needsYou: true })] });
    assert.equal(Object.fromEntries(urgent.placements.map((x) => [x.key, x.startMs]))['task:u'], at('2026-11-06', '09:00'), 'urgent bumps the unlocked plan');
    const locked = f.planDays({ nowMs: FRI_9, days: 7, kept: one.placements.map((x) => ({ ...x, locked: true })), events: [], tasks: [...tasks, task('task:u', 30, 'work', undefined, { needsYou: true })] });
    assert.equal(Object.fromEntries(locked.placements.map((x) => [x.key, x.startMs]))['task:1'], s1['task:1'], 'locked never moves');
  });

  await check('schedule(): saved, deduped; fit, move, lock, off the schedule, replan', async () => {
    process.env.DAY_PLAN_LUNCH = 'none';
    setDayEvents(async () => ({ ok: true, events: [
      ev('Example City FC vs. Riverside United', '2026-11-06T21:00:00Z', '2026-11-06T22:00:00Z'),
      ev('Riverside United at Example City FC', '2026-11-06T21:00:00Z', '2026-11-06T22:00:00Z'),
      ev('Neighborhood cleanup', '2026-11-07', undefined, true),
    ] }));
    const a = db.createTask({ title: 'Review the launch plan', group_id: 'work', sync_to_google: false, due_date: '2026-11-06', duration_minutes: 45 });
    const b = db.createTask({ title: 'Pay the electric bill', group_id: 'admin', sync_to_google: false, due_date: '2026-11-04' });
    const c = db.createTask({ title: 'Plan the birthday party', group_id: 'admin', sync_to_google: false, due_date: '2026-11-08' });
    db.createTask({ title: 'Someday: tidy the garage', group_id: 'admin', sync_to_google: false });
    const s = await f.schedule(7, FRI_9);
    assert.equal(s.days.length, 7);
    assert.equal(s.days[0].items.filter((i) => i.kind === 'event').length, 1, 'the game shows once');
    assert.deepEqual(s.days[1].allDay.map((x) => x.title), ['Neighborhood cleanup']);
    assert.equal(s.placements.length, 3, 'the undated, unflagged one stays off');
    const p = Object.fromEntries(s.placements.map((x) => [x.key, x.startMs]));
    assert.equal(p[`task:${b}`], at('2026-11-06', '09:00'), 'overdue bill first');
    assert.equal(p[`task:${a}`], at('2026-11-06', '09:10'));
    assert.equal(p[`task:${c}`], at('2026-11-06', '19:30'));
    assert.deepEqual((await f.schedule(7, FRI_9 + 5 * 60_000)).placements.map((x) => x.startMs), s.placements.map((x) => x.startMs), 'the same read twice gives the same plan');

    const text = f.planText(s, 2, FRI_9);
    assert.match(text, /^Today \(Fri, Nov 6\): /);
    assert.match(text, /9:00 AM Pay the electric bill \[task #\d+\] · On your phone · work hours · 10 min · late/);
    assert.match(text, /4:00 PM–5:00 PM Example City FC vs\. Riverside United/);
    assert.match(text, /Tomorrow \(Sat, Nov 7\): /);
    assert.match(text, /All day: Neighborhood cleanup/);

    const m = await f.moveTask(`task:${c}`, '2026-11-07T19:30:00Z', FRI_9);
    assert.match(m.line, /Locked there/);
    assert.equal((await f.schedule(7, FRI_9)).placements.find((x) => x.key === `task:${c}`)?.startMs, Date.parse('2026-11-07T19:30:00Z'));
    const tm = await f.moveTask(`task:${a}`, 'tomorrow', FRI_9);
    assert.equal(tm.start, new Date(at('2026-11-09', '09:00')).toISOString(), 'a work task "tomorrow" on a Friday lands Monday');
    const fit = await f.fitTask(`task:${a}`, FRI_9);
    assert.equal(fit.start, new Date(at('2026-11-06', '09:00')).toISOString(), 'fit puts it in the very next open window');
    assert.equal((await f.lockTask(`task:${a}`, true, FRI_9)).locked, true);
    await f.replan(FRI_9 + 30 * 60_000);
    const after = await f.schedule(7, FRI_9 + 30 * 60_000);
    assert.equal(after.placements.find((x) => x.key === `task:${a}`)?.startMs, at('2026-11-06', '09:00'), 'replan leaves locked ones');
    assert.equal(after.placements.find((x) => x.key === `task:${b}`)?.startMs, at('2026-11-06', '09:45'), 'replan places the rest from now, after the locked one');
    assert.match((await f.moveTask(`task:${b}`, 'none', FRI_9)).line, /Off the schedule/);
    const s3 = await f.schedule(7, FRI_9);
    assert.ok(!s3.placements.some((x) => x.key === `task:${b}`));
    assert.ok(!s3.days[0].didntFit.some((x) => x.key === `task:${b}`), 'off the schedule is not "didn\'t fit"');
    await f.fitTask(`task:${b}`, FRI_9);
    assert.ok((await f.schedule(7, FRI_9)).placements.some((x) => x.key === `task:${b}`), 'fit brings it back');
    const block = await f.focusBlock(`task:${c}`, 25, FRI_9);
    assert.match(block.line, /^25 minutes on Plan the birthday party: /);
    await assert.rejects(f.fitTask('task:9999', FRI_9), /not_open/);
    delete process.env.DAY_PLAN_LUNCH;
  });

  await check('no work hours set: work tasks are just tasks, placed in personal time', async () => {
    f.clearSchedule();
    db.default.prepare(`UPDATE tasks SET status = 'done'`).run();
    process.env.DAY_PLAN_WORK_HOURS = 'none';
    setDayEvents(async () => ({ ok: true, events: [] }));
    const w = db.createTask({ title: 'Work: draft the report', group_id: 'work', sync_to_google: false, due_date: '2026-11-06', duration_minutes: 60 });
    const s = await f.schedule(7, FRI_9);
    assert.equal(s.placements.find((x) => x.key === `task:${w}`)?.startMs, at('2026-11-06', '09:30'), 'every day is personal time: the first block that holds it');
    delete process.env.DAY_PLAN_WORK_HOURS;
  });

  await check('the calendar not loading says so, and tasks still get placed', async () => {
    f.clearSchedule();
    setDayEvents(async () => ({ ok: false, events: [] }));
    const s = await f.schedule(3, FRI_9);
    assert.equal(s.calendarOk, false);
    assert.match(f.planText(s, 1, FRI_9), /calendar didn't load/);
    setDayEvents(null);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
