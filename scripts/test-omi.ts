// Omi sync tests: isolated DB; Omi and the extractor are stubbed. No network.
//   npm run test:omi
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-omi-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.OMI_SYNC_LOG = join(tempRoot, 'omi-sync.log');
// A household as a profile describes it: full names, and the names Omi mishears.
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  owner: { id: 'owner', name: 'Robin', fullName: 'Robin Park', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [{ id: 'dana', name: 'Dana', tone: 'warm', role: 'member', allowedGroups: ['family'] }],
  people: [{ name: 'Dana', fullName: 'Dana Ellis', relationship: 'partner' }, { name: 'Kit', relationship: 'son', aliases: ['Kip', 'Kitt'] }],
  timezone: 'America/New_York',
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');

const db = await import('../src/db.js');
const omi = await import('../src/omi-sync.js');
const { currentLlmContext } = await import('../src/lib/llm-context.js');
const coach = await import('../src/speech-coach.js');
const { ownerOnlyReadTools } = await import('../src/tools/index.js');
const { getOwner } = await import('../src/config.js');
const { parseSegments } = await import('../src/lib/omi-transcript.js');

const now = Date.parse('2026-10-02T20:00:00Z');
const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
let cards: unknown[] = [];
let replies: string[] = [];
const transcripts: Record<string, unknown> = {};
let actionItems: unknown[] = [];
const prompts: string[] = [];
const callers: string[] = [];
const stub: Parameters<typeof omi.setOmiDeps>[0] & object = {
  call: async (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'get_conversations') return JSON.stringify({ conversations: cards });
    if (tool === 'get_action_items') return JSON.stringify({ action_items: actionItems });
    const t = transcripts[String(args.conversation_id)];
    if (t) return JSON.stringify(t);
    return JSON.stringify({ id: args.conversation_id, transcript: [{ is_user: true, text: "I'll send Alex the deck by Friday." }] });
  },
  extract: async (prompt) => { prompts.push(prompt); callers.push(currentLlmContext().caller); return replies.shift() ?? '{}'; },
  now: () => now,
  pushTask: async () => {},
  rest: async () => null,
};
omi.setOmiDeps(stub);

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }

try {
  await check('reads cards whatever the field names', () => {
    const got = omi.parseCards(JSON.stringify({ conversations: [
      { id: 'a', structured: { title: 'Call with Alex' }, started_at: '2026-10-02T15:00:00Z' },
      { conversation_id: 'b', title: 'TV', discarded: true },
      { title: 'no id' },
    ] }));
    assert.deepEqual(got.map((c) => [c.id, c.title, c.discarded]), [['a', 'Call with Alex', false], ['b', 'TV', true]]);
    assert.deepEqual(omi.parseCards('not json'), []);
  });

  await check('a new conversation becomes a private promise, a task, a person, a decision', async () => {
    cards = [{ id: 'c1', title: 'Call with Alex', started_at: '2026-10-02T15:00:00Z' }, { id: 'c2', title: 'Show', discarded: true }];
    replies = [JSON.stringify({
      commitments: [{ counterpart: 'Alex', text: 'introduce Alex to Jordan' }],
      todos: [{ title: 'Send Alex the deck', due: '2026-10-03' }],
      people: [{ name: 'Alex Rivera', note: 'talked about the deck' }],
      decisions: [{ subject: 'pilot', text: 'go with the smaller pilot', chose: 'the smaller pilot' }],
    })];
    assert.equal(await omi.omiSyncTick(), 1);
    const facts = db.default.prepare("SELECT fact_type, sensitive, source_ref FROM facts WHERE source = 'omi' ORDER BY id").all() as Array<{ fact_type: string; sensitive: number; source_ref: string }>;
    assert.deepEqual(facts.map((f) => f.fact_type), ['commitment', 'decision']);
    assert.ok(facts.every((f) => f.sensitive === 1 && f.source_ref === 'omi:c1'), 'private and traceable');
    const task = db.default.prepare("SELECT title, due_date FROM tasks WHERE source = 'omi'").get() as { title: string; due_date: string };
    assert.equal(task.title, 'Send Alex the deck');
    assert.match(task.due_date, /^2026-10-03/);
    const inter = db.default.prepare("SELECT channel, summary FROM interactions WHERE ref = 'omi:c1'").get() as { channel: string; summary: string };
    assert.deepEqual(inter, { channel: 'in-person', summary: 'talked about the deck' });
    assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id' && c.args.conversation_id === 'c2'), 'discarded ones are never read');
  });

  await check('the next pass skips what it already read', async () => {
    calls.length = 0;
    assert.equal(await omi.omiSyncTick(), 0);
    assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id'));
  });

  await check('an unreadable extraction is retried next pass, not lost', async () => {
    cards = [{ id: 'c3', title: 'Lunch' }];
    replies = ['sorry, no json'];
    assert.equal(await omi.omiSyncTick(), 0);
    replies = ['{}'];
    assert.equal(await omi.omiSyncTick(), 1, 'small talk is read and kept nothing');
  });

  // A real two-way call: the owner and Jordan, with a few fillers and questions.
  const jordanSegs = (speakerOfHim: number, extraVoices = false) => {
    const segs: Array<Record<string, unknown>> = [];
    let t = 0;
    for (let i = 0; i < 12; i++) {
      segs.push({ text: `So um the the idea is we help coaches you know prepare before session ${['one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve'][i]}, and it saves them ${i + 2} hours on client ${['Ana','Ben','Cal','Dee','Eve','Fay','Gus','Hal','Ivy','Jo','Kim','Lu'][i]} every single week?`, is_user: true, speaker_id: speakerOfHim, start: t, end: t + 12 });
      t += 13;
      segs.push({ text: 'That makes sense to me, tell me more about how the coaches would use it with clients in our program.', is_user: extraVoices && i % 3 === 0, speaker_id: extraVoices && i % 3 === 0 ? 7 : 1, start: t, end: t + 8 });
      t += 9;
    }
    return { conversation: { transcript_segments: segs } };
  };
  const at = (min: number) => new Date(now - min * 60_000).toISOString();

  await check('waits until Omi is done with a conversation', async () => {
    cards = [{ id: 'live', structured: { title: 'Still going' }, started_at: at(30), finished_at: at(10) }];
    calls.length = 0;
    assert.equal(await omi.omiSyncTick(), 0);
    assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id'), 'not read before it settles');
  });

  await check('tiny fragments are dropped without a model call', async () => {
    cards = [{ id: 'frag', structured: { title: 'Yeah.' }, started_at: at(120), finished_at: at(119) }];
    transcripts.frag = { conversation: { transcript_segments: [{ text: 'Yeah.', is_user: true, speaker_id: 0, start: 0, end: 1 }] } };
    prompts.length = 0;
    assert.equal(await omi.omiSyncTick(), 0);
    assert.equal(prompts.length, 0);
    calls.length = 0;
    await omi.omiSyncTick();
    assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id'), 'and not read again');
  });

  await check('a short spoken to-do is still read', async () => {
    cards = [{ id: 'todo', structured: { title: 'Dentist' }, started_at: at(80), finished_at: at(79) }];
    transcripts.todo = { conversation: { transcript_segments: [{ text: 'Remind me to call the dentist tomorrow.', is_user: true, speaker_id: 0, start: 0, end: 3 }] } };
    prompts.length = 0;
    replies = [JSON.stringify({ todos: [{ title: 'Call the dentist', due: '2026-10-03' }] })];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.equal(prompts.length, 1);
    assert.ok(db.default.prepare("SELECT 1 FROM tasks WHERE title = 'Call the dentist'").get());
  });

  await check('a short note to self is read and treated as a voice note', async () => {
    cards = [{ id: 'eye', structured: { title: 'Eye Doctor Reminder' }, started_at: at(70), finished_at: at(69) }];
    transcripts.eye = { conversation: { transcript_segments: [{ text: 'Yeah. Oh my goodness. You still need to go to the eye doctor, but not this week.', is_user: false, speaker_id: 1, start: 0, end: 4 }] } };
    prompts.length = 0;
    replies = [JSON.stringify({ todos: [{ title: 'Book the eye doctor', due: null }] })];
    assert.equal(await omi.omiSyncTick(), 1, 'not skipped for being short');
    assert.match(prompts[0], /SHORT recording, likely a note to self/);
    assert.ok(db.default.prepare("SELECT 1 FROM tasks WHERE title = 'Book the eye doctor'").get());
  });

  await check('the same call recorded twice is read once, from the cleaner copy, with cost attributed', async () => {
    db.default.prepare("INSERT INTO tasks (title, group_id, assignee, status, source) VALUES ('Send Jordan the one-pager', 'admin', 'owner', 'open', 'agent')").run();
    cards = [
      { id: 'phone-copy', structured: { title: 'Product demo' }, started_at: at(100), finished_at: at(60) },
      { id: 'desk-copy', structured: { title: 'Product demo and feedback' }, started_at: at(95), finished_at: at(60) },
    ];
    transcripts['phone-copy'] = jordanSegs(9, true);
    transcripts['desk-copy'] = jordanSegs(0);
    prompts.length = 0; callers.length = 0;
    replies = [JSON.stringify({ talk: { real: true, setting: 'work', with: ['Jordan'] } })];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.equal(prompts.length, 1, 'one extraction for two copies');
    assert.match(prompts[0], /Product demo and feedback/, 'the copy that tags one voice as the owner');
    assert.match(prompts[0], /^You: So um/m, 'compact transcript, not raw JSON');
    assert.match(prompts[0], /Already on the owner.s task list[\s\S]*Send Jordan the one-pager/);
    assert.deepEqual(callers, ['omi-sync']);
    const row = db.default.prepare("SELECT setting, with_names, metrics_json FROM speech_reviews WHERE conversation_id = 'desk-copy'").get() as { setting: string; with_names: string; metrics_json: string };
    assert.equal(row.setting, 'work');
    assert.equal(row.with_names, 'Jordan');
    const m = JSON.parse(row.metrics_json) as { talkShare: number; questions: number; fillers: number; repeats: number };
    assert.ok(m.talkShare > 0.5 && m.questions === 12 && m.fillers === 24 && m.repeats === 12, JSON.stringify(m));
  });

  await check('a copy that shows up a tick later is still skipped', async () => {
    cards = [{ id: 'late-copy', structured: { title: 'Demo (again)' }, started_at: at(100), finished_at: at(59) }];
    transcripts['late-copy'] = jordanSegs(2);
    prompts.length = 0;
    assert.equal(await omi.omiSyncTick(), 0);
    assert.equal(prompts.length, 0);
  });

  await check('no transcript yet: retried, not marked read, then read once Omi has it', async () => {
    cards = [{ id: 'blank', structured: { title: 'First-day onboarding' }, started_at: at(200), finished_at: at(150) }];
    transcripts.blank = { conversation: { id: 'blank', transcript_segments: [] } };
    prompts.length = 0;
    assert.equal(await omi.omiSyncTick(), 0);
    assert.equal(prompts.length, 0, 'an empty transcript is never sent to the model');
    // Omi finishes processing it: the next pass after its retry time reads it.
    omi.setOmiDeps({ ...stub, now: () => now + 31 * 60_000 });
    transcripts.blank = { conversation: { transcript_segments: [{ text: 'Robin, welcome aboard. Before Friday please fill out the conflict of interest questionnaire in the portal, and upload your I-9 documents too, then accept the HR portal invite when it arrives.', is_user: false, speaker_id: 4, start: 0, end: 9 }] } };
    replies = [JSON.stringify({ todos: [{ title: 'Fill out the conflict-of-interest questionnaire', due: null }] })];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.match(prompts[0], /The owner is Robin Park\./, 'the full name, from the profile');
    assert.match(prompts[0], /Omi often marks no one as the owner/);
    assert.ok(db.default.prepare("SELECT 1 FROM tasks WHERE title LIKE 'Fill out the conflict%'").get(), 'what the owner was asked to do is their to-do');
    omi.setOmiDeps(stub);
  });

  await check('gives up on a conversation that never gets a transcript', async () => {
    cards = [{ id: 'never', structured: { title: 'Ghost' }, started_at: at(200), finished_at: at(150) }];
    transcripts.never = { conversation: { transcript_segments: [] } };
    await omi.omiSyncTick();
    omi.setOmiDeps({ ...stub, now: () => now + 49 * 3_600_000 });
    await omi.omiSyncTick();
    omi.setOmiDeps({ ...stub, now: () => now + 50 * 3_600_000 });
    calls.length = 0;
    await omi.omiSyncTick();
    assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id' && c.args.conversation_id === 'never'), 'not asked for again');
    omi.setOmiDeps(stub);
  });

  await check("Omi's summary and its own to-dos go into the prompt as hints", async () => {
    cards = [{ id: 'onboard', structured: { title: 'Onboarding' }, started_at: at(300), finished_at: at(240) }];
    transcripts.onboard = { conversation: { structured: { overview: 'Robin was walked through onboarding: recap every Friday, service desk ticket.' }, transcript_segments: jordanSegs(0).conversation.transcript_segments.map((x) => ({ ...x, text: `${x.text} onboarding` })) } };
    actionItems = [{ conversation_id: 'onboard', description: 'Send Pat and Lee a recap every Friday' }, { conversation_id: 'other', description: 'Not this one' }];
    prompts.length = 0;
    replies = ['{}'];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.match(prompts[0], /Omi's summary of the whole conversation: Robin was walked through onboarding/);
    assert.match(prompts[0], /To-dos Omi itself noted[\s\S]*Send Pat and Lee a recap every Friday/);
    assert.doesNotMatch(prompts[0], /Not this one/);
    actionItems = [];
  });

  await check('a long meeting is read to the end, in parts, and merged without repeats', async () => {
    const segs = Array.from({ length: 300 }, (_, i) => ({ text: `Segment ${i} of the planning meeting where we walk through phase one milestones, owners and the open risks in detail for item ${i}.`, is_user: i % 2 === 0, speaker_id: i % 2, start: i * 10, end: i * 10 + 9 }));
    segs.push({ text: "I'll put together the phase two plan and send it Thursday.", is_user: true, speaker_id: 0, start: 3100, end: 3110 });
    cards = [{ id: 'long', structured: { title: 'Q4 planning' }, started_at: at(400), finished_at: at(330) }];
    transcripts.long = { conversation: { transcript_segments: segs } };
    prompts.length = 0;
    replies = [JSON.stringify({ todos: [{ title: 'Share the risk list', due: null }] }), JSON.stringify({ todos: [{ title: 'Share the risk list', due: null }, { title: 'Put together the phase two plan', due: '2026-10-08' }] })];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.equal(prompts.length, 2, 'two parts, two reads');
    assert.match(prompts[0], /part 1 of 2/);
    assert.match(prompts[1], /phase two plan and send it Thursday/, 'the end of the meeting is read');
    assert.equal((db.default.prepare("SELECT count(*) AS n FROM tasks WHERE title = 'Share the risk list'").get() as { n: number }).n, 1);
    assert.ok(db.default.prepare("SELECT 1 FROM tasks WHERE title = 'Put together the phase two plan'").get());
  });

  await check('repeated lines are sent once', async () => {
    cards = [{ id: 'echo', structured: { title: 'Phone call' }, started_at: at(500), finished_at: at(480) }];
    const line = 'We should book the venue for the cohort launch and confirm the caterer by next week.';
    transcripts.echo = { conversation: { transcript_segments: [0, 1, 2, 3].map((i) => ({ text: line, is_user: true, speaker_id: 0, start: i, end: i + 1 })).concat([{ text: 'Sounds good, I will call them after lunch today then.', is_user: false, speaker_id: 1, start: 9, end: 10 }]) } };
    prompts.length = 0;
    replies = ['{}'];
    await omi.omiSyncTick();
    assert.equal((prompts[0].match(/book the venue/g) ?? []).length, 1);
  });

  await check('the same words at a different time are not a duplicate; a fuller copy is read', () => {
    const fp = Array.from({ length: 20 }, (_, i) => `h${i}`);
    const story = { id: 'tonight', at: now, fp, start: now - 3_600_000, end: now - 3_000_000, words: 800 };
    const lastNight = { id: 'last-night', at: now, fp, start: now - 27 * 3_600_000, end: now - 26.5 * 3_600_000, words: 800 };
    assert.equal(omi.sameRecording(story, lastNight), false, 'same bedtime story, different night');
    const meeting = { id: 'full', at: now, fp, start: now - 3_600_000, end: now - 300_000, words: 6000 };
    const fragment = { id: 'frag', at: now, fp: fp.slice(0, 10), start: now - 3_600_000, end: now - 3_300_000, words: 400 };
    assert.equal(omi.sameRecording(meeting, fragment), false, 'the whole meeting is read even though a fragment was');
    assert.equal(omi.sameRecording({ ...story, id: 'desk' }, { ...story, id: 'phone' }), true, 'phone + desktop copies are still one');
  });

  await check('a conversation that grew after it was read gets its new part read', async () => {
    const segsA = Array.from({ length: 30 }, (_, i) => ({ text: `Early talk line ${i} about the roadmap and budget numbers for next quarter planning session.`, is_user: true, speaker_id: 0, start: i * 10, end: i * 10 + 9 }));
    cards = [{ id: 'grows', structured: { title: 'Evening' }, started_at: at(600), finished_at: at(540) }];
    transcripts.grows = { conversation: { transcript_segments: segsA } };
    prompts.length = 0;
    replies = ['{}'];
    assert.equal(await omi.omiSyncTick(), 1);
    const segsB = segsA.concat(Array.from({ length: 10 }, (_, i) => ({ text: `Later line ${i}: remind me to renew the car registration before the end of the month.`, is_user: true, speaker_id: 0, start: 2000 + i * 10, end: 2000 + i * 10 + 9 })));
    cards = [{ id: 'grows', structured: { title: 'Evening' }, started_at: at(600), finished_at: at(480) }];
    transcripts.grows = { conversation: { transcript_segments: segsB } };
    prompts.length = 0;
    replies = [JSON.stringify({ todos: [{ title: 'Renew the car registration', due: null }] })];
    assert.equal(await omi.omiSyncTick(), 1);
    assert.match(prompts[0], /only what was recorded after that/);
    assert.doesNotMatch(prompts[0], /Early talk line 5 /, 'the part already read is not sent again');
    assert.ok(db.default.prepare("SELECT 1 FROM tasks WHERE title = 'Renew the car registration'").get());
  });

  await check('a work meeting is never saved as media', () => {
    const r = omi.writeBack({ watched: [{ source: 'Company all-staff', topic: 'all staff meeting', takeaways: ['new policy'] }], talk: { real: true, setting: 'work', with: ['Pat'] } }, { id: 'allstaff', title: 'All staff', when: '', discarded: false });
    assert.equal(r.facts, 0);
  });

  await check('the owner is never filed as their own contact', () => {
    const r = omi.writeBack({ people: [{ name: 'Robin', note: 'x' }, { name: 'Pat Quinn', note: 'manager' }] }, { id: 'mtg', title: 'Meeting', when: '', discarded: false });
    assert.equal(r.people, 1);
  });

  await check("today is the owner's day in their timezone, not UTC", () => {
    assert.equal(omi.localYmd(Date.parse('2026-10-22T02:30:00Z')), '2026-10-21');
  });

  await check('a first name lands on the contact the owner already has', () => {
    const jordan = db.upsertPerson({ name: 'Jordan Rivera' });
    db.addInteraction({ person_id: jordan, channel: 'email', summary: 'demo follow-up', occurred_at: new Date(now - 86_400_000).toISOString() });
    db.upsertPerson({ name: 'Jordan Hughes' }); // no recent contact
    assert.equal(omi.personIdFor('Jordan'), jordan);
    assert.equal(omi.personIdFor('jordan rivera'), jordan);
    const casey = omi.personIdFor('Casey');
    assert.equal(omi.personIdFor('Casey'), casey, 'a bare name is reused, not added again');
    const sam = db.upsertPerson({ name: 'Sam Lee' });
    const sam2 = db.upsertPerson({ name: 'Sam Kay' });
    db.addInteraction({ person_id: sam, channel: 'email', summary: 'x', occurred_at: new Date(now - 86_400_000).toISOString() });
    db.addInteraction({ person_id: sam2, channel: 'email', summary: 'y', occurred_at: new Date(now - 86_400_000).toISOString() });
    assert.ok(![sam, sam2].includes(omi.personIdFor('Sam')), 'two recent Sams: not guessed');
  });

  await check('two recent Jordans: the one the owner talks to most, never a different Jordan with their own number', () => {
    const at = (d: number) => new Date(now - d * 86_400_000).toISOString();
    const lee = db.upsertPerson({ name: 'Jordan Lee' });
    for (const d of [1, 2, 3, 5]) db.addInteraction({ person_id: lee, channel: 'email', summary: 'work', occurred_at: at(d) });
    const park = db.upsertPerson({ name: 'Jordan Park' });
    db.addInteraction({ person_id: park, channel: 'in-person', summary: 'met once', occurred_at: at(2) });
    const other = db.upsertPerson({ name: 'Jordan', phones: ['+12025550142'] });
    assert.equal(omi.personIdFor('Jordan'), lee);
    db.addInteraction({ person_id: park, channel: 'in-person', summary: 'again', occurred_at: at(1) });
    const guess = omi.personIdFor('Jordan');
    assert.ok(![lee, park, other].includes(guess), 'close call: a new placeholder, not the Jordan with their own number');
  });

  await check('merging duplicates moves conversations, facts, emails and phones to one record', () => {
    const keep = db.upsertPerson({ name: 'Casey Morgan', emails: ['casey@example.org'] });
    const dup1 = db.upsertPerson({ name: 'Casey Dup' });
    const dup2 = db.upsertPerson({ name: 'Casey Dup Two', phones: ['+12025550100'] });
    db.addInteraction({ person_id: dup1, channel: 'in-person', summary: 'one-on-one', ref: 'omi:x', occurred_at: new Date(now).toISOString() });
    db.addInteraction({ person_id: dup2, channel: 'imessage', summary: 'text', occurred_at: new Date(now).toISOString() });
    const r = db.mergePeople(keep, [dup1, dup2]);
    assert.deepEqual([r.merged, r.interactions], [2, 2]);
    assert.equal(db.findPersonByPhone('+12025550100')?.id, keep);
    assert.equal(db.getPersonById(dup1), undefined);
    const other = db.upsertPerson({ name: 'Casey Elsewhere', phones: ['+12025550177'] });
    db.addInteraction({ person_id: other, channel: 'in-person', summary: 'work check-in', ref: 'omi:work', occurred_at: new Date(now).toISOString() });
    db.addInteraction({ person_id: other, channel: 'imessage', summary: 'their own text', ref: 'imessage:1', occurred_at: new Date(now).toISOString() });
    assert.equal(db.movePersonRecords(other, keep, ['omi:work']), 1);
  });

  await check('household members land on one record each, whatever Omi hears', () => {
    const dana = db.upsertPerson({ name: 'Dana Ellis' });
    db.upsertPerson({ name: 'Dana Keller' }); // someone else with the same first name
    assert.equal(omi.personIdFor('Dana'), dana);
    const kit = omi.personIdFor('Kit');
    assert.equal(omi.personIdFor('Kip'), kit);
    assert.equal(omi.personIdFor('Kitt'), kit);
    assert.match(omi.householdContext(), /Kit \(also heard as Kip, Kitt\), son/);
  });

  await check('lookup tools: read-only, and only for the owner', async () => {
    const mk = (name: string) => ({ definition: { name, description: '', input_schema: { type: 'object' as const } }, handler: async () => 'data' });
    const tools = ownerOnlyReadTools([mk('mcp_omi_get_conversations'), mk('mcp_omi_search_memories'), mk('mcp_omi_delete_memory'), mk('mcp_omi_create_action_item')]);
    assert.deepEqual(tools.map((t) => t.definition.name), ['mcp_omi_get_conversations', 'mcp_omi_search_memories']);
    assert.equal(await tools[0].handler({}, { groupKey: 'admin', userId: getOwner().id }), 'data');
    assert.equal(await tools[0].handler({}, { groupKey: 'admin', userId: 'someone-else' }), 'This is private to the owner.');
    assert.equal(await tools[0].handler({}, { groupKey: 'home' }), 'This is private to the owner.');
  });

  await check('REST transcript: speaker and "you" come from participants by speaker_key', () => {
    const segs = parseSegments(JSON.stringify({
      id: 'r', participants: [{ speaker_key: 'c0', speaker_id: null, is_user: true }, { speaker_key: 'c3', speaker_id: null, is_user: false }],
      transcript_segments: [
        { text: 'I will send the deck.', speaker_key: 'c0', speaker_id: null, start: 0, end: 2 },
        { text: 'Great, thanks.', speaker_key: 'c3', speaker_id: null, start: 2, end: 3 },
      ],
    }));
    assert.deepEqual(segs.map((x) => [x.isUser, x.speaker]), [[true, 0], [false, 3]]);
    // MCP lines carry is_user themselves; that still wins.
    const mcp = parseSegments(JSON.stringify({ conversation: { participants: [{ speaker_key: 'c1', is_user: true }], transcript_segments: [{ text: 'Hi', is_user: false, speaker_key: 'c1', speaker_id: 2 }] } }));
    assert.deepEqual(mcp.map((x) => [x.isUser, x.speaker]), [[false, 2]]);
  });

  await check('omiConversationRest: the REST URL with the key; null on errors, a bad shape, or no key', async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const fake = (status: number, body: string) => (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: String((init?.headers as Record<string, string>)?.Authorization) });
      return new Response(body, { status });
    }) as typeof fetch;
    assert.equal(await omi.omiConversationRest('abc', fake(200, '{}')), null, 'no key → no request');
    assert.equal(seen.length, 0);
    process.env.OMI_MCP_KEY = 'omi_test_key';
    try {
      const body = JSON.stringify({ id: 'abc', transcript_segments: [{ text: 'hi' }] });
      assert.equal(await omi.omiConversationRest('abc', fake(200, body)), body);
      assert.deepEqual(seen[0], { url: 'https://api.omi.me/v1/mcp/conversations/abc?include_transcript=true', auth: 'Bearer omi_test_key' });
      assert.equal(await omi.omiConversationRest('abc', fake(500, 'oops')), null);
      assert.equal(await omi.omiConversationRest('abc', fake(404, '{"detail":"not found"}')), null);
      assert.equal(await omi.omiConversationRest('abc', fake(200, '{"id":"abc"}')), null, 'no transcript_segments');
      assert.equal(await omi.omiConversationRest('abc', fake(200, 'not json')), null);
      const boom = (async () => { throw new Error('network down'); }) as typeof fetch;
      assert.equal(await omi.omiConversationRest('abc', boom), null);
    } finally { process.env.OMI_MCP_KEY = ''; }
  });

  await check("Omi's 429: one busy marker for everyone, waits that grow, nothing sent meanwhile", async () => {
    const limit = await import('../src/lib/omi-limit.js');
    const { setMemory: set } = await import('../src/db.js');
    const reset = () => { set('omi', 'busy_until', '0'); set('omi', 'busy_streak', '0'); };
    reset();
    let fetched = 0;
    const busy = (async () => { fetched++; return new Response('Too Many', { status: 429, headers: { 'Retry-After': '120' } }); }) as typeof fetch;
    process.env.OMI_MCP_KEY = 'omi_test_key';
    try {
      const t0 = Date.now();
      assert.equal(await omi.omiConversationRest('abc', busy), null);
      const until = limit.omiBusyUntil();
      assert.ok(until >= t0 + 119_000 && until <= Date.now() + 121_000, 'Retry-After respected');
      assert.equal(await omi.omiConversationRest('abc', busy), null);
      assert.equal(fetched, 1, 'nothing sent while busy');
      await assert.rejects(() => omi.omiCall('get_conversations', {}), limit.OmiBusyError, 'MCP waits too');
    } finally { process.env.OMI_MCP_KEY = ''; }
    reset();
    const now = 1_000_000;
    const waits = [1, 2, 3, 4, 5].map(() => { const u = limit.noteOmi429(null, now) - now; set('omi', 'busy_until', '0'); return u / 60_000; });
    assert.deepEqual(waits, [10, 20, 40, 60, 60]);
    limit.noteOmiOk();
    assert.equal(limit.noteOmi429(null, now) - now, 10 * 60_000, 'a reply resets the streak');
    assert.equal(limit.isRateLimit(new Error('Streamable HTTP error: <title>429</title>429 Too Many Requests')), true);
    assert.equal(limit.isRateLimit(new Error('network down')), false);
    reset();
  });

  await check('a busy Omi keeps what was already read; the pass is capped and goes newest first', async () => {
    const { OmiBusyError } = await import('../src/lib/omi-limit.js');
    const { getMemory: get, setMemory: put } = await import('../src/db.js');
    const base = Date.parse('2026-11-01T02:00:00Z');
    const iso = (h: number) => new Date(base - h * 3_600_000).toISOString();
    const body = (who: string) => JSON.stringify({ id: who, transcript_segments: Array.from({ length: 30 }, (_, i) => ({ text: `This is ${who} talking about plan number ${i} for a while longer than usual.`, is_user: i % 2 === 0, speaker_id: i % 2, start: i * 5, end: i * 5 + 4 })) });
    const convs = ['busy-old', 'busy-mid', 'busy-new'].map((id, i) => ({ id, structured: { title: id }, started_at: iso(6 - i * 2), finished_at: iso(5.5 - i * 2) }));
    const before = get('omi', 'seen_conversations');
    const order: string[] = [];
    let refuse = true;
    omi.setOmiDeps({
      now: () => base,
      call: async (tool) => (tool === 'get_conversations' ? JSON.stringify({ conversations: convs }) : tool === 'get_people' ? '{}' : '{"action_items":[]}'),
      rest: async (id) => {
        order.push(id);
        if (refuse && id === 'busy-mid') throw new OmiBusyError(base + 600_000);
        return body(id);
      },
      extract: async () => JSON.stringify({ talk: { real: false } }),
    });
    assert.equal(await omi.omiSyncTick(), 1, 'the one read before the 429 is saved');
    assert.deepEqual(order, ['busy-new', 'busy-mid'], 'newest first, stops at the 429');
    const seen = JSON.parse(get('omi', 'seen_conversations') ?? '[]') as string[];
    assert.ok(seen.includes('busy-new') && !seen.includes('busy-mid') && !seen.includes('busy-old'));
    refuse = false;
    order.length = 0;
    process.env.OMI_MAX_READS_PER_PASS = '1';
    assert.equal(await omi.omiSyncTick(), 1, 'the cap holds');
    assert.deepEqual(order, ['busy-mid']);
    delete process.env.OMI_MAX_READS_PER_PASS;
    order.length = 0;
    assert.equal(await omi.omiSyncTick(), 1);
    assert.deepEqual(order, ['busy-old'], 'the rest come next pass');
    put('omi', 'seen_conversations', before ?? '[]');
    omi.setOmiDeps(null);
  });

  await check('a 900-segment meeting is read over REST, to the end; MCP when REST fails', async () => {
    const longMeeting = (id: string, topic = 'roadmap') => JSON.stringify({
      id, structured: { overview: 'AI team weekly' },
      participants: [{ speaker_key: 'c0', is_user: true }, { speaker_key: 'c1', is_user: false }],
      transcript_segments: Array.from({ length: 900 }, (_, i) => ({ text: `Point ${i} on the ${topic}, item number ${i} of the plan for ${id}.`, speaker_key: i % 2 ? 'c1' : 'c0', start: i * 4, end: i * 4 + 3 })),
    });
    const restAsked: string[] = [];
    omi.setOmiDeps({ ...stub, rest: async (id) => { restAsked.push(id); return id === 'long1' ? longMeeting(id) : null; } });
    try {
      cards = [{ id: 'long1', title: 'AI team weekly', started_at: '2026-10-02T13:00:00Z', finished_at: '2026-10-02T14:00:00Z' }];
      calls.length = 0; prompts.length = 0; replies = [];
      assert.equal(await omi.omiSyncTick(), 1);
      assert.deepEqual(restAsked, ['long1']);
      assert.ok(!calls.some((c) => c.tool === 'get_conversation_by_id'), 'no MCP read when REST answered');
      assert.ok(prompts.length >= 2 && prompts.length <= 5, `read in parts (${prompts.length})`);
      assert.match(prompts[prompts.length - 1], /Point 899 on the roadmap/, 'the last minute is read');
      assert.ok(!prompts.some((p) => p.includes('[transcript cut here]')));

      // REST down: the MCP read is used, same as before.
      transcripts.long2 = JSON.parse(longMeeting('long2', 'hiring budget'));
      cards = [{ id: 'long2', title: 'Other meeting', started_at: '2026-10-02T16:00:00Z', finished_at: '2026-10-02T17:00:00Z' }];
      calls.length = 0;
      assert.equal(await omi.omiSyncTick(), 1);
      assert.ok(calls.some((c) => c.tool === 'get_conversation_by_id' && c.args.conversation_id === 'long2'), 'fell back to MCP');
    } finally { omi.setOmiDeps(stub); }
  });

  const q = db.default as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => unknown } };
  const speech = (t: string) => ({ conversation: { transcript_segments: [{ text: t, is_user: true, speaker_id: 0, start: 0, end: 30 }] } });
  const long = 'We went over the results and what happens next with the whole thing in plenty of detail so that everybody understood it and could say what they thought about it before we finished up today.';
  const tick = async (cs: unknown[], rs: unknown[]) => { cards = cs; replies = rs.map((r) => JSON.stringify(r)); return omi.omiSyncTick(); };
  const factsOf = (id: string) => q.prepare('SELECT subject, predicate, object, fact_type, sensitive, person_id, valid_until FROM facts WHERE source_ref = ? ORDER BY id').all(`omi:${id}`) as Array<{ subject: string; predicate: string; object: string; fact_type: string; sensitive: number; person_id: number | null; valid_until: string | null }>;

  await check('what is true now is kept, private and linked; a bad kind is not', async () => {
    const id = db.upsertPerson({ name: 'Riley Stone', phones: ['202-555-0101'] });
    transcripts.now1 = speech(long);
    await tick([{ id: 'now1', title: 'Doctor', started_at: at(300), finished_at: at(240) }], [{
      people: [{ name: 'Riley Stone', note: 'the visit' }],
      current: [
        { about: 'Riley', person: 'Riley Stone', kind: 'diagnosis', text: 'Riley has a stress fracture in the left foot and needs a boot for six weeks.' },
        { about: 'the house', kind: 'plan', text: 'The roof gets replaced the week of November 16.' },
        { about: 'x', kind: 'gossip', text: 'This kind does not exist anywhere.' },
      ],
    }]);
    const got = factsOf('now1');
    assert.deepEqual(got.map((f) => f.predicate), ['diagnosis', 'plan']);
    assert.ok(got.every((f) => f.fact_type === 'current' && f.sensitive === 1));
    assert.equal(got[0].person_id, id);
    assert.ok(got[1].valid_until, 'a plan ages out');
    assert.match(prompts[prompts.length - 1], /"current"/);
    transcripts.now2 = speech(long);
    await tick([{ id: 'now2', title: 'Doctor again', started_at: at(600), finished_at: at(580) }], [{ current: [{ about: 'riley', kind: 'diagnosis', text: 'Riley has a stress fracture in the left foot and needs a boot for six weeks.' }] }]);
    assert.equal(factsOf('now2').length, 0, 'heard twice, kept once');
  });

  await check('a decision needs a choice; a show or video keeps only its useful notes; someone else\'s to-do is not the owner\'s', async () => {
    transcripts.dec1 = speech(long);
    await tick([{ id: 'dec1', title: 'Budget', started_at: at(900), finished_at: at(890) }], [{ decisions: [{ subject: 'vendor', text: 'the vendor call happened on Tuesday' }, { subject: 'vendor', text: 'go with Example Payroll for payroll', chose: 'Example Payroll' }] }]);
    assert.deepEqual(factsOf('dec1').map((f) => f.object), ['go with Example Payroll for payroll']);
    transcripts.tv1 = speech(long);
    await tick([{ id: 'tv1', title: 'Crime drama', started_at: at(1200), finished_at: at(1190) }], [{
      todos: [{ title: 'Lock down the yard', due: null }],
      commitments: [{ counterpart: 'Captain Reyes', text: 'He said he would lock down the yard.' }],
      decisions: [{ subject: 'yard', text: 'lock it down', chose: 'lockdown' }],
      current: [{ about: 'the yard', kind: 'plan', text: 'The yard is in lockdown tonight.' }],
      people: [{ name: 'Captain Reyes' }],
      watched: [{ source: 'a talk on roofing', topic: 'roof flashing', takeaways: ['use step flashing at walls'] }],
      talk: { real: false, setting: 'other', with: [], media: true },
    }]);
    assert.deepEqual(factsOf('tv1').filter((f) => f.fact_type !== 'reference'), []);
    assert.ok(!q.prepare("SELECT 1 FROM tasks WHERE title = 'Lock down the yard'").get());
    assert.ok(!q.prepare("SELECT 1 FROM people WHERE name = 'Captain Reyes'").get());
    assert.ok(q.prepare("SELECT 1 FROM facts WHERE source = 'omi-media' AND source_ref = 'omi:tv1'").get(), 'clearly useful media stays');
    transcripts.adv1 = speech(long);
    await tick([{ id: 'adv1', title: 'Advice call', started_at: at(1500), finished_at: at(1490) }], [{ todos: [{ title: 'Talk to the seed investors about the bridge', due: null, who: 'Dana' }, { title: 'Send Dana the intro to the accountant', due: null, who: 'owner' }] }]);
    assert.ok(!q.prepare("SELECT 1 FROM tasks WHERE title LIKE 'Talk to the seed%'").get(), 'the other founder\'s');
    assert.ok(q.prepare("SELECT 1 FROM tasks WHERE title = 'Send Dana the intro to the accountant'").get());
  });

  await check('linking: one person for sure, or no link', async () => {
    const touch = (id: number, ref: string, when = '2026-10-01 12:00:00') => db.addInteraction({ person_id: id, channel: 'in-person', summary: 'x', ref, occurred_at: when });
    const mira1 = db.upsertPerson({ name: 'Mira Alpha', phones: ['202-555-0102'] });
    const mira2 = db.upsertPerson({ name: 'Mira Beta', phones: ['202-555-0103'] });
    const tess = db.upsertPerson({ name: 'Tess Gamma', phones: ['202-555-0104'] });
    touch(mira1, 'a1'); touch(mira2, 'a2'); touch(tess, 'a3');
    assert.equal(omi.linkPerson('Tess'), tess, 'the one recent Tess');
    assert.equal(omi.linkPerson('Mira'), null, 'two recent Miras: no guess');
    assert.equal(omi.linkPerson('Mira', new Set([mira2])), mira2, 'the one who was in the conversation');
    assert.equal(omi.linkPerson('Mira', new Set([mira1, mira2])), null, 'both in the room: no guess');
    assert.equal(omi.linkPerson('Mira Beta'), mira2);
    const old = db.upsertPerson({ name: 'Otto Delta', phones: ['202-555-0105'] });
    touch(old, 'a4', '2025-01-01 12:00:00');
    assert.equal(omi.linkPerson('Otto'), null, 'first name, no context');
    for (const junk of ['omi', 'Assistant', 'unknown', 'Unknown restaurant staff', 'the plumber', 'Robin', 'Robin Park', 'at', '']) assert.equal(omi.linkPerson(junk), null, junk);
    q.prepare('INSERT INTO people (name) VALUES (?), (?)').run('Twin Sameas', 'Twin Sameas');
    assert.equal(omi.linkPerson('Twin Sameas'), null, 'duplicate records: no guess');
    const f = db.saveFact({ subject: 'Twin Sameas', predicate: 'likes', object: 'tea' });
    assert.equal((q.prepare('SELECT person_id FROM facts WHERE id = ?').get(f) as { person_id: number | null }).person_id, null, 'nor by the saver');
    const before = (q.prepare('SELECT count(*) AS n FROM people').get() as { n: number }).n;
    omi.linkPerson('Nobody Known');
    assert.equal((q.prepare('SELECT count(*) AS n FROM people').get() as { n: number }).n, before, 'never makes a record');
    const beta = db.saveFact({ subject: 'Mira Beta', predicate: 'x', object: 'y', person_id: null });
    assert.equal((q.prepare('SELECT person_id FROM facts WHERE id = ?').get(beta) as { person_id: number | null }).person_id, null, 'explicit null stays unlinked');
    transcripts.link1 = speech(long);
    await tick([{ id: 'link1', title: 'Call', started_at: at(1800), finished_at: at(1790) }], [{
      people: [{ name: 'Mira Alpha', note: 'catch up' }],
      commitments: [{ counterpart: 'Mira', text: 'Send Mira the signed lease.' }],
      decisions: [{ subject: 'lease', person: 'Mira', text: 'sign the two year lease with Mira', chose: 'two years' }],
    }]);
    assert.deepEqual(factsOf('link1').map((x) => x.person_id), [mira1, mira1]);
  });

  await check('real conversations come first; empty ones wait their turn, are not re-read in a loop, and are given up', async () => {
    const empties = Array.from({ length: 14 }, (_, i) => ({ id: `e${i}`, title: 'Fragment', started_at: at(60 + i), finished_at: at(50 + i) }));
    for (const e of empties) transcripts[e.id] = { conversation: { transcript_segments: [] } };
    const reals = Array.from({ length: 3 }, (_, i) => ({ id: `r${i}`, title: 'Real', started_at: at(2500 + 500 * i), finished_at: at(2400 + 500 * i) }));
    for (const r of reals) transcripts[r.id] = speech(`${long} Number ${r.id}.`);
    const asked = () => calls.filter((c) => c.tool === 'get_conversation_by_id').map((c) => String(c.args.conversation_id));
    const atTime = (plus: number) => omi.setOmiDeps({ ...stub, now: () => now + plus });
    try {
      calls.length = 0;
      await tick([...empties, ...reals], [{}, {}, {}]);
      assert.equal(asked().length, 12);
      // First pass: nothing known yet, so newest first, and the fragments use it up.
      calls.length = 0;
      await tick([...empties, ...reals], [{}, {}, {}]);
      assert.ok(reals.every((r) => asked().includes(r.id)), 'the second pass reaches the real ones first');
      assert.ok(asked().filter((id) => /^e\d$|^e1\d$/.test(id)).length <= 9);
      const stuck = () => JSON.parse(db.getMemory('omi', 'awaiting_transcript') ?? '{}') as Record<string, { tries: number; next: number }>;
      assert.ok(Object.values(stuck()).every((w) => w.tries === 1 && w.next === now + 30 * 60_000));
      calls.length = 0;
      await tick([...empties, ...reals], []);
      assert.deepEqual(asked(), [], 'not due yet: no reads at all');
      let total = 0;
      for (let h = 1; h < 48; h += 2) { atTime(h * 3_600_000); calls.length = 0; await tick(empties, []); total += asked().length; }
      assert.ok(total <= 14 * 7, `bounded: ${total} reads in two days, not hundreds`);
      atTime(49 * 3_600_000);
      await tick(empties, []);
      await tick(empties, []);
      assert.deepEqual(Object.keys(stuck()), [], 'all given up');
      calls.length = 0;
      await tick(empties, []);
      assert.deepEqual(asked(), [], 'and never asked for again');
    } finally { omi.setOmiDeps(stub); }
  });

  await check('a conversation that stays empty is given up after a bounded number of tries', async () => {
    process.env.OMI_AWAIT_MAX_TRIES = '2';
    try {
      cards = [{ id: 'twice', title: 'Blank', started_at: at(400), finished_at: at(390) }];
      transcripts.twice = { conversation: { transcript_segments: [] } };
      await omi.omiSyncTick();
      omi.setOmiDeps({ ...stub, now: () => now + 31 * 60_000 });
      await omi.omiSyncTick();
      assert.ok(db.getMemory('omi', 'seen_conversations')?.includes('twice'));
      assert.ok(!db.getMemory('omi', 'awaiting_transcript')?.includes('twice'));
    } finally { delete process.env.OMI_AWAIT_MAX_TRIES; omi.setOmiDeps(stub); }
  });

  await check('a stuck one from the old queue, or past the listing window, is still read by id; gone from Omi counts as a try', async () => {
    db.setMemory('omi', 'awaiting_transcript', JSON.stringify({ oldreal: now - 6 * 86_400_000, oldgone: now - 6 * 86_400_000 }));
    transcripts.oldreal = { conversation: { id: 'oldreal', structured: { title: 'Old real call' }, started_at: '2026-09-27T15:00:00Z', finished_at: '2026-09-27T15:30:00Z', transcript_segments: speech(long).conversation.transcript_segments } };
    const failing = { ...stub, call: async (tool: string, args: Record<string, unknown>) => {
      if (tool === 'get_conversation_by_id' && args.conversation_id === 'oldgone') throw new omi.OmiError('Omi get_conversation_by_id failed: not found');
      return stub.call!(tool, args);
    } };
    omi.setOmiDeps(failing);
    try {
      prompts.length = 0;
      assert.equal(await tick([], [{ commitments: [{ counterpart: 'Jordan Example', text: 'Send the old report to Jordan.' }] }]), 1, 'read even with nothing new listed');
      assert.match(prompts[0], /"Old real call", 2026-09-27/);
      assert.match(prompts[0], /today \(2026-09-27\)/, 'dated from its own day');
      assert.equal(factsOf('oldreal').length, 1);
      assert.deepEqual(Object.keys(JSON.parse(db.getMemory('omi', 'awaiting_transcript') ?? '{}')), [], 'both cleared');
    } finally { omi.setOmiDeps(stub); }
  });

  console.log(`\nOmi tests passed: ${passed} checks.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
