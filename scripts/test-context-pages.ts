// Person and area pages: who gets one, what may go on one, what rebuilds, and where they may be read.
// Made-up people, example.com and 555 numbers only.
//   npm run test:context-pages
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-pages-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(tempRoot, 'context');
mkdirSync(join(tempRoot, 'context', 'shared'), { recursive: true });
writeFileSync(join(tempRoot, 'context', 'shared', 'profile.md'), 'ORIGINALPROFILE\n');
writeFileSync(join(tempRoot, 'context', 'shared', 'areas.json'), JSON.stringify([{ key: 'garden', title: 'The garden', words: ['garden', 'tomatoes'] }]));
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  botName: 'Assistant', householdName: 'Test House',
  owner: { id: 'owner', name: 'Robin', fullName: 'Robin Park', tone: 'direct', role: 'admin', allowedGroups: ['admin', 'family', 'home'] },
  members: [{ id: 'dana', name: 'Dana', tone: 'warm', role: 'member', allowedGroups: ['family', 'admin'] }],
  people: [{ name: 'Kit', fullName: 'Kit Park', relationship: 'son', aliases: ['Kip', 'Kitt'] }],
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');

const dbm = await import('../src/db.js');
const pages = await import('../src/context-pages.js');
const build = await import('../src/context-pages-build.js');
const { loadSystemBlocks, isOwnerOwnChat } = await import('../src/context-resolver.js');
const { personContextBlock } = await import('../src/person-context.js');
const { currentLlmContext } = await import('../src/lib/llm-context.js');
type Group = Parameters<typeof loadSystemBlocks>[0];
type U = Parameters<typeof loadSystemBlocks>[1];

const raw = dbm.default as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => { lastInsertRowid: number | bigint } } };
const person = (name: string) => Number(raw.prepare('INSERT INTO people (name) VALUES (?)').run(name).lastInsertRowid);
const NOW = Date.now();
const ago = (d: number) => new Date(NOW - d * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
const talk = (id: number, days = 2, summary = 'Talked', channel = 'in-person', ref: string | null = 'omi:c1') => Number(raw.prepare('INSERT INTO interactions (person_id, channel, summary, ref, occurred_at) VALUES (?, ?, ?, ?, ?)').run(id, channel, summary, ref, ago(days)).lastInsertRowid);
const fact = (subject: string, predicate: string, object: string, o: { type?: string; source?: string; ref?: string; sensitive?: boolean; person?: number; group?: string; created?: number; completed?: boolean } = {}) => {
  const id = dbm.saveFact({ subject, predicate, object, fact_type: o.type ?? 'current', source: o.source ?? 'manual', source_ref: o.ref, sensitive: o.sensitive ?? false, person_id: o.person, group_id: o.group });
  if (o.created) raw.prepare('UPDATE facts SET created_at = ? WHERE id = ?').run(ago(o.created), id);
  if (o.completed) raw.prepare("UPDATE facts SET completed_at = datetime('now') WHERE id = ?").run(id);
  return Number(id);
};

const kit = person('Kit Park'); talk(kit);
const kipRow = person('Kip'); talk(kipRow, 3, 'Kip row talk');
const jordan = person('Jordan Lee'); talk(jordan, 1, 'Went over the budget plan', 'in-person', 'omi:c9'); talk(jordan, 8, 'Budget chat', 'email', 'x');
const caseyA = person('Casey Able'); talk(caseyA); const caseyB = person('Casey Baker'); talk(caseyB);
talk(person('Unknown restaurant staff'));
talk(person('Bill'));
talk(person('Robin Park'));
const old = person('Old Contact'); talk(old, 200, 'long ago');

fact('Jordan Lee', 'role', 'Runs the budget review', { person: jordan, source: 'email' });
fact('Jordan Lee', 'plan', 'HEARDLINE their board meets Thursday', { person: jordan, source: 'omi', ref: 'omi:c9', sensitive: true });
fact('Jordan Lee', 'promised', 'Send Jordan the OPENMEMO', { type: 'commitment', person: jordan, source: 'manual' });
fact('Jordan Lee', 'promised', 'Send Jordan the STALEPLAN', { type: 'commitment', person: jordan, source: 'omi', ref: 'omi:c3', created: 30 });
fact('Jordan Lee', 'promised', 'Send Jordan the KEPTMEMO', { type: 'commitment', person: jordan, source: 'manual', completed: true });
fact('Jordan Lee', 'awaiting_reply', 'THEIRLOOP Jordan will confirm the budget', { type: 'commitment', person: jordan, source: 'manual' });
const SECRET = /NEVER[A-Z]*/;
fact('Jordan Lee', 'note', 'NEVERREFLECT nightly note', { person: jordan, source: 'reflection' });
fact('Jordan Lee', 'note', 'NEVERPRIVATE from a private chat', { person: jordan, ref: 'private:home' });
fact('Jordan Lee', 'note', 'NEVERSENSITIVE candor', { person: jordan, source: 'context-import', sensitive: true });
fact('Jordan Lee', 'note', 'NEVERMEDIA a show', { person: jordan, source: 'omi-media' });
raw.prepare("INSERT INTO person_phones (person_id, phone) VALUES (?, '2025550123')").run(jordan);
const textRow = (rowid: number, text: string, scope: string | null) => raw.prepare("INSERT INTO imessage_log (rowid_src, chat_id, sender, direction, text, ts, privacy_scope) VALUES (?, '+12025550123', '+12025550123', 'in', ?, ?, ?)").run(rowid, text, ago(1), scope);
textRow(1, 'NEVERTEXT family-scoped', 'family');
textRow(2, 'Can you send the OKTEXT by Friday', null);
fact('Kitt', 'note', 'Kitt likes dinosaur stickers', { source: 'omi', ref: 'omi:c4', sensitive: true });
fact('Casey', 'note', 'AMBIGUOUS Casey fact', { source: 'manual' });
fact('dentist', 'note', 'Dr. Example said the crown is healing', { source: 'manual' });
fact('neurologist visit', 'result', 'HEALTHHEARD the scan was clear', { source: 'omi', ref: 'omi:c7', sensitive: true });
fact('insurance card', 'lives', 'The insurance card lives in the blue folder', { source: 'manual' });
fact('fridge', 'note', 'Plumber said the fridge line is fine', { source: 'manual' });
fact('garden', 'note', 'Tomatoes go in the back bed in May', { source: 'manual' });

let calls = 0;
const contexts: Array<{ caller: string; lane: string }> = [];
const fake: import('../src/context-pages-build.js').Complete = async (prompt) => {
  calls++;
  contexts.push({ caller: currentLlmContext().caller, lane: currentLlmContext().lane });
  const found = [...prompt.matchAll(/^((?:fact|contact|text|call|errand):\d+) \|.*\| (.*)$/gm)];
  return {
    costMicros: 40_000,
    text: JSON.stringify({
      now: [...found.slice(0, 8).map((m) => ({ text: `NOW from ${m[1]}: ${m[2]}`, refs: [m[1]] })), { text: 'MADEUP cites nothing real', refs: ['fact:99999999'] }, { text: 'MADEUP no refs', refs: [] }],
      next: [],
      history: found.slice(0, 2).map((m) => ({ date: '2026-10-01', text: `HIST from ${m[1]}`, refs: [m[1]] })),
    }),
  };
};

const group = (key: string, audience?: 'private' | 'shared') => ({ key, name: key, contextPath: `context/${key}`, tools: [], audience }) as unknown as Group;
const owner = { id: 'owner', name: 'Robin', phone: '', role: 'admin', tone: 'direct', allowedGroups: ['admin', 'family', 'home'] } as unknown as U;
const partner = { id: 'dana', name: 'Dana', phone: '', role: 'member', tone: 'warm', allowedGroups: ['family', 'admin'] } as unknown as U;
const scheduled = { ...owner, systemAuthored: true } as unknown as U;
const dynamicFor = (g: Group, u: U, m: string) => loadSystemBlocks(g, u, m).dynamic;

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS  ${name}`); }
const allText = (p: NonNullable<ReturnType<typeof pages.getPage>>) => JSON.stringify([p.now, p.history]);

try {
  await check('a dry run saves nothing and calls no model', async () => {
    const r = await build.buildPages({ mode: 'full', dryRun: true, complete: fake, nowMs: NOW });
    assert.equal(calls, 0);
    assert.equal(pages.allPages().length, 0);
    assert.ok(r.pages >= 6);
    assert.equal(existsSync(build.proposedProfilePath()), false);
  });

  await build.buildPages({ mode: 'full', complete: fake, nowMs: NOW });

  await check('one page per person dealt with in 90 days; junk rows and the owner are skipped; the profile\'s nicknames join one page', () => {
    const titles = pages.allPages('person').map((p) => p.title);
    assert.ok(titles.includes('Jordan Lee') && titles.includes('Kit Park'));
    for (const t of ['Unknown restaurant staff', 'Bill', 'Robin Park', 'Old Contact', 'Kip']) assert.ok(!titles.includes(t), t);
    assert.equal(pages.findPageKey('Kitt'), `person:${kit}`, 'a nickname from the profile');
    assert.equal(pages.findPageKey('kip'), `person:${kit}`, 'the stray "Kip" row joins the page');
    assert.equal(pages.findPageKey('Casey'), null, 'two Caseys: no page');
    assert.match(allText(pages.getPage(`person:${kit}`)!), /dinosaur stickers/);
  });

  await check('Now and History are separate, and every line cites real evidence', () => {
    const p = pages.getPage(`person:${jordan}`)!;
    assert.ok(p.now.current.length && p.history.length);
    assert.doesNotMatch(allText(p), /MADEUP/);
    assert.ok([...p.now.current, ...p.history].every((l) => l.src.length > 0));
  });

  await check('promises come from the rows: open both ways, an old guess is "no answer", a kept one is history', () => {
    const p = pages.getPage(`person:${jordan}`)!;
    assert.match(JSON.stringify(p.now.iOwe), /OPENMEMO/);
    assert.match(JSON.stringify(p.now.theyOwe), /THEIRLOOP/);
    assert.match(JSON.stringify(p.now.unknown), /STALEPLAN/);
    assert.doesNotMatch(JSON.stringify([p.now.iOwe, p.now.theyOwe, p.now.unknown]), /KEPTMEMO/);
  });

  await check('never on a page: reflection, private chats, sensitive non-Omi facts, media, family-scoped texts', () => {
    for (const p of pages.allPages()) assert.doesNotMatch(allText(p), SECRET, p.key);
    assert.match(allText(pages.getPage(`person:${jordan}`)!), /OKTEXT/);
    assert.ok(pages.getPage(`person:${jordan}`)!.now.current.some((l) => l.heard), 'what Omi heard is marked heard');
  });

  await check('the model runs in the batch lane under its own name', () => {
    assert.ok(contexts.length > 0 && contexts.every((c) => c.lane === 'batch' && c.caller === 'context-pages:full'));
  });

  await check('rebuilds only what changed; the budget keeps the good page', async () => {
    const before = calls;
    const r = await build.buildPages({ mode: 'nightly', complete: fake, nowMs: NOW });
    assert.equal(r.changed, 0); assert.equal(calls, before);
    fact('Jordan Lee', 'role', 'Now runs the quarterly review too', { person: jordan, source: 'manual' });
    const tight = await build.buildPages({ mode: 'nightly', complete: fake, nowMs: NOW, maxUsd: 0 });
    assert.equal(tight.stoppedOnBudget, true);
    assert.equal(pages.getPage(`person:${jordan}`)!.status, 'ok', 'the old page stays');
    const r2 = await build.buildPages({ mode: 'nightly', complete: fake, nowMs: NOW });
    assert.ok(r2.changed >= 1 && r2.modelCalls >= 1);
  });

  await check('areas: the defaults plus the owner\'s own (areas.json)', () => {
    assert.match(JSON.stringify(pages.getPage('area:health')), /crown is healing/);
    assert.match(JSON.stringify(pages.getPage('area:home')), /fridge line/);
    assert.match(JSON.stringify(pages.getPage('area:garden')), /back bed/);
  });

  await check('the owner\'s own chat: the page for who or what the message is about', () => {
    assert.equal(isOwnerOwnChat(group('admin'), owner), true);
    assert.match(dynamicFor(group('admin'), owner, 'what is going on with Jordan Lee'), /--- Pages[\s\S]*Jordan Lee/);
    assert.match(dynamicFor(group('admin'), owner, 'when is the next dentist visit'), /Health/);
  });

  await check('NEVER in shared, partner, family, scheduled or work chats', () => {
    const msgs = ['what is going on with Jordan Lee', 'text Jordan Lee', 'prep me for my call with Jordan Lee', 'when is the next dentist visit'];
    const cases: Array<[string, Group, U]> = [
      ['family', group('family', 'shared'), owner], ['family, partner', group('family', 'shared'), partner],
      ['admin, shared', group('admin', 'shared'), owner], ['admin, partner', group('admin'), partner],
      ['scheduled run', group('admin'), scheduled], ['work', group('work'), owner],
    ];
    // Pages never; and what Omi heard never reaches anyone else's eyes (the owner's own background runs and work chat
    // keep their facts as before).
    const othersRead = new Set(['family', 'family, partner', 'admin, shared', 'admin, partner']);
    for (const [name, g, u] of cases) for (const m of msgs) assert.doesNotMatch(dynamicFor(g, u, m), othersRead.has(name) ? /--- Pages|Their page:|NOW from|HEARDLINE/ : /--- Pages|Their page:|NOW from/, `${name}: ${m}`);
    assert.doesNotMatch(personContextBlock('text Jordan Lee', NOW, { ownerChat: false }), /Their page:|HEARDLINE/);
  });

  await check('"text Jordan": who that is and what is live, the page only in the owner\'s own chat', () => {
    const b = personContextBlock('text Jordan Lee', NOW, { ownerChat: true });
    assert.match(b, /Who the owner means: Jordan Lee/);
    assert.match(b, /Their page:/);
    assert.match(b, /You owe:/);
    assert.match(b, /OKTEXT/);
    assert.match(b, /offer the obvious reply/);
    assert.match(personContextBlock('text Casey', NOW, { ownerChat: true }), /could be Casey Able or Casey Baker/);
    assert.equal(personContextBlock('what time is it', NOW), '');
  });

  await check('prep 25 minutes before, not earlier, gone after the start; one line', () => {
    const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
    assert.equal(pages.prepForEvent({ title: 'Coffee with Jordan Lee', start: at(40) }, NOW), null);
    const p = pages.prepForEvent({ title: 'Coffee with Jordan Lee', start: at(20) }, NOW)!;
    assert.equal(p.people[0].name, 'Jordan Lee');
    assert.match(pages.prepNote(p), /^You owe Jordan: .*OPENMEMO/);
    assert.equal(pages.prepForEvent({ title: 'Coffee with Jordan Lee', start: at(-5) }, NOW), null);
    assert.ok(pages.prepForEvent({ title: 'Dentist checkup', start: at(10) }, NOW)?.health, 'a medical appointment gets the Health page');
  });

  await check('the proposed profile comes from area pages only, nothing heard, and profile.md is left alone', () => {
    const text = readFileSync(build.proposedProfilePath(), 'utf8');
    assert.match(text, /# About the owner: proposed/);
    assert.doesNotMatch(text, /HEALTHHEARD|HEARDLINE/);
    assert.equal(readFileSync(join(tempRoot, 'context', 'shared', 'profile.md'), 'utf8'), 'ORIGINALPROFILE\n');
  });

  await check('forget a page by its title: gone with its names', async () => {
    const F = await import('../src/memory/forget.js');
    const plan = F.forgetPlan({ subject: 'Kit Park' });
    assert.equal(plan.pageIds.length, 1);
    F.applyForget(plan);
    assert.equal(pages.getPage(`person:${kit}`), null);
    assert.equal(pages.findPageKey('Kitt'), null);
  });

  await check('a forgotten page stays gone after the next rebuild', async () => {
    await build.buildPages({ mode: 'full', complete: fake, nowMs: NOW });
    assert.equal(pages.getPage(`person:${kit}`), null);
  });

  console.log(`\n${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
process.exit(0);
