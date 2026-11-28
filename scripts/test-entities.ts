// Things and links: seeding from people, the profile, the areas and the projects file; finding things in text;
// links; facts filed under things; reseeds; forgetting a thing. Made-up people and businesses only.
//   npm run test:entities
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'assistant-entities-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(root, 'context');
mkdirSync(join(root, 'context', 'shared'), { recursive: true });
writeFileSync(join(root, 'context', 'shared', 'areas.json'), JSON.stringify([{ key: 'garden', title: 'The garden', words: ['garden', 'tomatoes'] }]));
writeFileSync(join(root, 'profile.json'), JSON.stringify({
  botName: 'Assistant', householdName: 'Test House',
  owner: { id: 'owner', name: 'Robin', fullName: 'Robin Park', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [],
  people: [{ name: 'Kit', fullName: 'Kit Park', relationship: 'son', aliases: ['Kip'] }],
}));
process.env.ASSISTANT_PROFILE_PATH = join(root, 'profile.json');

const dbm = await import('../src/db.js');
const ent = await import('../src/entities.js');
const { forgetPlan, applyForget } = await import('../src/memory/forget.js');
const raw = dbm.default as unknown as { prepare: (s: string) => { run: (...a: unknown[]) => { lastInsertRowid: number | bigint }; get: (...a: unknown[]) => unknown } };

const person = (name: string, company: string | null = null, relationship: string | null = null) =>
  Number(raw.prepare('INSERT INTO people (name, company, relationship) VALUES (?, ?, ?)').run(name, company, relationship).lastInsertRowid);
const page = (id: number) => raw.prepare("INSERT INTO context_pages (key, kind, person_id, title, now_json, history_json) VALUES (?, 'person', ?, 'x', '{}', '[]')").run(`person:${id}`, id);

const alex = person('Alex Rivera', null, 'Partner');
const kit = person('Kit Park', null, 'son');
const jordan = person('Jordan Lee', 'Example Co');
const casey1 = person('Casey Able', 'Example Co');
const casey2 = person('Casey Baker', null);
page(jordan); page(casey1); page(casey2);
person('Pat Stranger', null, 'lead'); // a lead with no page and no talks: not a thing

const PROJECTS = `# Projects
## Businesses & client work

| Project | Folder | Stage | Next step | Last touched |
|---|---|---|---|---|
| Example Bakery | ~/Projects/example-bakery | Launched | Test the new price | 2026-01-10 |
| Corner Shop Site | corner-shop | Building | Shop photos | 2026-01-10 |

## Personal projects

| Project | Folder | Stage | Next step | Area |
|---|---|---|---|---|
| Garden plan (the veggie beds) | | Planning | Order seeds | garden |

## Other

| Project | Stage | Next step |
|---|---|---|
| Talks & podcasts | Building | Call the host |
`;

// Projects file parsing, including the table with no Folder column.
const rows = ent.parseProjects(PROJECTS);
assert.deepEqual(rows.map((r) => [r.name, r.folder, r.stage, r.area]), [
  ['Example Bakery', '~/Projects/example-bakery', 'Launched', null], ['Corner Shop Site', 'corner-shop', 'Building', null],
  ['Garden plan (the veggie beds)', null, 'Planning', 'garden'], ['Talks & podcasts', null, 'Building', null],
]);
assert.ok(ent.projectAliases(rows[2]!).includes('the veggie beds'));
assert.ok(ent.projectAliases(rows[0]!).map(ent.norm).includes('example bakery'));
assert.ok(ent.areaWords(/\b(garden|tomatoes)\b/i).includes('tomatoes'));

const fid = dbm.saveFact({ subject: 'Example Bakery', predicate: 'price', object: '$12 loaf', fact_type: 'current', source: 'manual' });
const r = ent.seedEntities({ projectsMd: PROJECTS });
assert.ok(r.entities >= 12, `seeded ${r.entities}`);

// Kinds and links.
const bakery = ent.getEntity('project:example-bakery')!;
assert.equal(bakery.kind, 'business');
assert.ok(bakery.folder?.endsWith('/Projects/example-bakery') && !bakery.folder.startsWith('~'), 'a ~ folder is expanded');
const garden = ent.getEntity('project:garden-plan')!;
assert.equal(garden.kind, 'project');
assert.equal(garden.name, 'Garden plan');
assert.equal(ent.getEntity(`person:${alex}`)!.note, 'Partner', 'a stated relationship makes a thing even without a page');
assert.ok(!ent.findEntities('Pat Stranger').length, 'a bare lead is not a thing');
assert.ok(ent.neighbors(garden.id).some((n) => n.rel === 'part of' && n.entity.key === 'area:garden'));
assert.ok(ent.neighbors(ent.getEntity(`person:${jordan}`)!.id).some((n) => n.rel === 'works at' && n.entity.name === 'Example Co'));
assert.ok(ent.neighbors(ent.getEntity('me')!.id).some((n) => n.rel === 'partner' && n.dir === 'in'));
assert.equal(ent.getEntity('me')!.name, 'Robin', "the owner's name comes from the profile");

// Finding things in text.
const keys = (t: string) => ent.findEntities(t).map((f) => f.key);
assert.deepEqual(keys('Draft a price note for example bakery'), ['project:example-bakery']);
assert.deepEqual(keys('how are the veggie beds doing'), ['project:garden-plan']);
assert.ok(keys('Breakfast with Jordan before the meeting').includes(`person:${jordan}`), 'an only Jordan is Jordan');
assert.ok(!keys('Ask Casey about it').length, 'two Caseys: nobody');
assert.deepEqual(keys('Ask Casey Able about it'), [`person:${casey1}`]);
assert.ok(keys('Did Kip finish homework').includes(`person:${kit}`), "the profile's nickname finds the person");
assert.ok(keys('water the tomatoes').includes('area:garden'), "an area's words find it");
assert.ok(!keys('I went home early').length, 'plain words are weak and never win alone');

// Facts filed under things.
assert.equal((raw.prepare('SELECT entity_id FROM facts WHERE id = ?').get(fid) as { entity_id: number }).entity_id, bakery.id);
assert.equal(ent.factsFor(bakery.id)[0]?.object, '$12 loaf');

// Learned links survive a reseed; seed links are rebuilt.
ent.link(ent.getEntity(`person:${jordan}`)!.id, bakery.id, 'advises', 'chat');
ent.seedEntities({ projectsMd: PROJECTS });
assert.ok(ent.neighbors(bakery.id).some((n) => n.rel === 'advises'), 'learned link kept');
assert.equal(ent.getEntity('project:example-bakery')!.id, bakery.id, 'ids are stable across reseeds');
assert.match(ent.describe(bakery.id), /Example Bakery \(business; Launched/);

// A thing no source names any more is dropped; one with a learned link stays.
raw.prepare('UPDATE people SET relationship = NULL WHERE id = ?').run(alex);
raw.prepare("UPDATE entities SET seen_at = '2000-01-01' WHERE key = ?").run(`person:${alex}`);
ent.seedEntities({ projectsMd: PROJECTS });
assert.equal(ent.getEntity(`person:${alex}`), null, 'stale thing pruned');
raw.prepare("UPDATE entities SET seen_at = '2000-01-01' WHERE key = 'project:corner-shop-site'").run();
ent.seedEntities({ projectsMd: PROJECTS.replace(/\| Corner Shop Site.*\n/, '') });
assert.equal(ent.getEntity('project:corner-shop-site'), null);
assert.ok(ent.getEntity(`person:${jordan}`), 'a person with a learned link stays');

// Forgetting a thing removes it, its names and its links on either side, and unfiles its facts.
const jordanId = ent.getEntity(`person:${jordan}`)!.id;
const kept = dbm.saveFact({ subject: 'loaves', predicate: 'note', object: 'Sourdough on Fridays', fact_type: 'current', source: 'manual' });
raw.prepare('UPDATE facts SET entity_id = ? WHERE id = ?').run(bakery.id, kept);
const plan = forgetPlan({ subject: 'Example Bakery' });
assert.deepEqual(plan.thingIds, [bakery.id]);
const done = applyForget(plan);
assert.equal(done.things, 1);
assert.equal(ent.getEntity('project:example-bakery'), null);
assert.ok(!ent.neighbors(jordanId).some((n) => n.entity.id === bakery.id), 'links on the other side are gone too');
assert.ok(!ent.neighbors(ent.getEntity('me')!.id).some((n) => n.entity.id === bakery.id), 'links where it is the second side are gone');
assert.equal((raw.prepare('SELECT COUNT(*) n FROM entity_aliases WHERE entity_id = ?').get(bakery.id) as { n: number }).n, 0);
assert.equal((raw.prepare('SELECT entity_id FROM facts WHERE id = ?').get(kept) as { entity_id: number | null }).entity_id, null, 'its other facts are kept, unfiled');

ent.seedEntities({ projectsMd: PROJECTS });
assert.equal(ent.getEntity('project:example-bakery'), null, 'a forgotten thing is not reseeded from projects.md');

console.log('entities: all passed');
