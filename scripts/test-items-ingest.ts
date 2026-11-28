// Signals in → items (src/items/{signals,extract,link,ingest,ingest-live,maybe}.ts): the extractor's quote check, the
// linker's veto, event key and thresholds, closing on proof (the money replay), rules-only rows, maybes that never reach
// the owner's list, the owner's "done", and the live pass in off / log / on modes with its daily caps.
// Isolated DB, stand-in models only (no model calls), made-up people and 555 numbers.
//   npm run test:items-ingest
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-items-ingest-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
delete process.env.ITEMS_ENABLED;
delete process.env.ITEMS_INGEST_LIVE;
delete process.env.ITEMS_LINK_VOTES;

const dbm = await import('../src/db.js');
const db = dbm.default;
const ex = await import('../src/items/extract.js');
const lk = await import('../src/items/link.js');
const ing = await import('../src/items/ingest.js');
const live = await import('../src/items/ingest-live.js');
const mb = await import('../src/items/maybe.js');
const { loadSignal } = await import('../src/items/signals.js');
const { ensureItems } = await import('../src/items/store.js');
const { applyCommand } = await import('../src/items/apply.js');
const I = await import('../src/people/identity.js');
const E = await import('../src/memory/episodes.js');
const jobs = await import('../src/jobs.js');
const { getOwner } = await import('../src/config.js');
type Signal = import('../src/items/signals.js').Signal;
type Extraction = import('../src/items/extract.js').Extraction;

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
ensureItems(); E.ensureEpisodes();
// No real model is ever called: a call that reaches one fails the test.
ex.setExtractModel(async () => { throw new Error('the extract model must be stubbed'); });
lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });

const MOM = '+12025550101';
const BANK = '12345';
const mom = dbm.upsertPerson({ name: 'Alex Rivera', phones: [MOM], relationship: 'mother' });
dbm.upsertPerson({ name: 'Jordan Lee', phones: ['+12025550102'] });
I.seedIdentity();
const MOM_ID = `people:${mom}`;
const text = (id: number, chat: string, dir: 'in' | 'out', body: string, ts: string) =>
  db.prepare('INSERT INTO imessage_log (id, chat_id, sender, direction, text, ts) VALUES (?, ?, ?, ?, ?, ?)').run(id, chat, dir === 'out' ? 'me' : chat, dir, body, ts);
const wipe = () => { for (const t of ['item_events', 'item_evidence', 'item_duties', 'item_labels', 'items']) db.exec(`DELETE FROM ${t}`); try { db.exec('DELETE FROM item_proofs'); } catch { /* none yet */ } };
const stateOf = (id: string) => (db.prepare('SELECT state FROM items WHERE id = ?').get(id) as { state: string }).state;
const itemCount = () => (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;

text(1, MOM, 'in', 'Sending you 150 for the concert tickets.', '2026-11-19T13:41:00.000Z');
text(2, BANK, 'in', 'Zelle message from Example Bank @ 1-877-555-0100. ALEX RIVERA sent you $150.00. "tickets"', '2026-11-19T13:42:00.000Z');
text(3, MOM, 'in', 'Let me know you got it !!', '2026-11-19T13:43:00.000Z');
text(4, MOM, 'out', 'Got it, thank you!', '2026-11-19T13:44:00.000Z');

// A stand-in extractor: the money ask is one item with a money duty and a reply duty; the nudge repeats it.
const fake = async (s: Signal): Promise<Extraction> => {
  if (/Sending you 150/.test(s.text)) return { fyi: false, dropped: [], items: [{ kind: 'request_to_me', title: 'Check the ticket money from Mom', reply_only: false, owner: 'owner', counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: false, quote: 'Sending you 150',
    money: { amount: 150, currency: 'USD', direction: 'to_me' }, duties: [{ kind: 'primary', label: 'Money from Mom arrived', slots: { amount: '150 USD', channel: 'Zelle' } }, { kind: 'reply', label: 'Tell Mom it arrived', slots: {} }] }] };
  if (/Let me know/.test(s.text)) return { fyi: false, dropped: [], items: [{ kind: 'request_to_me', title: 'Check the ticket money from Mom', reply_only: false, owner: 'owner', counterparty: 'Mom', needs_job: false, is_nudge: true, maybe: false, quote: 'Let me know you got it', duties: [] }] };
  return { fyi: true, dropped: [], items: [] };
};
const noModel = async (): Promise<Extraction> => { throw new Error('the model must not be called'); };

await check('the quote check: an item whose words are not in the message is dropped', async () => {
  assert.equal(ex.quoted('did the Zelle come through', 'Did the  Zelle come through??'), true);
  assert.equal(ex.quoted('pay the lawyer', 'did the Zelle come through'), false);
  ex.setExtractModel(async () => '{"fyi": false, "items": [{"kind": "request_to_me", "title": "Pay the lawyer", "quote": "pay the lawyer now", "duties": []}]}');
  const r = await ex.extractItems({ ref: 'x', at: '2026-11-19T00:00:00Z', text: 'did the Zelle come through', from: MOM, source: 'person', chat: MOM, channel: 'sms', keys: [] });
  assert.deepEqual(r.items, []);
  assert.equal(r.dropped[0].why, 'quote not in the message');
  ex.setExtractModel(async () => { throw new Error('the extract model must be stubbed'); });
});
await check('the slot veto: amount, currency, money direction and merchant mismatches block a match', () => {
  assert.match(lk.veto({ amount: 25 }, { amount: '49.82 USD' })!, /amount/);
  assert.equal(lk.veto({ amount: 2000 }, { amount: '2000 USD' }), null);
  assert.match(lk.veto({ currency: 'EUR' }, { amount: '20 USD' })!, /currency/);
  assert.match(lk.veto({ direction: 'from_me' }, { direction: 'to_me' })!, /direction/);
  assert.match(lk.veto({ merchant: 'Example Books' }, { merchant: 'Sample Hosting' })!, /merchant/);
});
await check('the money replay: ask → bank alert closes the money duty with no model → nudge → the owner\'s reply closes it', async () => {
  const s1 = await ing.ingest(loadSignal('imessage_log:1')!, { extract: fake });
  assert.equal(s1[0].action, 'create');
  const item = s1[0].item!;
  assert.equal((db.prepare('SELECT counterparty_entity_id AS c FROM items WHERE id = ?').get(item) as { c: string }).c, MOM_ID, 'the sender is who it is with');
  const linkBefore = lk.linkCalls;
  const s2 = await ing.ingest(loadSignal('imessage_log:2')!, { extract: fake });
  assert.equal(s2[0].action, 'close_duty');
  assert.equal(s2[0].duty, 'primary');
  assert.match(s2[0].why, /^Closed because: bank alert 13:42 \(\$150 from ALEX RIVERA\)$/);
  assert.equal(lk.linkCalls, linkBefore, 'the alert used no model');
  assert.equal(stateOf(item), 'needs_you', 'still open: tell Mom');
  const s3 = await ing.ingest(loadSignal('imessage_log:3')!, { extract: fake });
  assert.equal(s3[0].action, 'nudge');
  assert.equal(itemCount(), 1, 'a nudge never makes a new item');
  await ing.ingest(loadSignal('imessage_log:4')!, { extract: fake });
  assert.equal(stateOf(item), 'done');
  const why = (db.prepare("SELECT reason FROM item_events WHERE item_id = ? AND type != 'created' ORDER BY seq").all(item) as Array<{ reason: string }>).map((r) => r.reason);
  assert.ok(why.some((w) => /bank alert/.test(w)) && why.some((w) => /reply in the thread/.test(w)));
});
await check('the same replay with the alert run rules only: the duty still closes, no model', async () => {
  wipe();
  const item = (await ing.ingest(loadSignal('imessage_log:1')!, { extract: fake }))[0].item!;
  const x0 = ex.extractCalls, l0 = lk.linkCalls;
  const s2 = await ing.ingest(loadSignal('imessage_log:2')!, { rulesOnly: true, extract: noModel });
  assert.equal(s2[0].action, 'close_duty'); assert.equal(s2[0].duty, 'primary');
  await ing.ingest(loadSignal('imessage_log:4')!, { rulesOnly: true, extract: noModel });
  assert.equal(ex.extractCalls, x0); assert.equal(lk.linkCalls, l0);
  assert.equal(stateOf(item), 'done');
});
await check('an alert that comes before the ask is kept and claimed when the ask arrives', async () => {
  wipe();
  text(10, BANK, 'in', 'Zelle message from Example Bank. ALEX RIVERA sent you $150.00.', '2026-11-20T10:00:00.000Z');
  text(11, MOM, 'in', 'Sending you 150 for the concert tickets.', '2026-11-20T11:20:00.000Z');
  const a = await ing.ingest(loadSignal('imessage_log:10')!, { extract: fake });
  assert.equal(a[0].action, 'proof_kept');
  const b = await ing.ingest(loadSignal('imessage_log:11')!, { extract: fake });
  assert.deepEqual(b.map((x) => [x.action, x.duty ?? null]), [['create', null], ['close_duty', 'primary']]);
});
await check('thresholds: a pick below the bar makes a new item; no candidates means no model call', async () => {
  lk.setLinkModel(async () => '{"pick": 1, "effect": "update", "confidence": 0.5, "why": "maybe"}');
  const sig: Signal = { ref: 'imessage_log:11', at: '2026-11-21T00:00:00.000Z', text: 'ticket money', from: MOM, source: 'person', chat: MOM, channel: 'sms', keys: [] };
  const r = await lk.link(sig, null, { load: () => null, personOf: ing.personOf });
  assert.equal(r.item, null);
  assert.ok(r.tier === 5 || r.tier === 0);
  const calls = lk.linkCalls;
  const none = await lk.link({ ...sig, from: '+12025550199', chat: '+12025550199', text: 'zzz' }, null, { load: () => null, personOf: () => null });
  assert.equal(none.item, null);
  assert.equal(lk.linkCalls, calls, 'no candidates, no model');
  lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });
});
await check("a reply duty by default: a person's ask gets one; institutions, maybes and the owner's own asks do not", () => {
  const base = { kind: 'request_to_me' as const, title: 'Send Mom the photos', reply_only: false, owner: 'owner' as const, counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: false, quote: 'x', duties: [{ kind: 'primary' as const, label: 'Photos sent', slots: {} }] };
  assert.deepEqual(ex.withReply(base, { source: 'person' }).duties.map((d) => d.kind), ['primary', 'reply']);
  assert.equal(ex.withReply(base, { source: 'institution' }).duties.length, 1);
  assert.equal(ex.withReply({ ...base, maybe: true }, { source: 'person' }).duties.length, 1);
  assert.equal(ex.withReply(base, { source: 'owner' }).duties.length, 1);
  assert.equal(ex.withReply(ex.withReply(base, { source: 'person' }), { source: 'person' }).duties.length, 2, 'never two replies');
});
await check("a maybe is kept as proposed and never reaches the owner's list; a real ask on it makes it real", async () => {
  wipe();
  text(20, MOM, 'in', "It's going to pour later, grab an umbrella", '2026-11-21T10:00:00.000Z');
  text(21, MOM, 'in', 'Did you get the rain boots for the trip? Tell me', '2026-11-21T11:00:00.000Z');
  const maybeFake = async (s: Signal): Promise<Extraction> => /umbrella/.test(s.text)
    ? { fyi: false, dropped: [], items: [{ kind: 'request_to_me', title: 'Take an umbrella', reply_only: false, owner: 'owner', counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: true, quote: 'grab an umbrella', duties: [] }] }
    : { fyi: false, dropped: [], items: [{ kind: 'question_to_me', title: 'Get rain boots for the trip', reply_only: false, owner: 'owner', counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: false, quote: 'rain boots', duties: [{ kind: 'reply', label: 'Tell Mom', slots: {} }] }] };
  const a = await ing.ingest(loadSignal('imessage_log:20')!, { extract: maybeFake });
  assert.equal(stateOf(a[0].item!), 'proposed');
  assert.ok(!jobs.openItems().some((o) => o.key === `item:${a[0].item}`), 'not in whats_going_on, the check-ins or the waiting block');
  assert.ok(mb.openMaybes().some((m) => m.id === a[0].item));
  lk.setLinkModel(async () => '{"pick": 1, "effect": "update", "confidence": 0.9, "why": "same: the rain"}');
  await ing.ingest(loadSignal('imessage_log:21')!, { extract: maybeFake });
  assert.equal(stateOf(a[0].item!), 'needs_you');
  assert.ok(jobs.openItems().some((o) => o.key === `item:${a[0].item}` && o.status === 'waiting_on_you'), 'now on the list, waiting on the owner');
  lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });
  const r = mb.maybeRate(40, '2026-11-21T00:00:00.000Z', '2026-11-22T00:00:00.000Z');
  assert.equal(r.maybes, 1); assert.equal(r.flag, false);
});
await check('false close guard: a bank alert never closes an item with no money; a counter-offer waits on them', async () => {
  wipe();
  text(30, BANK, 'in', 'Zelle message from Example Bank. ALEX RIVERA sent you $1,000.00.', '2026-11-25T10:00:00.000Z');
  text(31, MOM, 'in', 'Want to get dinner this week?', '2026-11-25T11:00:00.000Z');
  text(32, MOM, 'out', "Can we do dinner Thursday? I'm busy until 4:30pm", '2026-11-25T12:00:00.000Z');
  const dinner = async (s: Signal): Promise<Extraction> => /get dinner this week/.test(s.text)
    ? { fyi: false, dropped: [], items: [{ kind: 'question_to_me', title: 'Pick a dinner time with Mom', reply_only: false, owner: 'owner', counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: false, quote: 'get dinner this week', duties: [{ kind: 'primary', label: 'Dinner time set', slots: {} }, { kind: 'reply', label: 'Answer Mom', slots: {} }] }] }
    : { fyi: true, dropped: [], items: [] };
  await ing.ingest(loadSignal('imessage_log:30')!, { extract: dinner });
  const b = await ing.ingest(loadSignal('imessage_log:31')!, { extract: dinner });
  assert.deepEqual(b.map((x) => x.action), ['create'], 'no proof claimed');
  await ing.ingest(loadSignal('imessage_log:32')!, { extract: dinner });
  assert.equal(stateOf(b[0].item!), 'waiting');
});
await check('the event key: same place and date is one event (no model); a different day, place or person is not', async () => {
  const old = { title: 'Plan: dinner at the Harbor Grill tonight 5 PM with Mom', due_at: null, created_at: '2026-11-13T15:00:00.000Z' };
  assert.equal(lk.eventMatch({ what: 'dinner', where: 'Harbor Grill', date: '2026-11-13', people: ['Mom'] }, old, {}), 'hard');
  assert.equal(lk.eventMatch({ what: 'dinner', where: 'Harbor Grill', date: '2026-11-27', people: [] }, old, {}), null, 'two weeks later is another dinner');
  assert.equal(lk.eventMatch({ what: 'dinner', where: 'Harbor Grill', date: null, people: [] }, old, {}), 'soft');
  assert.equal(lk.eventMatch({ what: 'dinner', where: 'Sample Diner', date: '2026-11-13', people: [] }, old, {}), null);
  wipe();
  const id = applyCommand({ type: 'create', key: 'ev1', kind: 'question_to_me', title: 'Plan: dinner at the Harbor Grill tonight 5 PM with Mom', state: 'needs_you', owner: 'owner', origin: 'x', counterparty: MOM_ID, by: 'rule', reason: 't', source: 't', sourceKey: 'ev1', at: '2026-11-13T15:00:00.000Z' }).item!;
  let called = false;
  lk.setLinkModel(async () => { called = true; return '{"pick": "new", "confidence": 0.2}'; });
  const sig: Signal = { ref: 'x:1', at: '2026-11-13T18:00:00.000Z', text: 'Book the Harbor Grill for 4 at 5', from: MOM, source: 'person', chat: MOM, channel: 'sms', keys: [] };
  const ext = { kind: 'request_to_me' as const, title: 'Make the Harbor Grill reservation for tonight', reply_only: false, owner: 'owner' as const, counterparty: 'Mom', needs_job: false, is_nudge: false, maybe: false, quote: 'x', duties: [], event: { what: 'dinner', where: 'Harbor Grill', date: '2026-11-13', people: ['Mom'] } };
  const r = await lk.link(sig, ext, { load: () => null, personOf: ing.personOf });
  assert.equal(r.item, id); assert.equal(r.tier, 1); assert.equal(called, false, 'no model');
  // Same place and day, nobody in common: not a hard join (two pickups at one station for different people).
  applyCommand({ type: 'create', key: 'ev2', kind: 'request_to_me', title: 'Pick up Jordan at Central station', state: 'needs_you', owner: 'owner', origin: 'x', counterparty: 'people:999', by: 'rule', reason: 't', source: 't', sourceKey: 'ev2', at: '2026-11-14T15:00:00.000Z' });
  const r2 = await lk.link({ ...sig, ref: 'x:2', at: '2026-11-14T16:00:00.000Z', text: 'can you get me at Central station at 6', from: '+12025550198', chat: '+12025550198' },
    { ...ext, title: 'Pick up Sam at Central station', event: { what: 'pickup', where: 'Central station', date: '2026-11-14', people: ['Sam'] } }, { load: () => null, personOf: ing.personOf });
  assert.notEqual(r2.tier, 1, 'no hard join without a shared person');
  lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });
});
await check('dates in old titles feed the event key; a dated event from a known person is never a maybe; an automated reminder stays one', () => {
  assert.equal(lk.titleDate("Confirm tomorrow's 10am Example Motors service", '2026-11-12T15:00:00Z'), '2026-11-13');
  assert.equal(lk.titleDate('Confirm the Example Motors service Nov 13 10am', '2026-11-10T15:00:00Z'), '2026-11-13');
  assert.equal(lk.titleDate('Check on the Monday 2:30-3:30 visit', '2026-11-12T15:00:00Z'), '2026-11-16');
  assert.equal(lk.titleDate('Pay the 11/30 bill', '2026-11-20T00:00:00Z'), '2026-11-30');
  assert.equal(lk.titleDate("Find Sam's invite", '2026-11-20T00:00:00Z'), null);
  assert.equal(lk.whatWhen({ what: 'dinner', where: null, date: '2026-11-10', people: ['Mom'] }, { title: 'Pick a time for Tuesday dinner with Mom', due_at: null, created_at: '2026-11-07T16:54:14Z' }, {}), true);
  assert.equal(lk.whatWhen({ what: 'dinner', where: null, date: '2026-11-17', people: [] }, { title: 'Pick a time for Tuesday dinner with Mom', due_at: null, created_at: '2026-11-07T16:54:14Z' }, {}), false, 'a week later is another dinner');
  assert.equal(lk.sameSubject('Hear back from Sam on the $900 quote for the fence repair', "Get Sam's parts list for the fence repair"), true);
  assert.equal(lk.sameSubject('Get lawn service info from Sam', "Get Sam's parts list for the fence repair"), false);
  assert.equal(lk.eventMatch({ what: 'service', where: 'Example Motors', date: '2026-11-13', people: [] }, { title: 'Plan: service at Example Motors, Nov 6 at 10:00 AM', due_at: null, created_at: '2026-11-05T21:32:48Z' }, {}), 'moved', 'a reschedule hint, not a hard join');
  const base = { kind: 'event_or_deadline' as const, title: 'Be at Central station for Jordan at 5:20', reply_only: false, owner: 'owner' as const, counterparty: 'Jordan', needs_job: false, is_nudge: false, maybe: true, quote: 'x', duties: [] };
  assert.equal(ex.notMaybe(base, { source: 'person' }).maybe, false);
  assert.equal(ex.notMaybe({ ...base, title: 'Take an umbrella' }, { source: 'person' }).maybe, true);
  assert.equal(ex.notMaybe({ ...base, title: 'Dentist 11/12 at 10:00 AM' }, { source: 'person', text: 'Example Dental: You have an appointment on 11/12 at 10:00 AM. Reply C to confirm' }).maybe, true);
  assert.equal(ex.notMaybe({ ...base, title: 'Dentist 11/12 at 10:00 AM' }, { source: 'person', text: 'see you at 10' }, false).maybe, true, 'an unknown number');
});
await check('link votes: the majority of 3 decides, and a split counts as a flip', async () => {
  process.env.ITEMS_LINK_VOTES = '3';
  const answers = ['{"pick": 1, "effect": "update", "confidence": 0.9}', '{"pick": "new", "confidence": 0.3}', '{"pick": 1, "effect": "update", "confidence": 0.8}'];
  let i = 0;
  lk.setLinkModel(async () => answers[i++ % 3]);
  wipe();
  const id = applyCommand({ type: 'create', key: 'lv1', kind: 'question_to_me', title: 'Pick a dinner time with Mom', state: 'needs_you', owner: 'owner', origin: 'x', counterparty: MOM_ID, by: 'rule', reason: 't', source: 't', sourceKey: 'lv1', at: '2026-11-27T10:00:00.000Z' }).item!;
  const sig: Signal = { ref: 'x:lv', at: '2026-11-27T12:00:00.000Z', text: 'what time for dinner', from: MOM, source: 'person', chat: MOM, channel: 'sms', keys: [] };
  const before = { ...lk.linkStats };
  const r = await lk.link(sig, null, { load: () => null, personOf: ing.personOf });
  assert.equal(r.item, id, '2 of 3 said attach');
  assert.equal(lk.linkStats.decisions - before.decisions, 1);
  assert.equal(lk.linkStats.flips - before.flips, 1, 'the votes disagreed');
  lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });
  delete process.env.ITEMS_LINK_VOTES;
});
const me = getOwner().id;
const chat = (id: number, body: string, at: string) => db.prepare("INSERT INTO messages (id, group_id, sender, role, content, created_at) VALUES (?, 'admin', ?, 'user', ?, ?)").run(id, me, body, at);
await check('the owner says done in their chat: the newest thing waiting on them closes; a mark_done already did it: nothing more', async () => {
  wipe();
  const a = applyCommand({ type: 'create', key: 'd1', kind: 'request_to_me', title: 'Send Jordan the photos', state: 'needs_you', owner: 'owner', origin: 'x', by: 'rule', reason: 't', source: 't', sourceKey: 'd1', at: '2026-11-27T09:00:00.000Z' }).item!;
  const b = applyCommand({ type: 'create', key: 'd2', kind: 'request_to_me', title: 'Call Example Gutters', state: 'needs_you', owner: 'owner', origin: 'x', by: 'rule', reason: 't', source: 't', sourceKey: 'd2', at: '2026-11-27T09:30:00.000Z' }).item!;
  chat(100, 'done', '2026-11-27T10:00:00.000Z');
  const s = await ing.ingest(loadSignal('messages:100')!, { extract: noModel });
  assert.equal(s.at(-1)!.action, 'close');
  assert.equal(stateOf(b), 'done'); assert.equal(stateOf(a), 'needs_you');
  // The assistant closed one on the owner's words right after they said it: ingest leaves the rest alone.
  applyCommand({ type: 'set_state', item: a, to: 'done', by: 'owner', reason: 'mark_done', source: 'tool', sourceKey: 'md1', at: '2026-11-27T11:00:30.000Z', evidence: 'x' });
  const c = applyCommand({ type: 'create', key: 'd3', kind: 'request_to_me', title: 'Renew the parking permit', state: 'needs_you', owner: 'owner', origin: 'x', by: 'rule', reason: 't', source: 't', sourceKey: 'd3', at: '2026-11-27T09:45:00.000Z' }).item!;
  chat(101, 'done', '2026-11-27T11:00:00.000Z');
  const s2 = await ing.ingest(loadSignal('messages:101')!, { extract: noModel });
  assert.equal(s2[0].action, 'none');
  assert.equal(stateOf(c), 'needs_you');
});
await check("the owner's own chat never makes a second item (the assistant files what they ask there)", async () => {
  wipe();
  chat(102, 'Remind me to renew the passport next month', '2026-11-27T12:00:00.000Z');
  const ask = async (): Promise<Extraction> => ({ fyi: false, dropped: [], items: [{ kind: 'my_commitment', title: 'Renew the passport', reply_only: false, owner: 'owner', counterparty: null, needs_job: false, is_nudge: false, maybe: false, quote: 'renew the passport', duties: [] }] });
  lk.setLinkModel(async () => '{"pick": "new", "confidence": 0.1}');
  const s = await ing.ingest(loadSignal('messages:102')!, { extract: ask });
  assert.equal(itemCount(), 0);
  assert.equal(s[0].action, 'none');
  lk.setLinkModel(async () => { throw new Error('the link model must be stubbed'); });
});

// ── The live pass ──
const ep = (id: number) => E.writeEpisodes([{ source: 'imessage', source_ref: `imessage_log:${id}`, thread_ref: `imessage:${MOM}`, actor: null, participants: [], t_ref: '2026-11-28T10:00:00.000Z',
  body_text: (db.prepare('SELECT text FROM imessage_log WHERE id = ?').get(id) as { text: string }).text, trust: 'person' }]);
const fakeIngest = (s: Signal, o: import('../src/items/ingest.js').IngestDeps) => ing.ingest(s, { ...o, extract: fake });
await check('live pass: off by default; the first pass starts from now; log records what it would do and changes nothing', async () => {
  wipe();
  assert.equal(live.ingestMode(), 'off');
  assert.equal((await live.ingestPass()).off, true);
  text(40, MOM, 'in', 'Sending you 150 for the concert tickets.', '2026-11-28T10:00:00.000Z');
  ep(40);
  const first = await live.ingestPass({ mode: 'log', ingest: fakeIngest, budget: async () => ({ ok: true }) });
  assert.equal(first.started, true);
  text(41, MOM, 'in', 'Sending you 150 for the concert tickets.', '2026-11-28T10:05:00.000Z');
  ep(41);
  const r = await live.ingestPass({ mode: 'log', ingest: fakeIngest, budget: async () => ({ ok: true }) });
  assert.equal(r.acted, 1);
  assert.equal(itemCount(), 0, 'log mode makes nothing');
  const row = db.prepare("SELECT mode, outcome, steps_json FROM ingest_live_log WHERE ref = 'imessage_log:41'").get() as { mode: string; outcome: string; steps_json: string };
  assert.equal(row.mode, 'log'); assert.equal(row.outcome, 'create');
  assert.match(row.steps_json, /would create request_to_me: Check the ticket money from Mom/);
  assert.match(live.daySummary(new Date().toLocaleDateString('en-CA', { timeZone: process.env.ASSISTANT_TIMEZONE })), /would create/);
});
await check('live pass on: it makes the item; a money row runs rules only (no model); a cap or a spent budget holds the place', async () => {
  text(42, MOM, 'in', 'Sending you 150 for the concert tickets, did you see?', '2026-11-28T10:10:00.000Z');
  ep(42);
  const r = await live.ingestPass({ mode: 'on', ingest: fakeIngest, budget: async () => ({ ok: true }) });
  assert.equal(r.acted, 1); assert.equal(itemCount(), 1);
  text(43, BANK, 'in', 'Zelle message from Example Bank. ALEX RIVERA sent you $150.00.', '2026-11-28T10:12:00.000Z');
  E.writeEpisodes([{ source: 'imessage', source_ref: 'imessage_log:43', thread_ref: `imessage:${BANK}`, actor: null, participants: [], t_ref: '2026-11-28T10:12:00.000Z', body_text: 'Zelle message from Example Bank. ALEX RIVERA sent you $150.00.', trust: 'institution' }]);
  const r2 = await live.ingestPass({ mode: 'on', ingest: (s, o) => ing.ingest(s, { ...o, extract: noModel }), budget: async () => ({ ok: false, why: 'should not be asked' }) });
  assert.equal(r2.rulesOnly, 1, 'tagged finance: rules only, and no budget needed');
  assert.equal((db.prepare("SELECT outcome FROM ingest_live_log WHERE ref = 'imessage_log:43'").get() as { outcome: string }).outcome, 'rules-only:close_duty');
  // At the daily cap: held, not skipped.
  text(44, MOM, 'in', 'Are you coming Saturday?', '2026-11-28T10:20:00.000Z');
  ep(44);
  process.env.ITEMS_INGEST_EXTRACT_PER_DAY = '0';
  const held = await live.ingestPass({ mode: 'on', ingest: fakeIngest });
  assert.match(held.held ?? '', /daily cap/);
  assert.ok(!db.prepare("SELECT 1 FROM ingest_live_log WHERE ref = 'imessage_log:44'").get(), 'not read yet');
  delete process.env.ITEMS_INGEST_EXTRACT_PER_DAY;
  const after = await live.ingestPass({ mode: 'on', ingest: fakeIngest, budget: async () => ({ ok: true }) });
  assert.equal(after.acted, 1, 'the next pass picks it up');
});
await check('live pass: a failed read holds and retries, then is logged as an error so the queue moves', async () => {
  text(45, MOM, 'in', 'Can you send me the address?', '2026-11-28T10:30:00.000Z');
  ep(45);
  const failing = async () => { throw new Error('extract: model error: timeout'); };
  const a = await live.ingestPass({ mode: 'on', ingest: failing, budget: async () => ({ ok: true }) });
  assert.match(a.held ?? '', /retry 1\/3/);
  await live.ingestPass({ mode: 'on', ingest: failing, budget: async () => ({ ok: true }) });
  const c = await live.ingestPass({ mode: 'on', ingest: failing, budget: async () => ({ ok: true }) });
  assert.equal(c.errors, 1); assert.equal(c.held, undefined);
  assert.equal((db.prepare("SELECT outcome FROM ingest_live_log WHERE ref = 'imessage_log:45'").get() as { outcome: string }).outcome, 'error');
  // Out of credits: held with no try counted.
  text(46, MOM, 'in', 'Can you call me?', '2026-11-28T10:40:00.000Z');
  ep(46);
  const d = await live.ingestPass({ mode: 'on', ingest: async () => { throw new Error('insufficient_quota: no credits remaining'); }, budget: async () => ({ ok: true }) });
  assert.match(d.held ?? '', /credits/);
  assert.equal(d.errors, 0);
});

console.log(`\n${passed} passed`);
process.exit(0);
