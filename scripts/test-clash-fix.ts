// Clashes come with their fix (src/clash-fix.ts) and what a day holds (src/day-shape.ts): which meeting moves, the
// first time it fits, who to ask (never the owner), a doubled appointment asked about instead of moved, lines staged
// for the check-in, the chat block, and plans heard for a day. Fixed dates, stub calendar.
//   npm run test:clash-fix
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-clash-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
const profile = join(tempRoot, 'profile.json');
writeFileSync(profile, JSON.stringify({ botName: 'Assistant', owner: { id: 'owner', name: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] }, members: [], people: [], groupsEnabled: ['admin'] }));
process.env.ASSISTANT_PROFILE_PATH = profile;
process.env.DAY_PLAN_CLASH_LINES = 'on';
const cf = await import('../src/clash-fix.js');
const sh = await import('../src/day-shape.js');
const am = await import('../src/agenda-moves.js');
type DayEvent = import('../src/day-events.js').DayEvent;

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const ev = (title: string, s: string, e: string, extra: Partial<DayEvent> = {}): DayEvent => ({ title, start: `2026-11-11T${s}:00-05:00`, end: `2026-11-11T${e}:00-05:00`, allDay: false, ...extra });
const WED: DayEvent[] = [
  ev('Weekly 1:1 with Jordan', '10:30', '11:00', { self: true, guests: ['Jordan'] }),
  ev('Discuss the next phase with Morgan', '11:00', '11:30', { guests: ['Morgan', 'Casey', 'Taylor', 'Riley'] }),
  ev('Alex Rivera + Sam Lee | Podcast planning call', '11:15', '11:35', { self: true }),
  ev('Hold for lunch', '12:00', '13:00'),
  ev('Team review', '14:00', '15:00'),
  ev('Vendor feature discussion', '14:30', '15:00'),
];
const NIGHT = Date.parse('2026-11-11T02:55:00Z'); // Tue 9:55 PM local

try {
  await check('the owner\'s own short call moves, not the big meeting it runs into; the note goes to the other person', () => {
    const f = cf.fixesFor(WED, '2026-11-11', NIGHT).find((x) => /Podcast/.test(x.move.title))!;
    assert.ok(f);
    assert.match(f.keep.title, /Morgan/);
    assert.equal(f.move.who, 'Sam', 'never the owner, even when their name is in the title');
    assert.equal(new Date(f.to!).toISOString(), '2026-11-11T16:35:00.000Z', '11:35, five minutes after the meeting ends');
    assert.match(f.ask, /Draft a short note to Sam asking to move it to 11:35 AM tomorrow/);
    assert.match(f.ask, /don't send it/);
  });

  await check('the later clash finds the next open time after the meeting it runs into; holds never clash', () => {
    const fixes = cf.fixesFor(WED, '2026-11-11', NIGHT);
    const f = fixes.find((x) => /Vendor/.test(x.move.title))!;
    assert.equal(new Date(f.to!).toISOString(), '2026-11-11T20:05:00.000Z', '3:05, after the review');
    assert.ok(!fixes.some((x) => /lunch/i.test(x.move.title + x.keep.title)), 'a lunch hold is not a clash');
    assert.equal(fixes.length, 2);
  });

  await check('who to ask: a guest, else a full name in a title that joins people; companies are not people', () => {
    assert.equal(cf.whoIn({ title: 'Planning', guests: ['alex@example.com', 'Jordan'] }), 'Jordan');
    assert.equal(cf.whoIn({ title: 'Alex Rivera + Sam Lee | Podcast planning call' }), 'Sam');
    assert.equal(cf.whoIn({ title: 'Discuss the next phase w/ Morgan' }), null);
    assert.equal(cf.whoIn({ title: 'Vendor feature discussion' }), null);
  });

  await check('no room left that day says so', () => {
    const day = [ev('Workshop', '08:00', '13:30'), ev('Quick call', '09:00', '09:30', { self: true }), ev('Planning review', '13:30', '17:59')];
    const f = cf.fixesFor(day, '2026-11-11', NIGHT)[0];
    assert.equal(f.to, null);
    assert.match(f.ask, /Find two other times this week/);
  });

  await check('a long background block (6 hours or more) and past clashes are never a clash', () => {
    const day = [ev('Conference', '08:00', '17:00'), ev('Call with Sam', '10:00', '10:30')];
    assert.equal(cf.fixesFor(day, '2026-11-11', NIGHT).length, 0);
    assert.equal(cf.fixesFor(WED, '2026-11-11', Date.parse('2026-11-11T21:00:00Z')).length, 0, 'after both started');
  });

  await check('the same appointment twice is a question, not a move; keep both stops asking; hide the copy takes it off', () => {
    const day = [ev('Dental appointment', '10:00', '11:00'), ev('Dentist', '10:00', '11:00')];
    const [f] = cf.fixesFor(day, '2026-11-11', NIGHT);
    assert.equal(f.dup, true);
    assert.equal(f.to, null);
    assert.match(f.line, /likely one appointment entered twice/);
    assert.match(cf.fixLine(f), /Same appointment twice\?/);
    cf.keepBoth(f.key);
    assert.equal(cf.fixesFor(day, '2026-11-11', NIGHT).length, 0);
    cf.hideCopy('Dentist', day[1].start);
    assert.deepEqual(cf.withoutHiddenCopies(day).map((e) => e.title), ['Dental appointment']);
    cf.showCopy('Dentist', day[1].start);
    assert.equal(cf.withoutHiddenCopies(day).length, 2);
  });

  await check('check-in lines: one per clash on that day, keyed so a rerun replaces it; the chat block offers the fix', async () => {
    cf.setClashEvents(async () => WED);
    const staged: Array<{ line: string; subject?: string }> = [];
    const fixes = await cf.stageClashLines('tomorrow', NIGHT, (_s, line, o) => staged.push({ line, subject: o.subject }));
    assert.equal(fixes.length, 2);
    assert.equal(staged.length, 2);
    assert.match(staged[0].line, /^📅 .+ overlaps .+\. Move .+ to \d/);
    assert.ok(staged.every((x) => x.subject?.startsWith('clash:clash:2026-11-11:')));
    assert.equal((await cf.stageClashLines('today', NIGHT, () => {})).length, 0, 'nothing today');
    await cf.upcomingFixes(NIGHT);
    const block = cf.clashFixBlock(NIGHT);
    assert.match(block, /Calendar clashes/);
    assert.match(block, /Podcast planning call at 11:15 AM tomorrow overlaps .*Offer: move it to 11:35 AM, asking Sam/);
    delete process.env.DAY_PLAN_CLASH_LINES;
    assert.match(cf.clashFixBlock(NIGHT), /Calendar clashes/, 'the chat block needs no switch');
    assert.equal((await cf.stageClashLines('tomorrow', NIGHT, () => { throw new Error('must not stage'); })).length, 0, 'check-in lines are off by default');
    process.env.DAY_PLAN_CLASH_LINES = 'on';
    cf.setClashEvents(null);
  });

  await check('"not for me" hides one date (or a whole series) from the plan; show again brings it back; the calendar is untouched', () => {
    const a = ev('All-hands', '09:00', '10:00', { id: 'series-1' });
    const b = { ...a, start: '2026-11-18T09:00:00-05:00', end: '2026-11-18T10:00:00-05:00' };
    am.hideEvent(a, false, NIGHT);
    let split = am.splitHidden([a, b], NIGHT);
    assert.deepEqual(split.hidden.map((e) => e.start), [a.start]);
    am.hideEvent(a, true, NIGHT);
    split = am.splitHidden([a, b], NIGHT);
    assert.equal(split.hidden.length, 2, 'every date of the series');
    am.unhideEvent(a, true);
    am.unhideEvent(a, false);
    assert.equal(am.splitHidden([a, b], NIGHT).hidden.length, 0);
    assert.equal(am.findEvent(WED, 'podcast call')?.title, 'Alex Rivera + Sam Lee | Podcast planning call');
    assert.equal(am.findEvent(WED, 'dinner'), null);
  });

  await check('plans heard (Omi "plan" facts) join the day only when they name it; a time in the words is kept', () => {
    sh.setHeardPlans((ymd) => [
      { subject: 'owner', object: `Coffee with Jordan at 9:30 am on ${ymd}`, source: 'omi' },
      { subject: 'owner', object: 'Pick up the cake on Nov 11th', source: 'omi' },
      { subject: 'owner', object: 'The photo shoot next Sunday', source: 'omi' },
    ].filter((p) => sh.namesDay(p.object, ymd)));
    const heard = sh.heardFor('2026-11-11', NIGHT);
    assert.equal(heard.length, 2, 'the undated plan is left out');
    assert.equal(new Date(heard[0].at).toISOString(), '2026-11-11T14:30:00.000Z');
    assert.match(heard[0].note, /^Coffee with Jordan at 9:30 am$/);
    assert.equal(heard[1].at, '', 'no time: none shown');
    assert.equal(sh.namesDay('Pick up the cake on Nov 11th', '2026-11-12'), false);
    sh.setHeardPlans(null);
  });

  await check('clash pairs: a starts first, b starts during it; same title twice is not a pair', () => {
    const pairs = sh.clashPairs([...WED, ev('Team review', '14:00', '15:00')], '2026-11-11');
    assert.equal(pairs.length, 2);
    assert.match(sh.clashNote(pairs[0]), /Podcast planning call at 11:15 AM is during Discuss the next phase with Morgan \(11:00 AM–11:30 AM\)/);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
