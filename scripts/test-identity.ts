// One identity per person: identifiers, aliases, edges, reversible merges, the owner's own row, the record's links and
// the owner's answers, on an isolated database. Made-up people and 555 numbers only.
//   npm run test:identity
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-identity-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(root, 'context');
writeFileSync(join(root, 'profile.json'), JSON.stringify({
  botName: 'Pip', householdName: 'Test House',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [],
  people: [{ name: 'Jo', fullName: 'Jo Rivera', relationship: 'mother', aliases: ['Mama Jo'] }, { name: 'Casey', fullName: 'Casey Lin', relationship: 'wife' }],
}));
process.env.ASSISTANT_PROFILE_PATH = join(root, 'profile.json');
process.env.USER_OWNER = '+15555550100';
delete process.env.USER_OWNER_EMAIL;

const dbm = await import('../src/db.js');
const db = dbm.default;
const I = await import('../src/people/identity.js');
const E = await import('../src/memory/episodes.js');
const tools = (await import('../src/tools/people.js')).peopleTools;
const tool = (name: string) => tools.find((t) => t.definition.name === name)!.handler;
const OWNER = { groupKey: 'admin', userId: 'owner' };

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const person = (name: string, o: { phone?: string; email?: string; notes?: string; company?: string } = {}) => {
  const id = Number(db.prepare('INSERT INTO people (name, notes, company) VALUES (?, ?, ?)').run(name, o.notes ?? null, o.company ?? null).lastInsertRowid);
  if (o.phone) db.prepare('INSERT INTO person_phones (phone, person_id) VALUES (?, ?)').run(o.phone.replace(/\D/g, '').slice(-10), id);
  if (o.email) db.prepare('INSERT INTO person_emails (email, person_id) VALUES (?, ?)').run(o.email.toLowerCase(), id);
  return id;
};
const text = (chat: string, sender: string, body: string) => Number(db.prepare("INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES (?, ?, ?, ?, '2026-11-19T12:00:00Z')").run(chat, sender, sender === 'me' ? 'out' : 'in', body).lastInsertRowid);
const usage = () => (db.prepare('SELECT COUNT(*) AS n FROM llm_usage').get() as { n: number }).n;

const me = person('Rivera, Alex', { phone: '5555550100' });
const mom = person('Jo Rivera', { phone: '5555550101', email: 'Jo.Rivera@Example.com' });
const bro = person('Sam Rivera', { phone: '5555550102' });
const wife = person('Casey Lin', { phone: '5555550103' });
const teacher = person('Pat Lee', { email: 'lee@school.example' });
const msLee = person('Ms. Lee');
const bot = person('Pip');
const news = person('Daily Brief', { email: 'brief@mail.beehiiv.com' });
const pair = person("Sam's parents");
text('12345', '12345', 'Zelle message from Example Bank @ 1-800-555-0199. JO RIVERA sent you $200.00. "gift"');
text('+15555550103', '+15555550103', 'Hi Ms. Lee, thank you. We can\'t meet today.');
db.prepare("INSERT INTO jobs (title, kind, check_spec) VALUES ('You told Ms. Lee: reply tomorrow', 'text_loop', ?)").run(JSON.stringify({ chat_id: '+15555550103', who: 'Ms. Lee' }));

await check('normalising: E.164 phones (North American default, + keeps its country), short codes out, lowercase emails, payer names', () => {
  assert.equal(I.normalizePhone('(555) 555-0100'), '+15555550100');
  assert.equal(I.normalizePhone('1-555-555-0100'), '+15555550100');
  assert.equal(I.normalizePhone('+44 20 5555 0104'), '+442055550104');
  assert.equal(I.normalizePhone('12345'), null);
  assert.equal(I.normalizePhone('someone@example.com'), null);
  assert.equal(I.normalizeEmail('  Jo.Rivera@Example.COM '), 'jo.rivera@example.com');
  assert.equal(I.normalizeEmail('not an email'), null);
  assert.equal(I.normalizePayer(' Jo  Rivera  '), 'jo rivera');
  assert.equal(I.normalizePayee('A&B PAINTING L.L.C.'), 'a b painting l l c');
});

await check('the owner: found by their own phone, even filed "Rivera, Alex"', () => {
  assert.equal(I.ownerId(), me);
});

await check('before any seed, a phone or email only the contacts know still resolves', () => {
  assert.equal(I.resolveIdentifier('phone', '555.555.0102')?.personId, bro);
  assert.equal(I.resolveIdentifier('handle', 'jo.rivera@example.com')?.personId, mom);
  assert.equal(I.resolveIdentifier('phone', '5555550177'), null);
});

let seeded = { identifiers: 0, edges: 0 };
await check('seed: contacts, the assistant and a newsletter marked as not people, a relationship phrase asked about; a rerun adds nothing', () => {
  seeded = I.seedIdentity();
  assert.ok(seeded.identifiers >= 6, `identifiers ${seeded.identifiers}`);
  assert.equal(I.notAPerson(bot), 'assistant');
  assert.equal(I.notAPerson(news), 'newsletter');
  assert.equal(I.notAPerson(pair), 'relationship_phrase');
  assert.ok(db.prepare("SELECT 1 FROM identity_asks WHERE kind = 'split'").get());
  assert.equal(I.resolveIdentifier('email', 'brief@mail.beehiiv.com'), null, 'a newsletter is never someone');
  assert.deepEqual(I.seedIdentity(), { identifiers: 0, edges: 0 });
});

await check('the profile: nicknames are aliases, and the owner\'s mother and wife are edges the owner set', () => {
  assert.deepEqual(I.candidatesForName('Mama Jo'), [mom]);
  assert.deepEqual(I.resolveMention('my mom', me), { personId: mom, via: 'edge mother' });
  assert.equal(I.resolveMention('my wife', me).personId, wife);
  assert.ok(db.prepare("SELECT 1 FROM person_edges WHERE from_person = ? AND rel = 'mother' AND to_person = ? AND set_by = 'owner'").get(me, mom));
});

await check('payer name from a Zelle text resolves to Mom, with zero model calls', () => {
  const before = usage();
  const z = I.payerFromAlert('Zelle message from Example Bank @ 1-800-555-0199. JO RIVERA sent you $200.00. "gift"');
  assert.deepEqual(z, { bank: 'Example', name: 'JO RIVERA', amount: 200, direction: 'in' });
  assert.deepEqual(I.resolveIdentifier('bank_payer_name', '  jo   rivera '), { personId: mom, via: 'identifier_exact' });
  assert.equal(I.resolveIdentifier('handle', '+1 555 555 0101')?.personId, mom);
  assert.equal(I.payerFromAlert('Your package was delivered'), null);
  assert.equal(usage(), before);
});

await check("mentions go through the speaker's edges: the owner's mom, a brother's mom, never Mom for the wife", () => {
  I.addEdge(me, 'sibling', bro, 'test', 'owner');
  assert.equal(I.resolveMention('Mom', bro).personId, mom);
  const w = I.resolveMention('my mom', wife);
  assert.equal(w.personId, null);
  assert.match(w.ask ?? '', /Who is Casey's mom\?/);
  const nana = I.createNode('Nell', 'person', 'test');
  I.addEdge(wife, 'mother', nana, 'test', 'owner');
  assert.equal(I.resolveMention('my mom', wife).personId, nana);
  assert.equal(I.resolveMention("Casey's mom", me).personId, nana);
  assert.equal(I.resolveMention('Nobody Known', me).personId, null);
});

await check('merge is a logged event, and undo gives back identifiers, aliases and edges; contact rows are never touched', () => {
  const dup = person('Jo R', { email: 'jo.second@example.com' });
  I.seedIdentity();
  I.addEdge(dup, 'friend', bro, 'test', 'owner');
  const rows = (db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;
  const id = I.mergePeople(mom, [dup], { by: 'owner', reason: 'the owner said they are one' });
  assert.equal(I.canonicalPerson(dup), mom);
  assert.equal(I.resolveIdentifier('email', 'jo.second@example.com')?.personId, mom);
  assert.equal(I.resolveMention('Jo R', me).personId, mom);
  assert.ok(db.prepare("SELECT 1 FROM person_edges WHERE from_person = ? AND rel = 'friend' AND to_person = ?").get(mom, bro));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n, rows, 'no contact row deleted');
  I.undoMerge(id);
  assert.equal(I.canonicalPerson(dup), dup);
  assert.equal(I.resolveIdentifier('email', 'jo.second@example.com')?.personId, dup);
  assert.equal(I.resolveMention('Jo R', me).personId, dup);
  assert.ok(!db.prepare("SELECT 1 FROM person_aliases WHERE person_id = ? AND alias_norm = 'jo r'").get(mom));
  assert.ok(db.prepare("SELECT 1 FROM person_edges WHERE from_person = ? AND rel = 'friend' AND to_person = ?").get(dup, bro));
  assert.ok(!db.prepare("SELECT 1 FROM person_edges WHERE from_person = ? AND rel = 'friend' AND to_person = ?").get(mom, bro));
  assert.ok((db.prepare('SELECT undone_at FROM merge_events WHERE id = ?').get(id) as { undone_at: string | null }).undone_at);
});

await check('a label guard: a text loop calling the wife\'s number "Ms. Lee" never moves her number or merges her', () => {
  assert.equal(I.addIdentifier(msLee, 'phone', '+15555550103', 'job label'), 'conflict');
  assert.equal(I.resolveIdentifier('phone', '+15555550103')?.personId, wife);
  assert.equal(I.chatCounterpart('+15555550103'), wife);
  assert.ok(db.prepare("SELECT 1 FROM identity_asks WHERE kind = 'label_conflict' AND question LIKE '%Ms. Lee%'").get());
  const ps = I.proposeMerges();
  assert.ok(!ps.some((p) => [p.keep, ...p.from].includes(wife) && [p.keep, ...p.from].some((x) => x === msLee || x === teacher)));
  const other = I.createNode('Other Casey', 'person', 'test');
  I.addIdentifier(other, 'phone', '+15555550199', 'test');
  assert.throws(() => I.mergePeople(wife, [other], { by: 'rule', reason: 'name' }), /different phones/);
  assert.equal(I.canonicalPerson(other), other);
});

await check('rules: a bare same-name row auto-merges; a title-and-surname row only gets a question; the assistant is nobody', () => {
  const twin = person('Sam Rivera');
  const r = I.applyProposals();
  assert.ok(r.merged >= 1);
  assert.equal(I.canonicalPerson(twin), bro);
  assert.equal(I.canonicalPerson(msLee), msLee);
  assert.equal(I.resolveMention('Pip', me).personId, null);
});

await check('the record: a text links its sender through the identity model, merges followed, the owner never on it', () => {
  const dup = person('Casey L', { phone: '5555550104' });
  I.seedIdentity();
  I.mergePeople(wife, [dup], { by: 'owner', reason: 'test' });
  const t = text('+15555550104', '+15555550104', 'running late');
  const o = text('+15555550100', '+15555550100', 'note to self');
  E.fillEpisodes(['imessage']);
  const on = (row: number) => (db.prepare('SELECT DISTINCT p.person_id FROM episode_people p JOIN episodes e ON e.id = p.episode_id WHERE e.source_ref = ?').all(`imessage_log:${row}`) as Array<{ person_id: number }>).map((r) => r.person_id);
  assert.deepEqual(on(t), [wife], 'the merged number is the wife');
  assert.deepEqual(on(o), [], 'the owner is never a person on their own record');
  assert.ok(db.prepare("SELECT 1 FROM episode_handles WHERE value_norm = '+15555550104'").get(), 'the raw handle is kept');
});

await check('a number saved later heals past entries', () => {
  const t = text('+15555550188', '+15555550188', 'hi it is Rae');
  E.fillEpisodes(['imessage']);
  const ref = `imessage_log:${t}`;
  const on = () => (db.prepare('SELECT DISTINCT p.person_id FROM episode_people p JOIN episodes e ON e.id = p.episode_id WHERE e.source_ref = ?').all(ref) as Array<{ person_id: number }>).map((r) => r.person_id);
  assert.deepEqual(on(), []);
  const rae = person('Rae Newton');
  assert.equal(I.addIdentifier(rae, 'phone', '+1 555 555 0188', 'test'), 'added');
  assert.deepEqual(on(), [rae]);
});

await check('tools: same_person merges (owner only), undo_same_person lists and undoes, people_questions lists and answers', async () => {
  const a = person('Robin Park', { phone: '5555550120' });
  const b = person('Robbie Park');
  I.seedIdentity();
  assert.match(String(await tool('same_person')({ keep: 'Robin Park', same_as: ['Robbie Park'] }, { groupKey: 'admin', userId: 'casey' })), /Only the owner/);
  const r = String(await tool('same_person')({ keep: `#person:${a}`, same_as: ['Robbie Park'] }, OWNER));
  assert.match(r, /now count as Robin Park/);
  assert.equal(I.canonicalPerson(b), a);
  const list = String(await tool('undo_same_person')({}, OWNER));
  const mid = list.split('\n').find((l) => l.startsWith('Robbie Park'))!.match(/undo id (\S+)/)![1];
  assert.match(String(await tool('undo_same_person')({ merge_id: mid }, OWNER)), /two people again/);
  assert.equal(I.canonicalPerson(b), b);
  // A question, answered yes, merges.
  I.ask('merge', `merge:${a}<${b}`, 'Is Robbie Park the same person as Robin Park?', [{ keep: a, from: [b], auto: false, why: 'test' }]);
  const qs = String(await tool('people_questions')({}, OWNER));
  const qid = Number(qs.split('\n').find((l) => l.includes('Robbie Park'))!.match(/^#(\d+)/)![1]);
  assert.match(String(await tool('people_questions')({ answer_id: qid, yes: true }, OWNER)), /Merged/);
  assert.equal(I.canonicalPerson(b), a);
  assert.match(String(await tool('people_questions')({ answer_id: qid, yes: false }, OWNER)), /already answered/);
});

await check('"text Robbie": two contacts merged into one person are one person, not a question', async () => {
  const { resolveWho } = await import('../src/person-context.js');
  const who = resolveWho('robbie');
  assert.ok(who && !('ambiguous' in who), JSON.stringify(who));
  assert.equal(who.person?.name, 'Robin Park');
});

await check('find_person finds a nickname the profile gave', async () => {
  const out = String(await tool('find_person')({ query: 'Mama Jo' }, OWNER));
  assert.match(out, /Jo Rivera/);
});

await check('the old hard merge (people-merge script) carries the identity rows with the contact', () => {
  const keep = person('Lee Park', { phone: '5555550130' });
  const drop = person('Lee P', { phone: '5555550131' });
  I.seedIdentity();
  dbm.mergePeople(keep, [drop]);
  assert.equal(I.resolveIdentifier('phone', '5555550131')?.personId, keep);
});

console.log(`\n${passed} passed`);
process.exit(0);
