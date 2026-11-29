// Offer to book (src/offer-to-book.ts, src/lib/bookable.ts, src/lib/book-windows.ts, src/provider-evidence.ts):
// which tasks are appointments, who to book with from the owner's contacts and history, the windows picked off a
// fixture calendar, one offer (never twice), and "book it" staging a real proposal that only the owner's own go runs.
// The calendar and the web lookup are stubs; nothing dials or books. Isolated DB, fixed date (weekday-independent).
//   npm run test:offer-to-book
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-offer-book-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
process.env.OFFER_TO_BOOK = 'on';
for (const k of ['DAY_PLAN_WORK_HOURS', 'HOME_AREA_CODES', 'HOME_STATE', 'PHONE_OWNER_NUMBERS', 'GO_REPLY_MINUTES', 'OFFER_TO_BOOK_PARK_DAYS']) delete process.env[k];

await import('../src/tools/index.js');
const { default: db, createTask, getTaskById, getJob, getAction, createErrand, updateErrand, addErrandEvent, logIMessage } = await import('../src/db.js');
const { detectBookable, isBookableTask, workHours } = await import('../src/lib/bookable.js');
const { openSlots, pickSlots, slotLabel, visitWindow, localAt } = await import('../src/lib/book-windows.js');
const { parseProviderWords, nearHome } = await import('../src/lib/provider-words.js');
const { parseBookingMessage, medianGapDays } = await import('../src/lib/booking-evidence.js');
const pe = await import('../src/provider-evidence.js');
const o = await import('../src/offer-to-book.js');
const { answerItem, openItems } = await import('../src/jobs.js');
const { ownerGoRefusal } = await import('../src/tools/actions.js');
const { getOwner } = await import('../src/config.js');
const forget = await import('../src/memory/forget.js');

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log(`PASS  ${name}`); }

// Friday 2026-11-06, 2:00 PM Eastern (UTC-5).
const FRI_2PM = Date.parse('2026-11-06T19:00:00Z');
let now = FRI_2PM;
const at = (ymd: string, hhmm: string) => localAt(ymd, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));
const iso = (ms: number) => new Date(ms).toISOString();
// A weekend: practice Saturday morning, lunch Sunday afternoon, a work call on Monday.
const EVENTS = [
  { title: 'Soccer practice', start: iso(at('2026-11-07', '09:00')), end: iso(at('2026-11-07', '12:30')), allDay: false },
  { title: 'Lunch with Alex Rivera', start: iso(at('2026-11-08', '13:00')), end: iso(at('2026-11-08', '17:00')), allDay: false },
  { title: 'Team standup', start: iso(at('2026-11-09', '09:30')), end: iso(at('2026-11-09', '09:45')), allDay: false },
];
let calendarOk = true;
let webNumber: string | null = null;
const lookups: string[] = [];
o.setOfferDeps({
  now: () => now,
  events: async () => ({ events: calendarOk ? EVENTS : [], ok: calendarOk }),
  findNumber: async (name, town) => { lookups.push(`${name}|${town ?? ''}`); return webNumber; },
});
pe.setEvidenceDeps({ now: () => now, searchEmail: async () => [] });

// Contacts: a shop, a person at the shop, a person whose last name is a kind word, an unassigned 999 number.
const person = (name: string, company: string | null, phones: string[], last: string | null = null) => {
  const id = Number(db.prepare('INSERT INTO people (name, company, last_contact) VALUES (?, ?, ?)').run(name, company, last).lastInsertRowid);
  for (const p of phones) db.prepare('INSERT INTO person_phones (phone, person_id) VALUES (?, ?)').run(p, id);
  return id;
};
person('Example Barbershop', null, ['2125552001']);
person('Sam', 'Example Barber', ['2125552002'], '2026-10-20 17:50:07');
person('Pat Barber', 'Northside', ['2125552003']);
person("Corner Barbershop", null, ['9995552004']);
person('Example Dental Arts', null, ['2125552005']);
person('Riley', 'Barber', ['2125552006']);
// Far from home: a barber at an address in another state.
person('Faraway Barbershop', null, ['2125552007']);
db.prepare(`INSERT INTO facts (subject, predicate, object, source) VALUES ('faraway barbershop', 'registered for', 'Haircut at Faraway Barbershop on 2019-03-02 @ 100 Pine St, Portland, OR 97201', 'test')`).run();
db.prepare(`INSERT INTO facts (subject, predicate, object, source) VALUES ('owner', 'home_address', '12 Main St, Springfield, NY 10001', 'test')`).run();

const task = (title: string, extra: Record<string, unknown> = {}) => createTask({ title, group_id: 'admin', assignee: 'owner', sync_to_google: false, ...extra } as Parameters<typeof createTask>[0]);
const ownTurn = (msg: string) => ({ groupKey: 'admin', userId: getOwner().id, currentMessage: msg, turnStartedAt: new Date(Date.now() + 5_000).toISOString() });

try {
  await check('appointments are found in plain titles; other jobs about a place are not', () => {
    const kind = (t: string) => { const b = detectBookable(t); return b ? `${b.kind}${b.alreadyBooked ? ' (booked)' : ''}` : null; };
    assert.equal(kind('Get a haircut'), 'haircut');
    assert.equal(kind('Book a haircut for the kids'), 'haircut');
    assert.equal(kind('Schedule a teeth cleaning at the dentist'), 'dentist');
    assert.equal(kind('Get flu shots for the family'), 'vaccine');
    assert.equal(kind('Attend scheduled flu shots'), 'vaccine (booked)');
    assert.equal(kind('Oil change for the car'), 'car');
    assert.equal(kind('Make a dinner reservation for Saturday'), 'restaurant');
    assert.equal(kind('Get a quote from a roofer for the chimney'), 'contractor');
    assert.equal(kind('Ask the chimney contractor whether they can reduce the quote'), null);
    assert.equal(kind('Submit the vaccine record to the school'), null);
    assert.equal(kind('Work: book time with Alex to talk through the roadmap'), null);
    assert.equal(kind('Pay the dentist bill'), null);
    assert.equal(kind('Call the dentist'), null, 'a call about something');
    assert.equal(kind('Call the dentist to book a cleaning'), 'dentist');
    assert.equal(kind('Book a hotel in Boston'), null);
    assert.ok(isBookableTask('Get a haircut'));
    assert.ok(!isBookableTask('Attend scheduled flu shots'));
    assert.deepEqual(workHours({ DAY_PLAN_WORK_HOURS: '8:30-16' }), { start: 510, end: 960 });
    assert.equal(workHours({ DAY_PLAN_WORK_HOURS: 'none' }), null);
  });

  await check('who: Sam at Example Barber, on the shop line (their own cell is a person\'s phone)', () => {
    const b = detectBookable('Get a haircut')!;
    const ps = o.findProviders(b);
    assert.equal(ps[0].display, 'Sam at Example Barber');
    assert.equal(ps[0].callName, 'Example Barbershop');
    assert.equal(ps[0].callPhone, '+12125552001');
    assert.equal(ps[0].person, 'Sam');
    assert.equal(ps[0].personal, false);
    assert.ok(!ps.some((p) => p.callName.includes('Corner')), 'no unassigned 999 numbers');
    assert.ok(!ps.some((p) => p.display.startsWith('Pat Barber')), 'a person called Barber');
    assert.ok(!ps.some((p) => p.callName === 'Faraway Barbershop'), 'an address in another state than home');
    assert.ok(ps.findIndex((p) => p.display === 'Riley') > 0, 'a bare "Barber" company ranks below');
    assert.equal(o.callableNumber('999-149-9299'), null);
    assert.equal(o.callableNumber('212-555-0123'), null, 'fictional 555-01xx');
    assert.equal(o.callableNumber('202-555-0100'), null);
  });

  await check('who: a place called for this before beats a contact', () => {
    const e = createErrand({ action_id: null, goal: 'Book a cleaning at the dentist', deadline: null, envelope_json: JSON.stringify({ goal: 'Book a cleaning at the dentist', targets: [{ name: 'Smile Dental Group', phone: '+12125552010' }] }) });
    updateErrand(e, { status: 'done' });
    const ps = o.findProviders(detectBookable('Dentist appointment')!);
    assert.equal(ps[0].callName, 'Smile Dental Group');
    assert.equal(ps[0].why, 'called them for this before');
    assert.ok(ps.some((p) => p.callName === 'Example Dental Arts'));
    db.prepare('DELETE FROM errands WHERE id = ?').run(e);
  });

  await check('when: open weekend windows around the calendar, from tomorrow, each on its own day', () => {
    const b = detectBookable('Get a haircut')!;
    const all = openSlots(b, EVENTS, FRI_2PM);
    const two = pickSlots(all);
    assert.deepEqual(two.map(slotLabel), ['Sat 1:00–3:30 PM', 'Sun 9:30 AM–12:00 PM']);
    for (const s of all) {
      assert.ok(s.startMs >= at('2026-11-07', '00:00'), 'never today');
      for (const e of EVENTS) assert.ok(s.endMs <= Date.parse(e.start) || s.startMs >= Date.parse(e.end!), `${slotLabel(s)} overlaps ${e.title}`);
    }
    // Weekdays: only after the default 9-5 work hours.
    assert.ok(all.filter((s) => /^(Mon|Tue|Wed|Thu|Fri)/.test(slotLabel(s))).every((s) => /^\w+ 5:30–7:30 PM$/.test(slotLabel(s))));
    assert.equal(visitWindow(b, two[0]), 'Sat Nov 7, starting between 1:15 PM and 2:30 PM');
    const away = pickSlots(openSlots(b, [...EVENTS, { title: 'Trip to the lake', start: '2026-11-07', end: '2026-11-08', allDay: true }], FRI_2PM));
    assert.ok(!away.some((s) => slotLabel(s).startsWith('Sat')), 'a day away is skipped');
  });

  const haircut = task('Get a haircut', { due_date: '2026-11-07' });
  const flu = task('Attend scheduled flu shots');
  const chimney = task('Ask the chimney contractor whether they can reduce the quote');
  let jobId = 0;

  await check('one offer, as a job waiting on the owner, in plain words; a second sweep asks nothing new', async () => {
    const out = await o.sweepOffers();
    assert.deepEqual(out.offered, [haircut]);
    jobId = o.offerRow(haircut)!.job_id!;
    const job = getJob(jobId)!;
    assert.equal(job.status, 'waiting_on_you');
    assert.equal(job.title, 'Book a haircut with Sam at Example Barber?');
    assert.equal(job.ask, "Sat 1:00–3:30 PM or Sun 9:30 AM–12:00 PM. I'd call Example Barbershop (212-555-2001) and ask for Sam for a time in those windows, nothing paid. Reply book it, another time, someone else, or I'll do it.");
    assert.equal(o.offerRow(flu)?.state, 'skip');
    assert.equal(o.offerRow(chimney)?.state, 'skip');
    assert.deepEqual((await o.sweepOffers()).offered, []);
    assert.equal(openItems().filter((i) => i.key === `job:${jobId}` && i.status === 'waiting_on_you').length, 1, 'it shows in the check-in and "what are you working on?"');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM actions").get() && (db.prepare("SELECT COUNT(*) AS n FROM actions").get() as { n: number }).n, 0, 'no proposal yet');
  });

  await check('another time offers other open windows; picking one comes back to the same offer', async () => {
    const said = await answerItem('haircut', 'another time');
    assert.match(said, /Open then: /);
    const job = getJob(jobId)!;
    assert.equal(job.title, 'When works for a haircut?');
    assert.ok(!/Sat 1:00–3:30 PM/.test(job.ask!), 'not the ones already offered');
    const first = job.ask!.replace(/^Open then: /, '').split(', ')[0];
    await answerItem('haircut', first);
    const back = getJob(jobId)!;
    assert.equal(back.title, 'Book a haircut with Sam at Example Barber?');
    assert.ok(back.ask!.startsWith(`${first}.`));
    assert.match(back.ask!, /that window/);
  });

  let actionId = 0;
  await check('book it stages ONE real errand proposal; nothing dials, and only the owner\'s own go can run it', async () => {
    const said = await answerItem('haircut', 'book it');
    assert.match(said, /Go\?/);
    actionId = Number(said.match(/action id (\d+)/)![1]);
    const a = getAction(actionId)!;
    assert.equal(a.status, 'proposed');
    assert.equal(a.tool_name, 'errand');
    const p = JSON.parse(a.payload_json) as Record<string, unknown>;
    assert.match(String(p.goal), /^Book a haircut for .+ with Sam at Example Barbershop$/);
    assert.deepEqual((p.targets as Array<{ name: string; phone: string }>).map((t) => [t.name, t.phone]), [['Example Barbershop', '+12125552001']]);
    assert.match(String(p.window), /starting between/);
    assert.match(String(p.share), /^Name for the booking: /);
    assert.match(JSON.stringify(p.notes), /another barber there if Sam isn't in/);
    assert.ok(!/\b(AI|assistant)\b/.test(JSON.stringify(p)), 'the call\'s own opener rules apply');
    assert.equal(getJob(jobId)!.status, 'done');
    assert.equal(o.offerRow(haircut)!.state, 'proposed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM errands').get() && (db.prepare('SELECT COUNT(*) AS n FROM errands').get() as { n: number }).n, 0, 'nothing started');
    // The go policy, unchanged: the assistant's own run is never a go; the owner's own yes after seeing it is.
    assert.ok(ownerGoRefusal({ groupKey: 'admin', systemAuthored: true, currentMessage: 'go' }, actionId));
    assert.equal(ownerGoRefusal(ownTurn('go'), actionId), null);
  });

  await check('after the go: the call books it and the task closes on the next sweep', async () => {
    db.prepare("UPDATE actions SET status = 'done' WHERE id = ?").run(actionId);
    const e = createErrand({ action_id: actionId, goal: 'Book a haircut', deadline: null, envelope_json: getAction(actionId)!.payload_json });
    await o.sweepOffers();
    assert.equal(o.offerRow(haircut)!.state, 'calling');
    addErrandEvent(e, 'booked', 'Haircut at Example Barbershop 2026-11-07 13:30; event abc');
    updateErrand(e, { status: 'done' });
    const out = await o.sweepOffers();
    assert.deepEqual(out.booked, [haircut]);
    const t = getTaskById(haircut)!;
    assert.equal(t.status, 'done');
    assert.match(t.notes ?? '', /Booked by phone: Haircut at Example Barbershop 2026-11-07 13:30\./);
  });

  await check('I\'ll do it: never asked again for that task', async () => {
    const dentist = task('Schedule a teeth cleaning at the dentist');
    await o.sweepOffers();
    const job = o.offerRow(dentist)!.job_id!;
    assert.match(await answerItem('teeth cleaning', "I'll do it"), /won't be offered again/);
    assert.equal(o.offerRow(dentist)!.state, 'declined');
    assert.equal(getJob(job)!.status, 'done');
    now = FRI_2PM + 9 * 86_400_000;
    await o.sweepOffers();
    assert.equal(o.offerRow(dentist)!.state, 'declined');
    now = FRI_2PM;
  });

  await check('unanswered: dropped quietly after the park days, never re-asked; nothing new in quiet hours', async () => {
    const vet = task('Make a vet appointment');
    await o.sweepOffers();
    const job = o.offerRow(vet)!.job_id!;
    now = FRI_2PM + 4 * 86_400_000;
    const out = await o.sweepOffers();
    assert.deepEqual(out.parked, [vet]);
    assert.equal(getJob(job)!.status, 'stopped');
    now = FRI_2PM + 12 * 86_400_000;
    await o.sweepOffers();
    assert.equal(o.offerRow(vet)!.state, 'parked');
    // 11 PM: a new appointment task waits for the morning.
    now = Date.parse('2026-11-07T04:00:00Z');
    const car = task('Oil change for the car');
    assert.deepEqual((await o.sweepOffers()).offered, []);
    assert.equal(o.offerRow(car), undefined);
    now = FRI_2PM;
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(car);
  });

  await check('someone else: a name typed in their words is read for the place, the town and "my regular"', async () => {
    const p = parseProviderWords('Example Barbershop in springfield. This is where I have been going for 4 years');
    assert.deepEqual(p, { name: 'Example Barbershop', town: 'Springfield', regular: true });
    assert.deepEqual(parseProviderWords('book it with Sam at Example Cuts'), { name: 'Example Cuts', person: 'Sam', regular: false });
    assert.equal(parseProviderWords('212-555-2001')?.digits, '2125552001');
    const cut = task('Get a haircut');
    await o.sweepOffers();
    await answerItem('haircut', 'someone else');
    assert.equal(o.offerRow(cut)!.step, 'who');
    await answerItem('haircut', 'Exmaple Barbershop. This is where ive been going for years');
    const r = o.offerRow(cut)!;
    assert.equal(JSON.parse(r.provider_json!).callName, 'Example Barbershop', 'typo allowed');
    const fact = db.prepare("SELECT object FROM facts WHERE predicate = 'haircut_place' AND active = 1").get() as { object: string };
    assert.match(fact.object, /^Example Barbershop \(212-555-2001\)\. Regular place for a haircut\./);
    await answerItem('haircut', "I'll do it");
  });

  await check('a place not in contacts: "find their number" looks it up; nothing near home → said plainly', async () => {
    const salon = task('Get a manicure');
    await o.sweepOffers();
    await answerItem('manicure', 'someone else');
    await answerItem('manicure', 'Polished Nails Studio');
    assert.match(getJob(o.offerRow(salon)!.job_id!)!.ask!, /isn't in your contacts/);
    webNumber = null;
    assert.match(await answerItem('manicure', 'find their number'), /no number turned up/);
    webNumber = '212-555-2020';
    await answerItem('manicure', 'find their number');
    const p = JSON.parse(o.offerRow(salon)!.provider_json!);
    assert.equal(p.callPhone, '+12125552020');
    assert.equal(p.why, 'found online');
    assert.deepEqual(lookups, ['Polished Nails Studio|', 'Polished Nails Studio|']);
    await answerItem('manicure', "I'll do it");
  });

  await check('a person\'s own phone: book it needs "they\'re OK with a call"', async () => {
    db.prepare('DELETE FROM person_phones WHERE phone = ?').run('2125552001');
    db.prepare("UPDATE facts SET active = 0 WHERE predicate = 'haircut_place'").run();
    db.prepare('DELETE FROM errands').run(); // the call history would name the shop again
    const cut = task('Get a haircut today');
    await o.sweepOffers();
    const r = o.offerRow(cut)!;
    const p = JSON.parse(r.provider_json!);
    assert.equal(p.personal, true);
    assert.match(getJob(r.job_id!)!.ask!, /own phone, so only if they're OK/);
    assert.match(await answerItem('haircut', 'book it'), /own phone/);
    assert.equal(o.offerRow(cut)!.state, 'offered');
    const said = await answerItem('haircut', "book it, they're OK with a call");
    const a = getAction(Number(said.match(/action id (\d+)/)![1]))!;
    assert.equal(JSON.parse(a.payload_json).targets[0].phone, '+12125552002');
    db.prepare("UPDATE actions SET status = 'cancelled' WHERE id = ?").run(a.id);
    await o.sweepOffers();
    assert.equal(o.offerRow(cut)!.state, 'declined', 'a no to the go is the owner\'s answer');
    db.prepare('INSERT INTO person_phones (phone, person_id) VALUES (?, (SELECT id FROM people WHERE name = ?))').run('2125552001', 'Example Barbershop');
  });

  await check('booking texts: the provider and link are learned (never from a group, a family-scoped row or a contact)', async () => {
    assert.equal(parseBookingMessage('Your verification code is 123456 - theCut', now), null);
    const v = parseBookingMessage('Reminder: You have an appointment with Jordan Lee on Tue, 10/13/26 at 3:00 PM. Manage: book.thecut.co/JordanLee', now)!;
    assert.equal(v.provider, 'Jordan Lee');
    assert.equal(v.link, 'https://book.thecut.co/JordanLee');
    assert.equal(v.kind, 'haircut');
    assert.equal(medianGapDays([0, 28, 56].map((d) => d * 86_400_000)), 28);
    const log = (text: string, ts: string, over: { chat?: string; scope?: string } = {}) => logIMessage({ rowid_src: Math.floor(Math.random() * 1e9), chat_id: over.chat ?? '+15555550199', chat_name: null, sender: '+15555550199', direction: 'in', text, ts, ...(over.scope ? { privacyScope: 'family' as const } : {}) });
    for (const [i, d] of ['2026-09-08', '2026-10-06', '2026-11-03'].entries()) log(`Reminder: You have an appointment with Jordan Lee on ${d.slice(5).replace('-', '/')}/26 at 3:00 PM. book.thecut.co/JordanLee (${i})`, `${d}T12:00:00Z`);
    log('Your appointment with Family Barber is confirmed for 11/2/26 at 1:00 PM via thecut', '2026-10-30T12:00:00Z', { scope: 'family' });
    log('Your appointment with Group Barber is confirmed for 11/2/26 at 1:00 PM via thecut', '2026-10-30T12:00:00Z', { chat: 'chat123456' });
    assert.equal(pe.scanMessages(), 3);
    const l = pe.latestProvider('haircut', now)!;
    assert.equal(l.provider, 'Jordan Lee');
    assert.equal(l.count, 3);
    const b = detectBookable('Get a haircut')!;
    const top = o.findProviders(b)[0];
    assert.equal(top.display, 'Jordan Lee');
    assert.equal(top.bookUrl, 'https://book.thecut.co/JordanLee');
    assert.equal(o.offerTitle(b, top), 'Book a haircut with Jordan on theCut?');
    // Due by rhythm: 28-day gaps, last visit Nov 3 → due from Dec 1.
    assert.equal(pe.dueFor('haircut', now), null);
    assert.ok(pe.dueFor('haircut', Date.parse('2026-12-03T17:00:00Z')));
  });

  await check('online: book it stages a web booking on the provider\'s page, inside the windows, name only', async () => {
    const cut = task('Get a haircut soon');
    await o.sweepOffers();
    const r = o.offerRow(cut)!;
    assert.match(getJob(r.job_id!)!.ask!, /I'd book it on theCut in those windows, nothing paid\./);
    const said = await answerItem('haircut', 'yes');
    const a = getAction(Number(said.match(/action id (\d+)/)![1]))!;
    assert.equal(a.tool_name, 'web_booking');
    const p = JSON.parse(a.payload_json);
    assert.equal(p.where, 'https://book.thecut.co/JordanLee');
    assert.match(p.when, /starting between/);
    assert.match(p.share, /^Name: /);
    db.prepare("UPDATE actions SET status = 'done', outcome = 'Booked Jordan Lee, Sat Nov 7 at 1:30 PM' WHERE id = ?").run(a.id);
    const out = await o.sweepOffers();
    assert.ok(out.booked.includes(cut));
    assert.match(getTaskById(cut)!.notes ?? '', /Booked online: Booked Jordan Lee, Sat Nov 7 at 1:30 PM\./);
  });

  await check('the owner asks ("book my dentist"): the same core, one proposal for their go', async () => {
    const said = await o.bookOnAsk({ what: 'teeth cleaning', when: 'Saturday morning' });
    assert.match(said, /Go\?/);
    const a = getAction(Number(said.match(/action id (\d+)/)![1]))!;
    assert.equal(a.status, 'proposed');
    assert.equal(JSON.parse(a.payload_json).window, 'Saturday morning');
    assert.match(await o.bookOnAsk({ what: 'knitting class' }), /Not a kind of appointment/);
  });

  await check('near home: area codes only when set; an address in another state is out', () => {
    assert.ok(nearHome('+13055550142'), 'no area codes set: no check');
    assert.ok(!nearHome('+13055550142', { areaCodes: ['212'] }));
    assert.ok(nearHome('+18005550142', { areaCodes: ['212'] }), 'toll-free passes');
    assert.ok(!nearHome('+12125550142', { address: '1 Elm St, Austin, TX 78701', homeState: 'NY' }));
  });

  await check('forget: visits and an offer\'s who and when go', () => {
    const plan = forget.forgetPlan({ phrase: 'Jordan Lee' });
    assert.match(forget.forgetCounts(plan), /booking entr/);
    const done = forget.applyForget(plan);
    assert.ok(done.bookings >= 4);
    assert.equal(pe.latestProvider('haircut', now), null);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM book_offers WHERE instr(COALESCE(provider_json, ''), 'Jordan') > 0").get() as { n: number }).n, 0);
  });

  await check('off by default; the sweep never starts without OFFER_TO_BOOK=on', () => {
    assert.equal(o.offerMode({}), 'off');
    assert.equal(o.offerMode({ OFFER_TO_BOOK: 'on' }), 'on');
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
process.exit(0);
