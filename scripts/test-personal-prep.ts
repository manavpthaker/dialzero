// Personal meeting prep: who a personal event is with (guests on personal mail, names in the
// title) and what's saved about them. Isolated database; no calendar, email or model.
//   npm run test:personal-prep
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-prep-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.USER_OWNER_EMAIL = 'owner@example.com';
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  owner: { id: 'owner', name: 'Sam', fullName: 'Sam Owner', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [{ id: 'robin', name: 'Robin', tone: 'warm', role: 'member', allowedGroups: ['family'] }],
  people: [{ name: 'Robin', fullName: 'Robin Owner', relationship: 'partner' }, { name: 'Kit', relationship: 'son' }],
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');

const db = await import('../src/db.js');
const P = await import('../src/lib/prep-people.js');

let passed = 0;
function check(name: string, fn: () => void) { fn(); passed++; console.log(`PASS ${name}`); }

db.upsertPerson({ name: 'Alex Rivera', emails: ['alex.rivera@gmail.com'] });
const alexId = db.findPersonByEmail('alex.rivera@gmail.com')!.id;
db.upsertPerson({ name: 'Robin Owner', emails: ['robin@gmail.com'] });
db.upsertPerson({ name: 'Jordan Park', emails: ['jordan@example.org'] });
db.upsertPerson({ name: 'Dr Casey Morgan', emails: ['office@example-clinic.com'] });
db.upsertPerson({ name: 'Taylor Lee', emails: ['taylor.lee@example.net'] });
db.upsertPerson({ name: 'Taylor Brooks', emails: ['tbrooks@example.net'] });
db.saveFact({ subject: 'Alex Rivera', predicate: 'promised', object: 'Send the episode outline', fact_type: 'commitment', source: 'email' });
db.saveFact({ subject: 'Alex Rivera', predicate: 'working_on', object: 'Planning a podcast season', fact_type: 'fact', source: 'chat' });
db.addInteraction({ person_id: alexId, channel: 'email', summary: 'Outline questions', ref: 'm1', occurred_at: '2026-11-10T12:00:00Z' });

check('names in titles', () => {
  assert.deepEqual(P.namesInTitle('Coffee with Jordan'), ['Jordan']);
  assert.deepEqual(P.namesInTitle('Dr Morgan'), ['Dr Morgan']);
  assert.deepEqual(P.namesInTitle('Alex Rivera | Podcast planning call'), ['Alex Rivera']);
  assert.deepEqual(P.namesInTitle('Sam/Jordan weekly 1:1'), ['Sam', 'Jordan']);
  assert.deepEqual(P.namesInTitle('Checkup: Dr. Casey Morgan (first visit)'), ['Dr Casey Morgan']);
  assert.deepEqual(P.namesInTitle('Reservation at Example Bistro'), []);
  assert.deepEqual(P.namesInTitle('📦 Delivery: Example Store'), []);
});

check('title people: one person per name; family, the owner and shared first names resolve to nothing', () => {
  assert.deepEqual(P.titlePeople('Coffee with Jordan').map((p) => p.name), ['Jordan Park']);
  assert.deepEqual(P.titlePeople('Dr Morgan').map((p) => p.name), ['Dr Casey Morgan']);
  assert.deepEqual(P.titlePeople('Dinner with Robin').map((p) => p.name), []);
  assert.deepEqual(P.titlePeople('Lunch with Taylor').map((p) => p.name), [], 'two Taylors: unsure');
  assert.deepEqual(P.titlePeople('Sam/Jordan 1:1').map((p) => p.name), ['Jordan Park'], 'the owner\'s own name skipped');
});

check('personal guests: friends on personal mail yes; the owner, company mail and family no', () => {
  const g = P.personalGuests([{ email: 'owner@example.com', self: true }, { email: 'alex.rivera@gmail.com' }, { email: 'boss@example-corp.com' }, { email: 'robin@gmail.com' }, { email: 'kid@icloud.com', displayName: 'Kit' }]);
  assert.deepEqual(g, ['alex.rivera@gmail.com']);
});

check('person lines: what was promised first, then what\'s going on and the last contact', () => {
  const alex = db.findPersonByEmail('alex.rivera@gmail.com')!;
  const lines = P.personLines(alex);
  assert.equal(lines[0], 'Promised: Send the episode outline');
  assert.ok(lines.includes('working on: Planning a podcast season'), lines.join(' | '));
  assert.match(lines[lines.length - 1], /^Last time: 2026-11-10 email, Outline questions$/);
});

rmSync(tempRoot, { recursive: true, force: true });
console.log(`\n${passed} passed`);
