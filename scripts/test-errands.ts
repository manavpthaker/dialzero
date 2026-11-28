// Errand runner tests: isolated DB, phone deliberately unconfigured (nothing can
// dial), owner notifications captured instead of texted.
//   npm run test:errands
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-errands-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
// Empty (not unset) so a later dotenv load can't fill them in.
for (const k of ['PHONE_PUBLIC_URL', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_NUMBER', 'OPENAI_WEBHOOK_SECRET', 'OPENAI_PROJECT_ID']) process.env[k] = '';
process.env.USER_OWNER = '9085552100';
process.env.ERRAND_RETRY_GAP_MIN = '120';

const db = await import('../src/db.js');
const phone = await import('../src/phone.js');
const errands = await import('../src/errands.js');

assert.equal(phone.isPhoneConfigured(), false, 'phone must be unconfigured in tests');

const told: Array<{ id: number; kind: string; text: string }> = [];
errands.setErrandNotifier(async (row, kind, text) => { told.push({ id: row.id, kind, text }); });

// Calendar writes are captured, never sent to Google.
const booked: Array<Record<string, unknown>> = [];
let calendarFails = false;
errands.setErrandCalendar(async (b) => {
  if (calendarFails) throw new Error('Google said no');
  booked.push({ ...b });
  return { eventId: `evt${booked.length}`, htmlLink: `https://calendar.test/evt${booked.length}` };
});

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

const base = {
  goal: 'Book an oil change for the 2019 Honda Civic',
  targets: [{ name: 'Quick Lube Springfield', phone: '(732) 555-2142' }, { name: 'Oil Stop Riverside', phone: '908-555-2199' }],
  share: 'Name: Alex Rivera; cell 908-555-2100; car: 2019 Honda Civic',
  window: 'Wed or Thu after 3pm',
};

function activate(payload: Record<string, unknown>): number {
  const prepared = errands.prepareErrand(payload);
  if ('error' in prepared) throw new Error(prepared.error);
  return db.createErrand({ action_id: null, goal: String(prepared.payload.goal), deadline: null, envelope_json: JSON.stringify(prepared.payload) });
}

try {
  await check('urgent: due today within hours says so first; a failed try hands the owner the manual route', async () => {
    const u = await import('../src/lib/urgent.js');
    const now = new Date('2026-11-20T14:44:00Z');
    const dl = errands.deadlineAt('Move the 3 show tickets (today, Fri Nov 20, 1:10 PM) to another date', null, '2026-11-20 14:44:00');
    assert.equal(dl?.toISOString(), '2026-11-20T18:10:00.000Z', "the goal's own time on the day it was asked");
    assert.equal(errands.deadlineAt('Book a roof inspection', '2026-11-25', '2026-11-20 14:00:00')?.toISOString(), '2026-11-26T04:59:00.000Z', 'end of the deadline day');
    assert.equal(errands.deadlineAt('Book a roof inspection', null, '2026-11-20 14:00:00'), null);
    assert.equal(u.isUrgent(dl, now), true);
    assert.equal(u.urgentLine(dl!, now), '⏰ Urgent: due today at 1:10 PM (3h 26m from now).');
    assert.equal(u.isUrgent(errands.deadlineAt('Book a roof inspection', '2026-11-25', '2026-11-20 14:00:00'), now), false, 'days out is not urgent');
    assert.equal(u.isUrgent(dl, new Date('2026-11-20T18:30:00Z')), false, 'past the time');
    assert.equal(u.menuPath(['Pressed 2 (existing order)', 'Pressed 2 (exchange)', 'Pressed 0 (operator)']), '2, then 2, then 0');
    assert.equal(u.todayAtFromText("Exchange the tickets for today's 1:10 PM show on https://tickets.example.com/x", now)?.toISOString(), '2026-11-20T18:10:00.000Z');
    assert.equal(u.todayAtFromText('Buy the tickets for Dec 6', now), null);
    assert.equal(u.webManualRoute('go to https://tickets.example.com/exchange?o=1 and move them'), 'Fastest by hand: do it yourself at https://tickets.example.com/exchange?o=1.');
    const r = u.manualRoute({ name: 'Example Tickets Support', phone: '(202) 555-0147', menuLog: ['Pressed 2 (x)', 'Pressed 0 (y)'], said: 'fill out the form at the bottom of your confirmation email' });
    assert.match(r, /^Fastest by hand: call Example Tickets Support at \(202\) 555-0147 \(the menu I took: 2, then 0; say "representative" or press 0 when it loops\)\. Or use the form link in your confirmation email/);
    assert.match(u.urgentRule(now), /^URGENT ASKS \(now Fri .* ET\): .*"Urgent: due today at <time>\."/);

    // On a real errand: the proposal leads with it, and the first failed call sends the route once.
    const soon = new Date(Date.now() + 2 * 3600_000);
    const hm = soon.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
    const sameDay = soon.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) === new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const goal = `Move the show tickets (today, ${hm}) to another date`;
    const p = errands.prepareErrand({ ...base, goal });
    assert.ok(!('error' in p));
    if ('error' in p) return;
    if (sameDay) assert.match(p.summary.split('\n')[0], /^⏰ Urgent: due today at /);
    const id = activate({ ...base, goal });
    await errands.applyCallResult(id, { status: 'retry_later', outcome: 'The menu kept looping.', followUp: '', transcriptTail: '', menuLog: ['Pressed 2 (existing order)', 'Pressed 0 (operator)'] });
    await errands.applyCallResult(id, { status: 'retry_later', outcome: 'The menu kept looping.', followUp: '', transcriptTail: '' });
    const urgent = told.filter((x) => x.id === id && /Fastest by hand/.test(x.text));
    if (sameDay) {
      assert.equal(urgent.length, 1, 'once per errand');
      assert.match(urgent[0].text, /call Quick Lube Springfield at 732-555-2142 \(the menu I took: 2, then 0;.*I'll keep trying meanwhile\.$/);
    }
    const calm = activate(base);
    await errands.applyCallResult(calm, { status: 'retry_later', outcome: 'No answer.', followUp: '', transcriptTail: '' });
    assert.equal(told.filter((x) => x.id === calm && /Fastest by hand/.test(x.text)).length, 0, 'no deadline: no urgent route');
  });

  await check('proposal summary lists targets, share, cap, and transcript default', () => {
    const p = errands.prepareErrand(base);
    assert.ok(!('error' in p));
    if ('error' in p) return;
    assert.match(p.summary, /Calls: Quick Lube Springfield 732-555-2142 \(backup: Oil Stop Riverside\), up to 4x/);
    assert.match(p.summary, /Shares: Name: Alex Rivera/);
    assert.match(p.summary, /Transcript kept 30 days for call review \("keep transcript" keeps it\)/);
    assert.ok(p.summary.split('\n').length <= 5, 'summary stays short');
  });

  await check('rejects missing targets, bad numbers, emergency numbers, own number, too many targets', () => {
    const err = (p: Record<string, unknown>) => { const r = errands.prepareErrand(p); return 'error' in r ? r.error : ''; };
    assert.match(err({ ...base, targets: [] }), /needs "targets"/);
    assert.match(err({ ...base, targets: [{ name: 'X', phone: '12345' }] }), /not a US number/);
    assert.match(err({ ...base, targets: [{ name: '911', phone: '911' }] }), /not a US number/);
    assert.match(err({ ...base, targets: [{ name: 'Premium', phone: '1-900-555-0100' }] }), /not a US number/);
    assert.match(err({ ...base, targets: [{ name: 'Me', phone: '908 555 2100' }] }), /your own number/);
    assert.match(err({ ...base, targets: [1, 2, 3, 4].map((i) => ({ name: `S${i}`, phone: `732555210${i}` })) }), /at most 3/);
    assert.match(err({ ...base, deadline: '2020-01-01' }), /in the past/);
    assert.match(err({ ...base, goal: '' }), /needs "goal"/);
  });

  await check('made-up 555-01xx numbers are refused', () => {
    const r = errands.prepareErrand({ ...base, targets: [{ name: 'Springfield DPW', phone: '908-555-0111' }] });
    assert.ok('error' in r && /made-up/.test(r.error));
    assert.equal(phone.isFictionalNumber('+19085550111'), true);
    assert.equal(phone.isFictionalNumber('+12125552368'), false);
  });

  await check('opener: wait out their greeting, who in six words then a plain short question, no "Hi, yes!"', () => {
    assert.ok(phone.PICKUP_SPEAK_MS >= 2_500, 'speak-first after pickup must outlast a normal greeting');
    const rule = phone.openerRule('Assistant', 'Alex Rivera');
    assert.match(rule, /let them finish their greeting/);
    assert.match(rule, /"Hi, this is Assistant, Alex Rivera's assistant\. <one plain question, under 10 words>\?"/);
    assert.match(rule, /no sizes, measurements/);
    assert.match(rule, /Never say "thanks for holding"/);
    assert.doesNotMatch(rule, /Hi, yes/, 'the "Hi, yes!" rule turned into restarts and echo loops');
    assert.doesNotMatch(rule, /recorded|\bAI\b/, 'no "AI assistant, on a recorded line" up front');
    assert.match(phone.openerRule('Assistant', 'Alex Rivera', { notice: true }), /Alex Rivera's assistant, on a recorded line\./, 'notice kept where everyone must consent');
    assert.match(phone.openerRule('Assistant', 'Alex Rivera', { ai: true }), /Alex Rivera's AI assistant\./, 'PHONE_OPENER_AI puts it back');
    const line = "Hi, this is Assistant, Alex Rivera's assistant. Do you have wooden garden gates ready for pickup?";
    assert.match(phone.openerRule('Assistant', 'Alex Rivera', { line }), /exactly this, word for word, and nothing more: "Hi, this is Assistant, Alex Rivera's assistant\. Do you have wooden garden gates/);
    assert.doesNotMatch(phone.conversationRule(), /Hi, yes|introduce/i);
    assert.match(phone.afterIntroRule(), /ALREADY introduced yourself.*Never introduce yourself again/s);
  });

  await check('session: the opener is swapped for "already introduced" once it has been said; voicemail gives a callback number', () => {
    process.env.PHONE_CALLBACK_NUMBER = '+12025550143';
    const call = { kind: 'errand' as const, actionId: 1, to: '+17325552142', name: 'Example Auto', personId: null, goal: 'Book an oil change', context: 'Name: Alex Rivera', keepTranscript: false };
    const first = phone.errandSessionConfig(call).instructions;
    const later = phone.errandSessionConfig(call, { introduced: true }).instructions;
    assert.match(first, /Your first turn is two short sentences/);
    assert.doesNotMatch(later, /Your first turn is/);
    assert.match(later, /ALREADY introduced yourself/);
    assert.match(first, /ONE QUESTION PER TURN/);
    assert.match(later, /ONE QUESTION PER TURN/, 'the conversation rules stay');
    assert.match(first, /Once THEY say goodbye.*call end_call in the same turn\. Never start a new question after their goodbye/s);
    assert.match(first, /BEFORE you say goodbye.*If they already told you their name.*don't ask/s);
    assert.match(first, /wait for the beep.*a number to call back: the one in the details you may share if there is one, otherwise 2 0 2, 5 5 5, 0 1 4 3/s);
    delete process.env.PHONE_CALLBACK_NUMBER;
  });

  await check('intro detection: what counts as the assistant saying who it is', () => {
    assert.equal(phone.isIntro("Hi, this is Assistant, Alex Rivera's AI assistant, on a recorded line. Do you have a table?", 'Assistant'), true);
    assert.equal(phone.isIntro("I'm Assistant, calling about a roof.", 'Assistant'), true);
    assert.equal(phone.isIntro('Sorry, I\'m calling about a table for tomorrow night.', 'Assistant'), false, 'a repair is not an intro');
    assert.equal(phone.isIntro('Thursday at 4 works.', 'Assistant'), false);
    assert.equal(phone.spellNumber('+12025550143'), '2 0 2, 5 5 5, 0 1 4 3');
  });

  await check('reply gate: waits a beat after a pause, holds back if they keep talking', async () => {
    const { ReplyGate } = await import('../src/lib/reply-gate.js');
    let fired = 0;
    const pending: Array<() => void> = [];
    const timers = { set: (fn: () => void) => { pending.push(fn); return pending.length as unknown as ReturnType<typeof setTimeout>; }, clear: () => { pending.length = 0; } };
    const gate = new ReplyGate(() => { fired++; }, 700, timers);
    gate.turnEnded();                 // "Sure, I can help with that."
    gate.theyStarted();               // "…We have Thursday at 4…"
    assert.equal(fired, 0);
    assert.equal(gate.yields, 1);
    assert.equal(gate.waiting, false);
    gate.turnEnded();                 // "…Which works better?"
    pending.shift()?.();              // the beat passes with silence
    assert.equal(fired, 1);
    gate.theyStarted();               // talking after the assistant answered: nothing to hold
    assert.equal(gate.yields, 1);
    const now = new ReplyGate(() => { fired++; }, 0, timers);
    now.turnEnded();
    assert.equal(fired, 2, 'PHONE_YIELD_MS=0 answers at once, as before');
  });

  await check('echo: the assistant\'s own voice coming back is not their turn', () => {
    assert.equal(phone.isEcho('Hi, yes.', 'Hi, yes! Just listening.'), true);
    assert.equal(phone.isEcho('Hi, this is Sam.', 'Hi, this is Sam, Alex Rivera\'s assistant. What time is it right now?'), true);
    assert.equal(phone.isEcho('Understood.', 'Understood, I\'ll stay on the line.'), false, 'one word is never dropped');
    assert.equal(phone.isEcho('Yes.', 'Hi, yes! Do you have a moment?'), false);
    assert.equal(phone.isEcho('Example Fence, how can I direct your call? Hello?', 'Hi, yes! I\'m calling for Alex. Do you have a moment?'), false);
    assert.equal(phone.isEcho('Um, is this for your home or business?', 'It\'s for a home installation.'), false);
  });

  await check('call_now only skips the gate for the owner\'s own words asking for a call', async () => {
    const { ownerAskedForCall } = await import('../src/tools/errands.js');
    const msg = 'Call springfield waste management they haven\'t picked up our grass clippings, leave a message with my address';
    const ctx = { groupKey: 'admin', userId: 'owner', currentMessage: msg };
    assert.equal(ownerAskedForCall('Call springfield waste management', ctx), true);
    assert.equal(ownerAskedForCall('call Springfield Waste Management!', ctx), true, 'case and punctuation insensitive');
    assert.equal(ownerAskedForCall('Call the mayor', ctx), false, 'words he did not say');
    assert.equal(ownerAskedForCall('grass clippings in two weeks', { ...ctx, currentMessage: 'grass clippings in two weeks' }), false, 'no call words');
    assert.equal(ownerAskedForCall('Call springfield waste management', { ...ctx, userId: 'partner' }), false, 'only the owner');
  });

  await check('a known personal contact needs personal_ok', () => {
    db.upsertPerson({ name: 'Priya Test', phones: ['732-555-2177'] });
    const blocked = errands.prepareErrand({ ...base, targets: [{ name: 'Priya', phone: '732-555-2177' }] });
    assert.ok('error' in blocked && /personal contact/.test(blocked.error));
    const ok = errands.prepareErrand({ ...base, targets: [{ name: 'Priya', phone: '732-555-2177' }], personal_ok: true });
    assert.ok(!('error' in ok));
  });

  await check("a business saved in the owner's contacts is called like any business", () => {
    // A dentist's office synced from the address book was refused as a personal contact.
    db.upsertPerson({ name: 'Example Dental Arts', phones: ['202-555-2195'] });
    const p = errands.prepareErrand({ ...base, targets: [{ name: 'Example Dental Arts', phone: '202-555-2195' }] });
    assert.ok(!('error' in p), 'error' in p ? p.error : '');
    assert.equal(errands.isBusinessContact({ name: 'Springfield Public Works' }), true);
    assert.equal(errands.isBusinessContact({ name: 'Joe', relationship: 'vendor' }), true);
    assert.equal(errands.isBusinessContact({ name: 'Acme', company: 'Acme' }), true);
    assert.equal(errands.isBusinessContact({ name: 'Priya Test' }), false);
    assert.equal(errands.isBusinessContact({ name: 'Art Shopper' }), false, 'whole words only');
  });

  await check("call_now passes the owner's OK for a personal contact through", async () => {
    const { errandTools } = await import('../src/tools/errands.js');
    const callNow = errandTools.find((t) => t.definition.name === 'call_now')!;
    const props = (callNow.definition.input_schema as { properties: Record<string, unknown> }).properties;
    assert.ok(props.personal_ok, "call_now must accept personal_ok, or the owner's yes can never get through");
  });

  await check('max_calls is capped at 8 and duplicate numbers collapse', () => {
    const p = errands.prepareErrand({ ...base, max_calls: 50, targets: [base.targets[0], base.targets[0]] });
    assert.ok(!('error' in p));
    if ('error' in p) return;
    assert.equal(p.payload.max_calls, 8);
    assert.equal((p.payload.targets as unknown[]).length, 1);
  });

  await check('calling hours: Mon-Sat 9-18 ET, never Sunday', () => {
    assert.equal(errands.inCallingHours(new Date('2026-09-30T14:00:00Z')), true);   // Wed 10:00 ET
    assert.equal(errands.inCallingHours(new Date('2026-09-30T23:30:00Z')), false);  // Wed 19:30 ET
    assert.equal(errands.inCallingHours(new Date('2026-10-04T15:00:00Z')), false);  // Sun 11:00 ET
    const next = errands.nextCallingTime(new Date('2026-10-04T15:00:00Z'));         // Sun → Mon 9:00 ET
    assert.equal(next.toISOString(), '2026-10-05T13:00:00.000Z');
  });

  await check('done result finishes the errand and tells the owner once', async () => {
    const id = activate(base);
    await errands.applyCallResult(id, { status: 'done', outcome: 'Booked Thu 4pm under Alex Rivera.', followUp: '', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.status, 'done');
    const t = told.filter((x) => x.id === id);
    assert.equal(t.length, 1);
    assert.equal(t[0].kind, 'done');
    assert.match(t[0].text, /Booked Thu 4pm/);
  });

  await check('checker: a "done" the call does not back up is held as blocked, not done', async () => {
    const { setDoneChecker } = await import('../src/lib/verify.js');
    setDoneChecker(async (i) => ({ ok: !/website/.test(i.claim), why: 'They only pointed to the website.' }));
    try {
      const id = activate(base);
      await errands.applyCallResult(id, { status: 'done', outcome: 'They said to register on the website.', followUp: '', transcriptTail: 'Them: register online.' });
      assert.notEqual(db.getErrand(id)!.status, 'done');
      assert.match(db.getErrandEvents(id, 20).find((e) => e.type === 'call_result')!.detail ?? '', /Not confirmed: They only pointed to the website/);
    } finally { setDoneChecker(null); }
  });

  await check('no answer twice on the first place moves to the backup; no owner text', async () => {
    const id = activate(base);
    const dial = (idx: number) => db.addErrandEvent(id, 'dialing', `[t${idx}] test, action #0`);
    dial(0);
    await errands.applyCallResult(id, { status: 'retry_later', outcome: 'No answer.', followUp: '', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.target_idx, 0, 'one miss stays on the first place');
    dial(0);
    await errands.applyCallResult(id, { status: 'voicemail', outcome: 'Left a message.', followUp: '', transcriptTail: '' });
    const row = db.getErrand(id)!;
    assert.equal(row.target_idx, 1, 'two misses move to the backup');
    assert.equal(row.status, 'active');
    assert.equal(told.filter((x) => x.id === id).length, 0);
  });

  await check('a "failed" result moves on immediately', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, { status: 'failed', outcome: 'They don\'t do oil changes.', followUp: '', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.target_idx, 1);
  });

  await check('blocked waits on the owner as a decision; a note resumes it', async () => {
    const id = activate(base);
    await errands.applyCallResult(id, { status: 'blocked', outcome: 'They quoted $89.', followUp: 'OK to book at $89?', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.status, 'waiting');
    assert.equal(told.filter((x) => x.id === id)[0].kind, 'blocked');
    const reply = errands.addErrandNote(id, '$89 is fine');
    assert.match(reply, /back on/);
    const row = db.getErrand(id)!;
    assert.equal(row.status, 'active');
    assert.ok((JSON.parse(row.envelope_json) as { notes: string[] }).notes.includes('$89 is fine'));
  });

  await check('running out of approved numbers blocks and asks', async () => {
    const id = activate(base);
    db.updateErrand(id, { target_idx: 2, next_check_at: null });
    await errands.processErrand(id);
    assert.equal(db.getErrand(id)!.status, 'waiting');
    assert.match(told.filter((x) => x.id === id)[0].text, /Give me another number, want me to email them, or drop it\?/);
  });

  await check('a stuck call is explained in plain words: the menu path, not "used all 2 calls"', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'call_result', 'Springfield Public Works: retry_later — Connected, but no one engaged (likely a phone menu, hold music, or silence). Menu: Pressed 1 (scheduling or services); Pressed 9 (deliver message and exit the system)');
    db.addErrandEvent(id, 'call_result', 'Springfield Public Works: retry_later — Connected, but no one engaged (likely a phone menu, hold music, or silence). Menu: Pressed 9 (deliver message and exit the system)');
    const said = errands.whatHappened(id);
    assert.match(said, /couldn't reach a person in 2 calls/);
    assert.match(said, /I pressed 9 \(deliver message and exit the system\)/);
    assert.doesNotMatch(said, /retry_later|Menu:/);
  });

  await check('hitting the call cap blocks; more_calls restarts', async () => {
    const id = activate({ ...base, max_calls: 2 });
    db.updateErrand(id, { calls_made: 2 });
    await errands.processErrand(id);
    assert.equal(db.getErrand(id)!.status, 'waiting');
    errands.extendErrand(id, 2, true);
    const row = db.getErrand(id)!;
    assert.equal(row.status, 'active');
    assert.equal(row.target_idx, 0);
    assert.equal((JSON.parse(row.envelope_json) as { max_calls: number }).max_calls, 4);
  });

  await check('a call that cannot be placed is logged and retried later, not texted', async () => {
    const id = activate(base);
    const realNow = Date.now;
    // Pin "now" inside calling hours so the runner tries to dial.
    Date.now = () => new Date('2026-09-30T14:00:00Z').getTime();
    const RealDate = Date;
    // inCallingHours() defaults to new Date(); give it the pinned instant.
    (globalThis as { Date: DateConstructor }).Date = class extends RealDate {
      constructor(...a: ConstructorParameters<DateConstructor>) { super(...(a.length ? a : [Date.now()]) as unknown as []); }
      static now() { return new RealDate('2026-09-30T14:00:00Z').getTime(); }
    } as DateConstructor;
    try {
      await errands.processErrand(id);
    } finally {
      (globalThis as { Date: DateConstructor }).Date = RealDate;
      Date.now = realNow;
    }
    const row = db.getErrand(id)!;
    assert.equal(row.calls_made, 1);
    assert.equal(row.call_state, null);
    const events = db.getErrandEvents(id).map((e) => e.type);
    assert.ok(events.includes('dialing') && events.includes('call_result'));
    assert.equal(told.filter((x) => x.id === id).length, 0);
  });

  await check('an owner-asked call reports a left voicemail as done, as a reply', async () => {
    const p = errands.prepareErrand({ ...base, targets: [base.targets[0]], max_calls: 2 });
    if ('error' in p) throw new Error(p.error);
    const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, { status: 'voicemail', outcome: 'Left a message with the address and callback.', followUp: '', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.status, 'done');
    assert.equal(told.filter((x) => x.id === id)[0].kind, 'done');
  });

  await check('an owner-asked call that drops mid-message reports what the bot said', async () => {
    const p = errands.prepareErrand({ ...base, targets: [base.targets[0]], max_calls: 2 });
    if ('error' in p) throw new Error(p.error);
    const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, {
      status: 'retry_later', outcome: 'The call ended without a recorded outcome.', followUp: '', transcriptTail: '',
      botSaid: 'Hi, this is Robin, Alex Rivera\'s assistant, calling about grass clippings at 12 Oak St.', endedWithoutOutcome: true,
      menuLog: ['Pressed 3 (sanitation)'],
    });
    assert.equal(db.getErrand(id)!.status, 'waiting');
    const t = told.filter((x) => x.id === id)[0];
    assert.match(t.text, /I said: "Hi, this is Robin/);
    const ev = db.getErrandEvents(id).find((e) => e.type === 'call_result')!;
    assert.match(ev.detail!, /Menu: Pressed 3 \(sanitation\)/);
    assert.match(errands.addErrandNote(id, 'try again'), /back on/);
  });

  await check('an owner-asked voicemail with other places left goes on to the next one', async () => {
    const p = errands.prepareErrand({ ...base, max_calls: 4 });
    if ('error' in p) throw new Error(p.error);
    const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, { status: 'voicemail', outcome: 'Left a message.', followUp: '', transcriptTail: '' });
    const row = db.getErrand(id)!;
    assert.equal(row.status, 'active');
    assert.equal(row.target_idx, 1);
  });

  await check('"stop calling" puts a number on do-not-call for every errand', async () => {
    assert.equal(errands.askedNotToCall('Please stop calling this number.'), true);
    assert.equal(errands.askedNotToCall("Take us off your list, we're not interested."), true);
    assert.equal(errands.askedNotToCall('Call us back after 3.'), false);
    const p = errands.prepareErrand({ ...base, targets: [{ name: 'Example Gutters', phone: '202-555-2177' }, base.targets[1]], max_calls: 4 });
    if ('error' in p) throw new Error(p.error);
    const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify(p.payload) });
    db.addErrandEvent(id, 'dialing', '[t0] Example Gutters (202-555-2177), action #0');
    await errands.applyCallResult(id, { status: 'retry_later', outcome: 'They declined.', followUp: '', transcriptTail: 'Bot: Hi, this is the assistant.\nThem: Stop calling us.' });
    assert.equal(errands.isDoNotCall('(202) 555-2177'), true);
    assert.equal(db.getErrand(id)!.target_idx, 1, 'on to the next place');
    const again = errands.prepareErrand({ ...base, targets: [{ name: 'Example Gutters', phone: '202-555-2177' }] });
    assert.ok('error' in again && /asked not to be called/.test(again.error));
  });

  await check('per-business count is across errands and skips practice calls', () => {
    const a = db.createErrand({ action_id: null, goal: 'a', deadline: null, envelope_json: JSON.stringify({ goal: 'a', targets: [] }) });
    const b = db.createErrand({ action_id: null, goal: 'b', deadline: null, envelope_json: JSON.stringify({ goal: 'b', targets: [] }) });
    const pr = db.createErrand({ action_id: null, goal: 'p', deadline: null, envelope_json: JSON.stringify({ goal: 'p', targets: [], silent: true }) });
    const before = db.countCallsToNumberToday('202-555-3001');
    db.addErrandEvent(a, 'dialing', '[t0] Hardware (202-555-3001), action #1');
    db.addErrandEvent(b, 'dialing', '[t0] Hardware (202-555-3001), action #2');
    db.addErrandEvent(pr, 'dialing', '[t0] Hardware (202-555-3001), action #3');
    assert.equal(db.countCallsToNumberToday('+12025553001') - before, 2);
  });

  await check('a stuck menu moves on; a voicemail waits a day for the callback', async () => {
    const p = errands.prepareErrand({ ...base, max_calls: 6 });
    if ('error' in p) throw new Error(p.error);
    const stuck = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify(p.payload) });
    db.addErrandEvent(stuck, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(stuck, { status: 'retry_later', outcome: 'Menu only.', followUp: '', transcriptTail: '',
      review: { answeredBy: 'menu', goalMet: false, verdict: 'menu_stuck', summary: 'Menu only.', learned: '', nextStep: '' } });
    assert.equal(db.getErrand(stuck)!.target_idx, 1);
    const vm = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify(p.payload) });
    db.addErrandEvent(vm, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(vm, { status: 'voicemail', outcome: 'Left a message.', followUp: '', transcriptTail: '' });
    const next = Date.parse(`${db.getErrand(vm)!.next_check_at!.replace(' ', 'T')}Z`);
    assert.ok(next - Date.now() > 19 * 3600_000, 'about a day, not two hours');
    assert.equal(db.getErrand(vm)!.target_idx, 0);
  });

  await check('a hang-up on the intro moves the errand on to the next number', async () => {
    const { applyReview } = await import('../src/call-log.js');
    const p = errands.prepareErrand({ ...base, max_calls: 4 });
    if ('error' in p) throw new Error(p.error);
    const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, applyReview(
      { status: 'retry_later', outcome: 'The call ended without a recorded outcome.', followUp: '', transcriptTail: '', botSaid: 'Hi, this is the assistant.', endedWithoutOutcome: true },
      { answeredBy: 'person', goalMet: false, verdict: 'hung_up', summary: 'They hung up after the intro.', learned: 'Only said hello.', nextStep: '' },
    ));
    const row = db.getErrand(id)!;
    assert.equal(row.status, 'active', 'not waiting on the owner');
    assert.equal(row.target_idx, 1, 'on to the backup');
  });

  await check('a dropped call says what the after-call review found, and a left voicemail is done', async () => {
    const { applyReview } = await import('../src/call-log.js');
    const p = errands.prepareErrand({ ...base, targets: [base.targets[0]], max_calls: 2 });
    if ('error' in p) throw new Error(p.error);
    const mk = () => {
      const id = db.createErrand({ action_id: null, goal: 'x', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
      db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
      return id;
    };
    const dropped = { status: 'retry_later' as const, outcome: 'The call ended without a recorded outcome.', followUp: '', transcriptTail: '', botSaid: 'Hi, this is Assistant.', endedWithoutOutcome: true };
    const a = mk();
    await errands.applyCallResult(a, {
      ...applyReview(dropped, { answeredBy: 'person', goalMet: false, verdict: 'progress', summary: 'They offered Thursday at 4.', learned: 'Thu 4pm open.', nextStep: 'OK to book Thursday at 4?' }),
      reviewLine: 'Review: progress; answered by person; ended: they hung up',
    });
    assert.equal(db.getErrand(a)!.status, 'waiting');
    const t = told.filter((x) => x.id === a)[0];
    assert.match(t.text, /They offered Thursday at 4\. OK to book Thursday at 4\?/);
    assert.doesNotMatch(t.text, /likely their voicemail/);
    assert.match(db.getErrandEvents(a).find((e) => e.type === 'call_result')!.detail!, /\nReview: progress; answered by person/);
    const b = mk();
    await errands.applyCallResult(b, applyReview(dropped, { answeredBy: 'voicemail', goalMet: false, verdict: 'voicemail_left', summary: 'Left a message after the beep.', learned: '', nextStep: '' }));
    assert.equal(db.getErrand(b)!.status, 'done');
  });

  await check('restart recovery: finds an unanswered message and clears its half-saved row', () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    db.saveMessage('admin', 'alex', 'user', 'call springfield public works');
    assert.equal(db.hasAssistantReplySince(at), false, 'no reply yet');
    assert.equal(db.dropUnansweredUserRowsSince(at), 1);
    db.saveMessage('admin', 'alex', 'user', 'call springfield public works');
    db.saveMessage('admin', 'assistant', 'assistant', 'Calling now.');
    assert.equal(db.hasAssistantReplySince(at), true, 'answered');
    const later = new Date(Date.now() + 10_000);
    db.saveMessage('family', 'assistant', 'assistant', 'Added milk.', later.toISOString());
    assert.equal(db.hasAssistantReplySince(new Date(later.getTime() - 2000).toISOString()), false, 'Family replies do not count');
  });

  await check('cancel stops it for good', () => {
    const id = activate(base);
    assert.match(errands.cancelErrand(id), /cancelled/);
    assert.equal(db.getErrand(id)!.status, 'cancelled');
    assert.match(errands.cancelErrand(id), /already cancelled/);
  });

  await check('a booking lands on the calendar with the right fields', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    const before = booked.length;
    await errands.applyCallResult(id, {
      status: 'done', outcome: 'Booked Thu 4pm under Alex Rivera.', followUp: '', transcriptTail: '',
      booking: { title: 'Oil change', start: '2026-10-01T16:00:00-04:00', location: '1100 Main St, Springfield NJ', confirmation: 'JL-4471' },
    });
    assert.equal(booked.length, before + 1);
    const b = booked[booked.length - 1];
    assert.equal(b.title, 'Oil change — Quick Lube Springfield');
    assert.equal(b.date, '2026-10-01');
    assert.equal(b.startTime, '16:00');
    assert.equal(b.endTime, '17:00', 'defaults to an hour');
    assert.equal(b.location, '1100 Main St, Springfield NJ');
    assert.match(String(b.description), /Confirmation: JL-4471/);
    assert.match(String(b.description), new RegExp(`\\(errand #${id}\\)`));
    assert.equal(b.sourceRef, `errand:${id}`);
    assert.equal(db.getErrand(id)!.status, 'done');
    const ev = db.getErrandEvents(id).find((e) => e.type === 'booked');
    assert.ok(ev && /evt\d+/.test(ev.detail!) && /calendar\.test/.test(ev.detail!));
    const t = told.filter((x) => x.id === id);
    assert.equal(t.length, 1);
    assert.match(t[0].text, /Added to your calendar/);
  });

  await check('a booking with an end time keeps it', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    await errands.applyCallResult(id, {
      status: 'done', outcome: 'Booked.', followUp: '', transcriptTail: '',
      booking: { title: 'Oil change at Quick Lube Springfield', start: '2026-10-01T15:30:00-04:00', end: '2026-10-01T16:15:00-04:00' },
    });
    const b = booked[booked.length - 1];
    assert.equal(b.title, 'Oil change at Quick Lube Springfield', 'no duplicate place name');
    assert.equal(b.startTime, '15:30');
    assert.equal(b.endTime, '16:15');
  });

  await check('a calendar failure still finishes the errand and says so', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    calendarFails = true;
    try {
      await errands.applyCallResult(id, {
        status: 'done', outcome: 'Booked Thu 4pm.', followUp: '', transcriptTail: '',
        booking: { title: 'Oil change', start: '2026-10-01T16:00:00-04:00' },
      });
    } finally {
      calendarFails = false;
    }
    assert.equal(db.getErrand(id)!.status, 'done');
    assert.match(told.filter((x) => x.id === id)[0].text, /Couldn't add it to your calendar/);
    assert.ok(db.getErrandEvents(id).some((e) => e.type === 'calendar_error'));
  });

  await check('an unreadable booking time is reported, not guessed', async () => {
    const id = activate(base);
    db.addErrandEvent(id, 'dialing', '[t0] test, action #0');
    const before = booked.length;
    await errands.applyCallResult(id, {
      status: 'done', outcome: 'Booked for Thursday.', followUp: '', transcriptTail: '',
      booking: { title: 'Oil change', start: 'Thursday afternoon' },
    });
    assert.equal(booked.length, before);
    assert.equal(db.getErrand(id)!.status, 'done');
    assert.match(told.filter((x) => x.id === id)[0].text, /Couldn't add it to your calendar/);
  });

  await check('end_call booking args are parsed; empty ones dropped', () => {
    assert.equal(phone.parseBooking(undefined), undefined);
    assert.equal(phone.parseBooking({}), undefined);
    assert.equal(phone.parseBooking('x'), undefined);
    assert.deepEqual(phone.parseBooking({ title: ' Dinner ', start: '2026-10-02T19:00:00-04:00', confirmation: '' }),
      { title: 'Dinner', start: '2026-10-02T19:00:00-04:00' });
  });

  await check('callback lookup: open and recently finished errands match; old and unknown numbers do not', () => {
    // Fresh numbers so earlier tests' errands don't interfere.
    const t = (n: string) => ({ ...base, targets: [{ name: `Shop ${n}`, phone: `732-555-3${n}` }] });
    const active = activate(t('301'));
    const waiting = activate(t('302'));
    db.updateErrand(waiting, { status: 'waiting' });
    const done = activate(t('303'));
    db.updateErrand(done, { status: 'done', finished_at: new Date(Date.now() - 24 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) });
    const old = activate(t('304'));
    db.updateErrand(old, { status: 'done', finished_at: new Date(Date.now() - 5 * 24 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) });
    const cancelled = activate(t('305'));
    db.updateErrand(cancelled, { status: 'cancelled', finished_at: new Date().toISOString().replace('T', ' ').slice(0, 19) });

    assert.equal(errands.findErrandForCallback('+17325553301')?.row.id, active);
    assert.equal(errands.findErrandForCallback('(732) 555-3302')?.row.id, waiting);
    assert.equal(errands.findErrandForCallback('7325553303')?.row.id, done);
    assert.equal(errands.findErrandForCallback('7325553303')?.target.name, 'Shop 303');
    assert.equal(errands.findErrandForCallback('7325553304'), null, 'finished too long ago');
    assert.equal(errands.findErrandForCallback('7325553305'), null, 'cancelled');
    assert.equal(errands.findErrandForCallback('9175550000'), null, 'unknown number');
    assert.equal(errands.findErrandForCallback(''), null);
  });

  await check('callback lookup prefers an open errand over a finished one for the same number', () => {
    const t = { ...base, targets: [{ name: 'Shop 310', phone: '732-555-3310' }] };
    const finished = activate(t);
    db.updateErrand(finished, { status: 'failed', finished_at: new Date().toISOString().replace('T', ' ').slice(0, 19) });
    const open = activate(t);
    db.updateErrand(open, { status: 'waiting' });
    assert.equal(errands.findErrandForCallback('7325553310')?.row.id, open);
  });

  await check('a "done" callback finishes a waiting errand, books it, and tells the owner as a reply', async () => {
    const id = activate({ ...base, targets: [{ name: 'Shop 320', phone: '732-555-3320' }] });
    db.updateErrand(id, { status: 'waiting' });
    const before = booked.length;
    await errands.applyCallbackResult(id, 'Shop 320', {
      status: 'done', outcome: 'They can take the car Thu at 4pm; booked.', followUp: '', transcriptTail: '',
      booking: { title: 'Oil change', start: '2026-10-01T16:00:00-04:00' },
    });
    assert.equal(db.getErrand(id)!.status, 'done');
    assert.equal(booked.length, before + 1);
    const t = told.filter((x) => x.id === id);
    assert.equal(t.length, 1);
    assert.equal(t[0].kind, 'callback');
    assert.match(t[0].text, /^📞 Shop 320 called back: They can take the car Thu at 4pm; booked\. Added to your calendar\./);
    assert.ok(db.getErrandEvents(id).some((e) => e.type === 'callback'));
  });

  await check('a callback during a live call only logs and notifies', async () => {
    const id = activate({ ...base, targets: [{ name: 'Shop 330', phone: '732-555-3330' }] });
    db.updateErrand(id, { call_state: 'connected' });
    await errands.applyCallbackResult(id, 'Shop 330', { status: 'done', outcome: 'Booked.', followUp: '', transcriptTail: '' });
    const row = db.getErrand(id)!;
    assert.equal(row.status, 'active');
    assert.equal(row.call_state, 'connected');
    assert.equal(told.filter((x) => x.id === id)[0].kind, 'callback');
    assert.ok(db.getErrandEvents(id).some((e) => e.type === 'callback'));
  });

  await check('a non-done callback leaves the errand as it was', async () => {
    const id = activate({ ...base, targets: [{ name: 'Shop 340', phone: '732-555-3340' }] });
    db.updateErrand(id, { status: 'waiting' });
    await errands.applyCallbackResult(id, 'Shop 340', { status: 'blocked', outcome: 'They quoted $95.', followUp: 'OK at $95?', transcriptTail: '' });
    assert.equal(db.getErrand(id)!.status, 'waiting');
    assert.match(told.filter((x) => x.id === id)[0].text, /Your move: OK at \$95\?/);
  });

  await check('call notes: who said what is saved, texted, and briefed into the next call', async () => {
    const id = activate({ ...base, targets: [{ name: 'Riverside Recreation', phone: '312-555-4781' }] });
    const row = db.getErrand(id)!;
    db.updateErrand(id, { call_state: 'connected' });
    const before = told.length;
    await errands.applyCallResult(id, {
      status: 'done', outcome: 'Registration for the Halloween Bash is online only.', followUp: '', transcriptTail: '',
      notes: { spokeWith: 'Pat, front desk', said: 'register online; walk-ins not accepted', reference: 'HB-2231', promised: 'email the link today' },
    });
    assert.match(told[before].text, /Spoke with Pat, front desk; ref HB-2231/);
    const notes = db.callNotesFor({ phone: '3125554781' });
    assert.equal(notes.length, 1);
    assert.equal(notes[0].business, 'Riverside Recreation');
    const prior = errands.priorCallNotes({ name: 'Riverside Recreation', phone: '+13125554781' });
    assert.match(prior[0], /spoke with Pat, front desk\. they said: register online.*reference HB-2231.*they said they'd email the link today/);
    const facts = db.factsAbout('Riverside Recreation');
    assert.ok(facts.some((f: { predicate: string; object: string }) => f.predicate === 'call note' && /Pat/.test(f.object)));
    // The next errand to the same number starts with what Pat said.
    const next = activate({ ...base, targets: [{ name: 'Riverside Recreation', phone: '(312) 555-4781' }] });
    const match = errands.findErrandForCallback('3125554781');
    assert.ok(match);
    void row; void next;
  });

  await check('a call that never reached anyone leaves no note', async () => {
    const id = activate({ ...base, targets: [{ name: 'Quiet Shop', phone: '312-555-7000' }] });
    db.updateErrand(id, { call_state: 'connected' });
    await errands.applyCallResult(id, { status: 'retry_later', outcome: 'Connected, but no one engaged (likely a phone menu, hold music, or silence).', followUp: '', transcriptTail: '' });
    assert.equal(db.callNotesFor({ phone: '3125557000' }).length, 0);
  });

  await check('business hours: parsed, closed means wait, open with a margin', () => {
    const h = errands.parseHours([{ days: 'Tue-Sun', open: '5pm', close: '9:30pm' }, { days: 'nope', open: 'x', close: 'y' }])!;
    assert.deepEqual(h, [{ days: [2, 3, 4, 5, 6, 0], open: 17 * 60, close: 21 * 60 + 30 }]);
    const tueAt = (hh: number, mm = 0) => new Date(Date.UTC(2026, 9, 6, hh + 4, mm)); // Tue Oct 6, test timezone America/New_York = UTC-4
    assert.equal(errands.isOpenAt(h, tueAt(14)), false, '2pm: closed');
    assert.equal(errands.isOpenAt(h, tueAt(17, 2)), false, 'first minutes: still opening');
    assert.equal(errands.isOpenAt(h, tueAt(17, 10)), true);
    assert.equal(errands.isOpenAt(h, tueAt(21, 20)), false, 'last 20 minutes: closing');
    assert.equal(errands.isOpenAt(h, new Date(Date.UTC(2026, 9, 5, 21))), false, 'Monday: closed all day');
    assert.equal(errands.nextOpenTime(h, tueAt(14), false).toISOString(), tueAt(17, 5).toISOString());
    assert.equal(errands.isOpenAt(undefined, tueAt(3)), true, 'no hours known: no limit');
  });

  console.log(`\nErrand tests passed: ${passed} checks.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
