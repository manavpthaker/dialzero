// Loops that close themselves (src/items/closer.ts): a reply came, the owner replied, the event passed, nothing new in
// 14 days. Never money, health, kids or anything on the owner; log mode changes nothing; on closes through the same
// path as the owner's done (duties too) and "undo that" puts it back. Isolated DB, made-up people, no model.
//   npm run test:auto-close
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'assistant-auto-close-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'no-profile.json');
process.env.USER_OWNER_EMAIL = 'owner@example.test';
delete process.env.AUTO_CLOSE; delete process.env.AUTO_CLOSE_RULES; delete process.env.ITEMS_ENABLED;
const dbm = await import('../src/db.js');
const db = dbm.default;
const { applyCommand } = await import('../src/items/apply.js');
const { getItem, uuidv7, ensureItems } = await import('../src/items/store.js');
const { plan, closerTick, recentAutoCloses, neverClose, waitsOnOwner, IDLE_DAYS } = await import('../src/items/closer.js');
const { undoClose } = await import('../src/items/close.js');
const { ensureEpisodes } = await import('../src/memory/episodes.js');
const I = await import('../src/people/identity.js');
const jobs = await import('../src/jobs.js');
ensureItems(); ensureEpisodes();

let passed = 0, n = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const k = () => `k${++n}`;
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-01T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const own = { by: 'owner' as const, reason: 'test', source: 'test' };

const owner = dbm.upsertPerson({ name: 'Jordan Lee', emails: ['owner@example.test'] });
const sam = dbm.upsertPerson({ name: 'Sam Rivera', phones: ['+12025550111'] });
const alex = dbm.upsertPerson({ name: 'Alex Rivera', phones: ['+12025550112'] });
I.seedIdentity();
assert.equal(I.ownerId(), owner);

function ep(o: { source: string; ref: string; thread?: string | null; actor?: number | null; t: number; end?: number; text?: string; topic?: string | null }): string {
  const id = uuidv7(o.t);
  db.prepare(`INSERT INTO episodes (id, source, source_ref, thread_ref, actor_entity_id, t_ref, t_end, ingested_at, title, body_text, body_json, trust, sensitivity_level, sensitivity_topic)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'personal', ?)`).run(id, o.source, o.ref, o.thread ?? null, o.actor == null ? null : String(o.actor), iso(o.t), o.end ? iso(o.end) : null, iso(o.t), o.text ?? '', o.text ?? '',
    o.end ? JSON.stringify({ end: iso(o.end) }) : null, o.topic ?? null);
  return id;
}
function item(o: { title: string; state?: 'needs_you' | 'waiting' | 'scheduled'; kind?: string; owner?: 'owner' | 'assistant'; who?: string | null; origin: string; at: number; due?: string; legacy?: string }): string {
  return applyCommand({ ...own, by: 'rule', type: 'create', sourceKey: k(), key: `i:${k()}`, kind: o.kind ?? 'item', title: o.title, state: o.state ?? 'waiting', owner: o.owner ?? 'owner',
    origin: o.origin, counterparty: o.who ?? null, dueAt: o.due ?? null, legacyRef: o.legacy ?? null, at: iso(o.at) }).item!;
}
const duty = (it: string, kind: 'primary' | 'reply' | 'waiting_on', label: string, at: number, slots: Record<string, unknown> = {}) => applyCommand({ ...own, by: 'rule', type: 'add_duty', sourceKey: k(), item: it, kind, label, slots, at: iso(at) });
const rules = () => new Map(plan({ now: NOW }).map((c) => [c.item, c.rule]));

// reply came: waiting on Sam was all that was left, and Sam wrote on its thread.
const T0 = NOW - 3 * DAY;
ep({ source: 'imessage', ref: 'imessage_log:1', thread: 'imessage:sam', actor: owner, t: T0, text: 'Can you send the quote?' });
const reply = item({ title: 'Get the fence quote from Sam', who: `people:${sam}`, origin: 'imessage_log:1', at: T0 });
duty(reply, 'waiting_on', 'Sam sends the quote', T0);
ep({ source: 'imessage', ref: 'imessage_log:2', thread: 'imessage:sam', actor: sam, t: T0 + DAY, text: 'Here it is' });
// the right person on another thread: no
const other = item({ title: 'Ask Alex about Saturday', who: `people:${alex}`, origin: 'imessage_log:3', at: T0 });
ep({ source: 'imessage', ref: 'imessage_log:3', thread: 'imessage:alex', actor: owner, t: T0, text: 'Saturday?' });
duty(other, 'waiting_on', 'Alex answers', T0);
ep({ source: 'imessage', ref: 'imessage_log:4', thread: 'imessage:group', actor: alex, t: T0 + DAY, text: 'lol' });
// a reply came, but the owner still owes something: no
const owes = item({ title: 'Plan the trip with Alex', who: `people:${alex}`, origin: 'imessage_log:5', at: T0 });
ep({ source: 'imessage', ref: 'imessage_log:5', thread: 'imessage:alex2', actor: owner, t: T0, text: 'dates?' });
duty(owes, 'waiting_on', 'Alex sends dates', T0); duty(owes, 'primary', 'Book the flights', T0);
ep({ source: 'imessage', ref: 'imessage_log:6', thread: 'imessage:alex2', actor: alex, t: T0 + DAY, text: 'the 12th' });
// replied: only the owner's reply was owed, and their own message is on the thread
ep({ source: 'email', ref: 'mail:10', thread: 'email:t-10', actor: sam, t: T0, text: 'Can you confirm Saturday?' });
const owed = item({ title: 'Reply to Sam: Saturday', kind: 'reply_owed', state: 'needs_you', who: `people:${sam}`, origin: 'mail:10', at: T0 });
duty(owed, 'reply', 'Reply (2026-11-28)', T0);
ep({ source: 'email', ref: 'mail:11', thread: 'email:t-10', actor: owner, t: T0 + DAY, text: 'Saturday works' });
// event passed: a calendar entry in its record; one still within the grace; a scheduled event item long past
ep({ source: 'calendar', ref: 'calendar:gate', thread: 'calendar:gate', t: NOW - 5 * 3_600_000, end: NOW - 4 * 3_600_000, text: 'Gate install' });
const event = item({ title: 'Gate install', state: 'scheduled', owner: 'assistant', origin: 'calendar:gate', at: NOW - 2 * DAY });
ep({ source: 'calendar', ref: 'calendar:soon', thread: 'calendar:soon', t: NOW - 2 * 3_600_000, end: NOW - 3_600_000, text: 'Dinner' });
const recent = item({ title: 'Dinner at the Harbor Grill', state: 'scheduled', owner: 'assistant', origin: 'calendar:soon', at: NOW - DAY });
const visit = item({ title: 'Gutter cleaning visit', state: 'scheduled', owner: 'assistant', origin: 'imessage_log:30', at: NOW - 2 * DAY, due: iso(NOW - 4 * 3_600_000) });
duty(visit, 'waiting_on', 'Example Gutters come by', NOW - 2 * DAY, { event_what: 'service', event_date: iso(NOW).slice(0, 10) });
const deadline = item({ title: 'Send the form by 10am', state: 'scheduled', owner: 'assistant', origin: 'imessage_log:31', at: NOW - 2 * DAY, due: iso(NOW - 6 * 3_600_000) });
// idle
const idle = item({ title: 'Look into a new router', owner: 'assistant', origin: 'notice:1', at: NOW - 20 * DAY });
const fresh = item({ title: 'Look into a new desk', owner: 'assistant', origin: 'notice:2', at: NOW - 3 * DAY });
const onOwner = item({ title: 'Call the gate company back', state: 'needs_you', origin: 'notice:3', at: NOW - 30 * DAY });
const ownDuty = item({ title: 'Pick the paint colour', owner: 'owner', origin: 'notice:4', at: NOW - 30 * DAY });
duty(ownDuty, 'primary', 'Pick the paint colour', NOW - 30 * DAY);
// a job the assistant is still checking: its row moved lately, so it is not idle
const jobId = jobs.openJob('watch', 'Watch the price of the stroller', undefined, { status: 'watching' });
db.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run(new Date(NOW - DAY).toISOString().replace('T', ' ').slice(0, 19), jobId);
const watch = item({ title: 'Watch the price of the stroller', owner: 'assistant', origin: `job:${jobId}`, legacy: `job:${jobId}`, at: NOW - 20 * DAY });
// never
const money = item({ title: 'Move money to savings at the credit union', owner: 'assistant', origin: 'notice:5', at: NOW - 30 * DAY });
const bill = item({ title: 'Example Power', kind: 'bill', owner: 'assistant', origin: 'notice:6', at: NOW - 30 * DAY });
const health = item({ title: 'Dentist follow-up', owner: 'assistant', origin: 'notice:7', at: NOW - 30 * DAY });
const kids = item({ title: 'Daycare pick-up form', owner: 'assistant', origin: 'notice:8', at: NOW - 30 * DAY });
const invoice = item({ title: 'The invoice for the porch', owner: 'assistant', origin: 'notice:9', at: NOW - 30 * DAY });
ep({ source: 'notice', ref: 'notice:10', t: NOW - 30 * DAY, text: 'x', topic: 'health' });
const sensEp = item({ title: 'Follow up', owner: 'assistant', origin: 'notice:10', at: NOW - 30 * DAY });

await check('the outcomes close the right loops, and only those', () => {
  const r = rules();
  assert.equal(r.get(reply), 'reply');
  assert.equal(r.get(owed), 'replied');
  assert.equal(r.get(event), 'event');
  assert.equal(r.get(visit), 'event', 'a scheduled event with no end: its start plus an hour, plus the grace');
  assert.equal(r.get(idle), 'idle');
  for (const [name, id] of Object.entries({ other, owes, recent, deadline, fresh, onOwner, ownDuty, watch })) assert.equal(r.get(id), undefined, name);
});

await check('never: money (title, kind or an unsure word), health, kids, a sensitive entry in its record, anything on the owner', () => {
  const r = rules();
  for (const [name, id] of Object.entries({ money, bill, health, kids, invoice, sensEp })) assert.equal(r.get(id), undefined, name);
  assert.equal(neverClose({ id: 'x', kind: 'item', title: 'Pay the lawyer invoice' }), 'money');
  assert.equal(neverClose({ id: 'x', kind: 'item', title: 'Buy a rug' }), null);
  assert.equal(waitsOnOwner({ state: 'needs_you', owner: 'assistant' }, []), true);
  assert.equal(waitsOnOwner({ state: 'waiting', owner: 'owner' }, [{ kind: 'primary', state: 'open' }]), true);
  assert.equal(waitsOnOwner({ state: 'waiting', owner: 'assistant' }, [{ kind: 'primary', state: 'open' }]), false);
});

await check('AUTO_CLOSE off (default): nothing runs, nothing changes', () => {
  assert.deepEqual(closerTick({ now: NOW }), { mode: 'off', planned: 0, closed: 0, logged: 0 });
  assert.equal(getItem(reply)!.state, 'waiting');
});

await check('AUTO_CLOSE=log: writes what it would close to the log file and changes nothing', () => {
  process.env.AUTO_CLOSE = 'log';
  const before = (db.prepare('SELECT COUNT(*) AS c FROM item_events').get() as { c: number }).c;
  const logDir = join(dir, 'log');
  const r = closerTick({ now: NOW, logDir });
  assert.equal(r.logged, 5); assert.equal(r.closed, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM item_events').get() as { c: number }).c, before, 'no item event written');
  const lines = readFileSync(join(logDir, readdirSync(logDir)[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.rule).sort(), ['event', 'event', 'idle', 'replied', 'reply']);
  assert.ok(lines.every((l) => l.would === 'close' && l.why.startsWith('Closed: ')));
});

await check('AUTO_CLOSE=on with AUTO_CLOSE_RULES=reply: only the reply rule closes', () => {
  process.env.AUTO_CLOSE = 'on'; process.env.AUTO_CLOSE_RULES = 'reply';
  const r = closerTick({ now: NOW });
  assert.equal(r.closed, 1);
  assert.equal(getItem(reply)!.state, 'done'); assert.equal(getItem(idle)!.state, 'waiting');
});

await check("on: the same path as the owner's done (by rule, with evidence, duties closed in the same event)", () => {
  const ev = db.prepare("SELECT seq, by, evidence_id, reason, source FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(reply) as { seq: number; by: string; evidence_id: string; reason: string; source: string };
  assert.equal(ev.by, 'rule'); assert.equal(ev.source, 'auto-close'); assert.equal(ev.evidence_id, 'imessage_log:2'); assert.match(ev.reason, /^Closed: reply came/);
  assert.deepEqual(db.prepare('SELECT state, closed_by_event FROM item_duties WHERE item_id = ?').all(reply), [{ state: 'done', closed_by_event: ev.seq }]);
});

await check('all rules on: the rest close; a rerun closes nothing new', () => {
  delete process.env.AUTO_CLOSE_RULES;
  assert.equal(closerTick({ now: NOW }).closed, 4);
  assert.equal(closerTick({ now: NOW }).closed, 0);
  for (const id of [owed, event, visit, idle]) assert.equal(getItem(id)!.state, 'done');
});

await check('what closed on its own shows in "what are you working on?", and "undo that" puts it back exactly', () => {
  const rows = recentAutoCloses(NOW + 1000);
  assert.equal(rows.length, 5);
  const r = rows.find((x) => x.item === reply)!;
  assert.equal(r.reason, 'Closed: reply came'); assert.equal(r.undoable, true);
  assert.match(jobs.describeOpenItems(24 * 30), /Closed on their own lately \(say "undo that" to bring one back\)\n(?:- .*\n)*- Get the fence quote from Sam: reply came/);
  assert.ok(undoClose(reply, { by: 'owner', source: 'test', reason: 'undo' }).changed);
  assert.equal(getItem(reply)!.state, 'waiting');
  assert.equal((db.prepare('SELECT state FROM item_duties WHERE item_id = ?').get(reply) as { state: string }).state, 'open');
  assert.equal(recentAutoCloses(NOW + 3000).find((x) => x.item === reply)!.undoable, false, 'undone: no second undo');
});

await check('an idle close takes the work under it along (its job row stops), and the job row\'s own steps keep it awake', () => {
  // The watched job had a step a day ago: not idle. Once the row goes quiet for 14 days, it closes, and the job with it.
  assert.equal(getItem(watch)!.state, 'waiting');
  db.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run(new Date(NOW - 20 * DAY).toISOString().replace('T', ' ').slice(0, 19), jobId);
  db.prepare('UPDATE item_events SET at = ? WHERE item_id = ?').run(iso(NOW - 20 * DAY), watch);
  db.prepare('UPDATE item_evidence SET added_at = ? WHERE item_id = ?').run(iso(NOW - 20 * DAY), watch);
  db.prepare('UPDATE job_journal SET at = ? WHERE job_id = ?').run(iso(NOW - 20 * DAY), jobId);
  assert.equal(rules().get(watch), 'idle');
  assert.equal(closerTick({ now: NOW }).closed, 1);
  assert.equal(getItem(watch)!.state, 'done');
  assert.equal(dbm.getJob(jobId)!.status, 'done', 'the job under it follows');
});

await check(`idle is ${IDLE_DAYS} days, and a "seen" doesn't count as new`, () => {
  assert.equal(IDLE_DAYS, 14);
  const it = item({ title: 'Check the gutter guards', owner: 'assistant', origin: 'notice:20', at: NOW - 15 * DAY });
  applyCommand({ ...own, type: 'seen', sourceKey: k(), item: it, at: iso(NOW - DAY) });
  assert.equal(rules().get(it), 'idle');
});

await check('it runs as a 15-minute step of the items loop, and never with AUTO_CLOSE off', () => {
  const src = readFileSync('src/items/closer.ts', 'utf8');
  assert.match(src, /registerWakeStep\('auto-close'/);
  assert.match(readFileSync('src/items/wake.ts', 'utf8'), /import\('\.\/closer\.js'\)/);
  process.env.AUTO_CLOSE = 'off';
  assert.equal(closerTick({ now: NOW + 30 * DAY }).planned, 0);
  delete process.env.AUTO_CLOSE;
});

console.log(`\n${passed} passed`);
process.exit(0);
