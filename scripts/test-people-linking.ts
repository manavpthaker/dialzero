// People linking: the business rule, the owner's own rows, exact links from the record, repair after a merge, the
// nightly pass and scripts/link-people.ts, on an isolated database. Made-up people and 555 numbers only.
//   npm run test:people-linking
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'assistant-people-linking-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(dir, 'context');
writeFileSync(join(dir, 'profile.json'), JSON.stringify({
  botName: 'Pip', householdName: 'Test House',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [], people: [],
}));
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'profile.json');
process.env.USER_OWNER = '+15555550100';
process.env.USER_OWNER_EMAIL = 'me@example.com';

const { default: db } = await import('../src/db.js');
const I = await import('../src/people/identity.js');
const B = await import('../src/people/business.js');
const L = await import('../src/people/link.js');
const P = await import('../src/people/link-pass.js');
const E = await import('../src/memory/episodes.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const person = (name: string, o: { phone?: string; email?: string; relationship?: string; company?: string } = {}) => {
  const id = Number(db.prepare('INSERT INTO people (name, relationship, company) VALUES (?, ?, ?)').run(name, o.relationship ?? null, o.company ?? null).lastInsertRowid);
  if (o.phone) db.prepare('INSERT INTO person_phones (phone, person_id) VALUES (?, ?)').run(o.phone.replace(/\D/g, '').slice(-10), id);
  if (o.email) db.prepare('INSERT INTO person_emails (email, person_id) VALUES (?, ?)').run(o.email, id);
  return id;
};
let rowN = 0;
const text = (chat: string, sender: string, body: string) => Number(db.prepare('INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES (?, ?, ?, ?, ?)').run(chat, sender, sender === 'me' ? 'out' : 'in', body, `2026-11-20T12:${String(++rowN % 60).padStart(2, '0')}:00Z`).lastInsertRowid);
const ep = (source: string, ref: string, thread: string | null, o: { trust?: 'owner' | 'person' | 'assistant' | 'unknown' | 'institution' } = {}) =>
  E.writeEpisodes([{ source, source_ref: ref, thread_ref: thread, actor: null, participants: [], t_ref: '2026-11-20T12:00:00.000Z', body_text: `body ${ref}`, trust: o.trust ?? 'unknown' }]);
const epId = (ref: string) => (db.prepare('SELECT id FROM episodes WHERE source_ref = ?').get(ref) as { id: string }).id;
const peopleOn = (ref: string) => (db.prepare('SELECT DISTINCT person_id FROM episode_people WHERE episode_id = ? ORDER BY person_id').all(epId(ref)) as Array<{ person_id: number }>).map((r) => r.person_id);

E.ensureEpisodes(); L.ensureLinks();
await import('../src/call-log.js');
db.exec(`CREATE TABLE IF NOT EXISTS call_log (id INTEGER PRIMARY KEY AUTOINCREMENT, errand_id INTEGER, action_id INTEGER, target TEXT, phone TEXT, practice INTEGER NOT NULL DEFAULT 0, summary TEXT, learned TEXT, next_step TEXT, transcript TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);

// The owner's rows: their contact, an initials row with no phone, a "+self" row.
const me = person('Alex Rivera', { phone: '5555550100', email: 'me@example.com' });
const ar = person('AJ Rivera');
const self = person('a. rivera+self', { email: 'me+self@example.com' });
// People.
const mom = person('Jo Rivera', { phone: '5555550101' });
const ana = person('Ana Brooks', { phone: '5555550102', email: 'ana@example.com' });
const lee = person('Lee Bank', { phone: '5555550105', email: 'lee.bank@gmail.com' });
const grace = person('Grace Church', { relationship: 'friend', phone: '5555550106' });
const chase = person('Chase', { phone: '5555550107' });
const robin = person('Robin Moore (Example Soccer)', { phone: '5555550109' });
const dr = person('Dr. Ana Wellness', { phone: '5555550110' });
// Businesses.
const labcorp = person('Labcorp', { phone: '5555550120' });
const affirm = person('Affirm', { email: 'help@affirm.example' });
const pharm = person('Main Street Pharmacy', { phone: '5555550121' });
const acme = person('Acme Labs LLC', { phone: '5555550122' });
const tollfree = person('Sunrise', { phone: '8005550123' });
const digest = person('Petal', { email: 'noreply@petal.example' });
const shortc = person('Verify');
const coName = person('Example Arts', { company: 'Example Arts' });
I.seedIdentity();
I.addIdentifier(shortc, 'handle', '22789', 'test');
L.resetOwnerCache(); B.resetBusinessCache();

await check('business rule: names, brands, short codes, toll-free numbers', () => {
  for (const id of [labcorp, affirm, pharm, acme, tollfree, shortc]) assert.ok(B.businessReason(id), `${I.personName(id)} is a business`);
  assert.match(B.businessReason(labcorp)!, /brand "labcorp"/);
  assert.match(B.businessReason(affirm)!, /brand "affirm"/);
  assert.match(B.businessReason(acme)!, /name word "llc"/);
  assert.match(B.businessReason(shortc)!, /short code/);
  assert.match(B.businessReason(tollfree)!, /toll-free/);
});
await check('business rule the other way: a person named like a business word is still a person; the owner\'s answer wins', () => {
  for (const id of [lee, grace, chase, robin, dr, mom, ana, digest, coName]) assert.equal(B.businessReason(id), null, `${I.personName(id)} is a person`);
  B.setBusinessMark(pharm, false);
  assert.equal(B.isBusinessPerson(pharm), false);
  db.prepare("DELETE FROM person_attributes WHERE person_id = ? AND key = 'business'").run(pharm);
  B.resetBusinessCache();
  assert.equal(B.isBusinessPerson(pharm), true);
  for (const name of ['Example Animal Hospital', 'Water Quality Office, City of Springfield', 'Lee Associates', "Pat's Barbershop"]) assert.ok(B.businessReason(person(name)), `${name} is a business`);
  for (const name of ['Sam Ortiz AT&T Corp', "Pat - Example HVAC", 'someone1998@gmail.com', 'kim@riverafamily.example']) assert.equal(B.businessReason(person(name)), null, `${name} is a person`);
});

await check('the owner: their row, an initials row and a +self row; their own number never links', () => {
  const o = L.ownerPeople();
  assert.ok(o.ids.has(me) && o.ids.has(ar) && o.ids.has(self), 'all three rows are the owner');
  assert.ok(!o.ids.has(mom));
  const a = text('+15555550100', '+15555550100', 'note to self');
  ep('imessage', `imessage_log:${a}`, 'imessage:+15555550100');
  assert.deepEqual(peopleOn(`imessage_log:${a}`), []);
  db.prepare("INSERT INTO email_open_loops (loop_key, source_message_id, subject, contact) VALUES ('l1', 'm1', 'hi', 'me+self@example.com')").run();
  ep('email', 'email_open_loops:1', null);
  assert.deepEqual(peopleOn('email_open_loops:1'), []);
});

let momText = 0;
await check('exact matching: a text sender in any format, a call, an action, a text loop job', () => {
  momText = text('+15555550101', '(555) 555-0101', 'call me back');
  ep('imessage', `imessage_log:${momText}`, 'imessage:+15555550101');
  assert.deepEqual(peopleOn(`imessage_log:${momText}`), [mom]);
  assert.ok(db.prepare("SELECT 1 FROM episode_handles WHERE value_norm = '+15555550101' AND role = 'actor'").get(), 'the handle is kept');
  db.prepare("INSERT INTO call_log (id, phone, target) VALUES (1, '555-555-0102', 'Ana')").run();
  ep('call', 'call_log:1', 'phone:5555550102');
  assert.deepEqual(peopleOn('call_log:1'), [ana]);
  const act = Number(db.prepare("INSERT INTO actions (kind, tool_name, summary, payload_json, created_by_group) VALUES ('message', 'send_imessage', 'text Ana', ?, 'admin')").run(JSON.stringify({ to: '+15555550102' })).lastInsertRowid);
  ep('actions', `actions:${act}`, `actions:${act}`, { trust: 'assistant' });
  assert.deepEqual(peopleOn(`actions:${act}`), [ana]);
  const job = Number(db.prepare("INSERT INTO jobs (title, kind, ref) VALUES ('reply to Jo', 'text_loop', 'text:+15555550101:owe_reply:x')").run().lastInsertRowid);
  ep('jobs', `jobs:${job}`, `jobs:${job}`, { trust: 'assistant' });
  assert.deepEqual(peopleOn(`jobs:${job}`), [mom]);
  // The assistant's own texts link to no one.
  const own = text('+15555550102', 'me', 'Sending now');
  ep('imessage', `imessage_log:${own}`, 'imessage:+15555550102', { trust: 'assistant' });
  assert.deepEqual(peopleOn(`imessage_log:${own}`), []);
});

await check('a merge moves the links; repair is idempotent', () => {
  const dup = person('Jo R.', { phone: '5555550111' });
  I.seedIdentity();
  const t = text('+15555550111', '+15555550111', 'from my other phone');
  ep('imessage', `imessage_log:${t}`, 'imessage:+15555550111');
  assert.deepEqual(peopleOn(`imessage_log:${t}`), [dup]);
  const mid = I.mergePeople(mom, [dup], { by: 'owner', reason: 'test' });
  assert.ok(P.repairEpisodePeople({ apply: true }).moved >= 1);
  assert.deepEqual(peopleOn(`imessage_log:${t}`), [mom]);
  assert.deepEqual(P.repairEpisodePeople({ apply: true }), { moved: 0, removed: 0 });
  I.undoMerge(mid);
});

await check('the nightly pass: identity refreshed, history linked once by its cursor, a second night changes nothing', async () => {
  // An entry written before the link hook existed: no handles, no people.
  const t = text('+15555550102', '+15555550102', 'old text');
  ep('imessage', `imessage_log:${t}`, 'imessage:+15555550102');
  db.prepare('DELETE FROM episode_people WHERE episode_id = ?').run(epId(`imessage_log:${t}`));
  db.prepare('DELETE FROM episode_handles WHERE episode_id = ?').run(epId(`imessage_log:${t}`));
  const r1 = await P.runNightly() as { episodes: { read: number; linked: number } };
  assert.ok(r1.episodes.read > 0 && r1.episodes.linked >= 1);
  assert.deepEqual(peopleOn(`imessage_log:${t}`), [ana]);
  const r2 = await P.runNightly() as { identity: { identifiers: number; edges: number }; episodes: { read: number; linked: number } };
  assert.deepEqual(r2.identity, { identifiers: 0, edges: 0 });
  assert.equal(r2.episodes.read, 0);
});

await check('idempotence: every step a second time changes nothing', () => {
  P.stepBusinesses({ apply: true });
  P.stepEpisodes({ apply: true });
  const a = P.stepBusinesses({ apply: true }), b = P.stepEpisodes({ apply: true });
  assert.equal(a.would_mark.length, 0);
  assert.equal(a.after, a.before);
  assert.equal(b.new_rows, 0); assert.deepEqual(b.repaired, { moved: 0, removed: 0 });
  assert.equal(B.businessMark(labcorp)?.value, 'yes');
  assert.equal((db.prepare('SELECT relationship FROM people WHERE id = ?').get(labcorp) as { relationship: string }).relationship, 'company');
  assert.equal((db.prepare('SELECT relationship FROM people WHERE id = ?').get(grace) as { relationship: string }).relationship, 'friend', 'a person is never marked');
});

await check('the write hook never throws: bad source rows, a broken handles table', () => {
  ep('call', 'call_log:999', null);
  ep('jobs', 'jobs:abc', 'jobs:abc');
  ep('weird', 'nowhere', null);
  db.exec('DROP TABLE episode_handles; CREATE TABLE episode_handles (junk TEXT)');
  const t = text('+15555550102', '+15555550102', 'still fine');
  assert.doesNotThrow(() => ep('imessage', `imessage_log:${t}`, 'imessage:+15555550102'));
  const z = person('Zed Quiet');
  assert.equal(I.addIdentifier(z, 'phone', '5555550177', 'test'), 'added');
  assert.equal(L.relinkValue('+15555550177', z), 0);
  db.exec('DROP TABLE episode_handles');
});

await check('the script: dry by default (rolled back, counts real), --apply needs a fresh backup, --undo-businesses', () => {
  const env = { ...process.env };
  const before = (db.prepare("SELECT COUNT(*) AS n FROM person_attributes WHERE key = 'business'").get() as { n: number }).n;
  const tea = person('Tea House Cafe', { phone: '5555550130' });
  const run = (...a: string[]) => spawnSync('npx', ['tsx', 'scripts/link-people.ts', ...a], { env, encoding: 'utf8' });
  const dry = run('--businesses');
  assert.equal(dry.status, 0, dry.stderr);
  const j = JSON.parse(dry.stdout) as { dryRun: boolean; businesses: { would_mark: Array<{ id: number; name: string; why: string }>; before: number; after: number } };
  assert.equal(j.dryRun, true);
  assert.ok(j.businesses.would_mark.some((h) => h.id === tea && /cafe/.test(h.why)));
  assert.equal(j.businesses.after, j.businesses.before + j.businesses.would_mark.length, 'after counts what the run did');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM person_attributes WHERE key = 'business'").get() as { n: number }).n, before, 'nothing written');
  assert.equal(run('--apply').status, 1, 'no backup');
  const bk = join(dir, 'backup.db'); writeFileSync(bk, 'x');
  const real = run('--apply', '--backup', bk, '--businesses');
  assert.equal(real.status, 0, real.stderr);
  assert.equal(B.businessMark(tea)?.value, 'yes');
  const undo = run('--apply', '--backup', bk, '--undo-businesses');
  assert.equal(undo.status, 0, undo.stderr);
  B.resetBusinessCache();
  assert.equal(B.businessMark(tea), null, 'the rule\'s marks are gone');
  assert.equal((db.prepare('SELECT relationship FROM people WHERE id = ?').get(tea) as { relationship: string | null }).relationship, null, 'and the relationship it set');
});

console.log(`\n${passed} passed`);
process.exit(0);
