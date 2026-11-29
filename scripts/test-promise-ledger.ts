// The promise ledger: promises in sent mail, closing on evidence, the follow-through line in the Monday
// check-in, statuses kept out of promises. Isolated database, the email source stubbed, no model calls.
//   npm run test:promise-ledger
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-promises-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.USER_OWNER_EMAIL = 'alex@example.com';
process.env.USER_OWNER = '+12125550100';
process.env.OWNER_DOMAINS = 'work.example';
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  botName: 'Assistant',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [], people: [{ name: 'Robin', relationship: 'partner' }], groupsEnabled: ['admin'],
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');
delete process.env.PROMISE_LEDGER;

const rules = await import('../src/lib/memory-rules.js');
const db = await import('../src/db.js');
const L = await import('../src/promise-ledger.js');
const raw = db.default as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => any; all: (...a: unknown[]) => any[]; run: (...a: unknown[]) => any } };
const usage0 = (raw.prepare('SELECT COUNT(*) AS n FROM llm_usage').get() as { n: number }).n;

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { await fn(); passed++; console.log(`PASS ${name}`); }

const now = Date.parse('2026-11-17T15:00:00Z');
const sqlAgo = (days: number) => new Date(now - days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);

type Mail = { id: string; to: string; subject: string; body: string; date?: string; from?: string; attach?: boolean };
function message(m: Mail) {
  return {
    id: m.id, threadId: `t${m.id}`, subject: m.subject, from: m.from ?? 'Alex Rivera <alex@example.com>', to: m.to, cc: '',
    date: m.date ?? '2026-11-16T15:00:00Z', snippet: '', body: m.body, labels: ['SENT'], type: 'Sent', flags: 'SENT',
    fromEmail: (m.from ?? 'alex@example.com').match(/[^\s<]+@[^\s>]+/)?.[0]?.toLowerCase() ?? null, toEmails: [],
  };
}
/** A fake email source: listRecent gives metadata only (no bodies), readThread the full message. */
function source(mails: Mail[]) {
  return {
    kind: 'gmail' as const,
    listRecent: async (o: { query?: string } = {}) => mails.filter((m) => !o.query || (o.query === 'has:attachment' && m.attach)).map((m) => ({ ...message(m), body: '' })),
    search: async () => [],
    readThread: async (id: string) => ({ id, key: id, title: '', messages: mails.filter((m) => m.id === id).map(message) }),
    archive: async () => {},
    createDraft: async () => ({ id: 'd' }),
    ownerEmails: async () => new Set(['alex@example.com', 'alex.rivera@example.net']),
    isValidMessageId: () => true,
  };
}
const depsFor = (mails: Mail[]) => ({ source: async () => source(mails) as never, now: () => now });

await check('off by default; PROMISE_LEDGER=on turns it on', () => {
  assert.equal(L.ledgerOn({}), false);
  assert.equal(L.ledgerOn({ PROMISE_LEDGER: 'on' }), true);
});

await check('their own words stop at the quoted thread', () => {
  assert.equal(L.ownWords('Thanks!\nI\'ll send it.\n\nOn Tue, Nov 17, 2026 at 9:00 AM Pat <pat@example.org> wrote:\n> old'), "Thanks!\nI'll send it.");
  assert.equal(L.ownWords('Hi\n> quoted'), 'Hi');
});

await check('promise sentences: "I\'ll send" yes, "let me know" and questions no', () => {
  const s = L.promiseSentences("Great meeting today. I'll send you the deck by Friday. Let me know if you need anything. Should I call you?");
  assert.deepEqual(s, ["I'll send you the deck by Friday."]);
  assert.deepEqual(L.promiseSentences('Let me intro you to Dana this week.'), ['Let me intro you to Dana this week.']);
  assert.deepEqual(L.promiseSentences('Can you send me the file?'), []);
  assert.deepEqual(L.promiseSentences('I’ll share the notes tonight.'), ["I'll share the notes tonight."], 'curly apostrophe');
});

await check('recipients: names, bare addresses, "(via Google Docs)"', () => {
  assert.deepEqual(L.recipients('Pat Lee <Pat@Example.org>, robin (via Google Docs) <r@example.com>, z@example.io'),
    [{ name: 'Pat Lee', email: 'pat@example.org' }, { name: 'robin', email: 'r@example.com' }, { name: '', email: 'z@example.io' }]);
});

await check('promise shape: statuses and other people\'s promises are not the owner\'s', () => {
  assert.equal(rules.notAPromiseRow({ predicate: 'promised' }), null);
  assert.equal(rules.notAPromiseRow({ predicate: 'call commitment' }), null);
  assert.equal(rules.notAPromiseRow({ predicate: 'outreach_commitment' }), null);
  assert.ok(rules.notAPromiseRow({ predicate: 'haircut_plan' }));
  assert.ok(rules.notAPromiseRow({ predicate: 'health_concern' }));
  assert.ok(rules.notAPromiseRow({ predicate: 'awaiting' }));
});

await check('the reflection\'s status rows are saved as facts, its real promises stay promises', () => {
  const a = db.saveFact({ subject: 'Alex', predicate: 'haircut_plan', object: 'Wants a haircut Monday', fact_type: 'commitment', source: 'reflection' });
  const b = db.saveFact({ subject: 'Pat', predicate: 'promised', object: 'Send Pat the budget', fact_type: 'commitment', source: 'reflection' });
  const c = db.saveFact({ subject: 'Pat', predicate: 'status', object: 'Waiting on contract', fact_type: 'commitment', source: 'omi' });
  assert.equal(raw.prepare('SELECT fact_type FROM facts WHERE id = ?').get(a).fact_type, 'fact');
  assert.equal(raw.prepare('SELECT fact_type FROM facts WHERE id = ?').get(b).fact_type, 'commitment');
  assert.equal(raw.prepare('SELECT fact_type FROM facts WHERE id = ?').get(c).fact_type, 'commitment', 'other sources unchanged');
  raw.prepare('DELETE FROM facts').run();
});

const sent: Mail[] = [
  { id: 'm101', to: 'Pat Lee <pat@example.org>', subject: 'Re: Q1 plan', body: "Good talking.\nI'll send you the pricing deck tomorrow.\n\nOn Mon Pat wrote:\n> can you share pricing?" },
  { id: 'm102', to: 'Alex Rivera <alex@example.com>', subject: 'note to self', body: "I'll send myself this." },
  { id: 'm106', to: 'Alex <alex.rivera@example.net>', subject: 'other account', body: "I'll send it from here." },
  { id: 'm105', to: 'Alex at work <alex@work.example>', subject: 'Day recap', body: "I'll send the recap tomorrow." },
  { id: 'm103', to: 'Lead <lead@outreach.example>', subject: 'Hello', body: "I'll send you a sample." },
];
process.env.PROMISE_SKIP_DOMAINS = 'outreach.example';

await check('sent mail: a promise to Pat is filed once; mail to themselves, their own domains and skipped domains is not', async () => {
  const r = await L.runPromiseLedger(depsFor(sent));
  assert.equal(r.read, 1);
  assert.equal(r.filed, 1);
  const row = raw.prepare("SELECT * FROM facts WHERE fact_type = 'commitment'").get();
  assert.equal(row.subject.toLowerCase(), 'pat lee');
  assert.equal(row.object, "I'll send you the pricing deck tomorrow.");
  assert.equal(row.source, 'email');
  assert.equal(row.source_ref, 'email:m101');
  const pages = await import('../src/context-pages-build.js');
  assert.ok(pages.factAllowed(row, now), 'reaches the person page');
  assert.equal((await L.runPromiseLedger(depsFor(sent))).filed, 0, 'second pass files nothing new');
  raw.prepare("UPDATE facts SET created_at = ? WHERE source_ref = 'email:m101'").run(sqlAgo(2));
});

await check('no email source: nothing read, nothing filed', async () => {
  const r = await L.runPromiseLedger({ source: async () => null, now: () => now });
  assert.deepEqual(r, { read: 0, filed: 0, kept: 0 });
});

await check('a later email to Pat with the deck attached closes it, and the close is logged for undo', async () => {
  const later: Mail[] = [{ id: 'm104', to: 'Pat Lee <pat@example.org>', subject: 'Pricing deck', body: "Here's the deck we talked about.", date: '2026-11-17T14:00:00Z', attach: true }];
  const r = await L.runPromiseLedger(depsFor(later));
  assert.equal(r.kept, 1);
  const row = raw.prepare("SELECT * FROM facts WHERE source_ref LIKE 'email:m101%'").get();
  assert.ok(row.completed_at);
  assert.equal(row.active, 0);
  assert.match(row.source_ref, /kept: .*Pricing deck/);
  const log = raw.prepare("SELECT * FROM hygiene_log WHERE action = 'commitment_kept'").get();
  assert.equal(log.fact_id, row.id);
  const back = db.revertHygieneRun(log.run_id);
  assert.equal(back.reverted, 1);
  const again = raw.prepare('SELECT active, completed_at FROM facts WHERE id = ?').get(row.id);
  assert.equal(again.active, 1);
  assert.equal(again.completed_at, null, 'undo reopens it');
});

await check('an unrelated email to someone else keeps nothing', () => {
  const id = db.saveFact({ subject: 'Dana', predicate: 'promised', object: 'Intro Dana to the venue owner', fact_type: 'commitment', source: 'omi' });
  raw.prepare('UPDATE facts SET created_at = ? WHERE id = ?').run(sqlAgo(1), id);
  const closed = L.closeWithEvidence([{ id: '200', date: '2026-11-17T14:30:00Z', to: [{ name: 'Pat Lee', email: 'pat@example.org' }], subject: 'Lunch', body: 'See you Thursday', attachment: true }], now);
  assert.equal(closed.length, 0);
});

await check('follow-through: kept vs missed, noise and other people\'s promises left out, text loops counted', () => {
  raw.prepare('DELETE FROM hygiene_log').run();
  raw.prepare('DELETE FROM facts').run();
  const add = (o: { object: string; subject?: string; predicate?: string; days: number; kept?: boolean; retired?: boolean }) => {
    const id = db.saveFact({ subject: o.subject ?? 'Pat', predicate: o.predicate ?? 'promised', object: o.object, fact_type: 'commitment', source: 'omi' });
    raw.prepare('UPDATE facts SET created_at = ?, completed_at = ?, active = ? WHERE id = ?')
      .run(sqlAgo(o.days), o.kept ? sqlAgo(o.days - 1) : null, o.kept || o.retired ? 0 : 1, id);
  };
  add({ object: 'Send the deck', days: 10, kept: true });
  add({ object: 'Call the plumber back', days: 8, kept: true });
  add({ object: 'Share the budget sheet', days: 6 });
  add({ object: 'Review the contract', days: 5 });
  add({ object: 'Old noise', days: 7, retired: true });
  add({ object: 'Pat will send terms', predicate: 'awaiting', days: 7 });
  add({ object: 'Too new to count', days: 1 });
  add({ object: 'Too old to count', days: 30, kept: true });
  for (const [ref, status, days] of [['text:1:i_promised:a', 'done', 9], ['text:2:i_promised:b', 'stopped', 9], ['text:3:owe_reply:c', 'done', 9]] as const) {
    raw.prepare(`INSERT INTO jobs (title, kind, ref, status, created_at, updated_at) VALUES ('t', 'text_loop', ?, ?, ?, ?)`).run(ref, status, sqlAgo(days), sqlAgo(days));
  }
  const f = L.followThrough(now);
  assert.equal(f.total, 5);
  assert.equal(f.kept, 3);
  assert.equal(L.followThroughLine(now), `Promises kept: 3 of 5 (60%) from ${f.from} to ${f.to}.`);
});

await check('the line compares with last week\'s snapshot', () => {
  db.setMemory('promise-ledger', 'follow_through:2026-11-10', JSON.stringify({ kept: 2, total: 5, from: 'x', to: 'y' }));
  assert.match(L.followThroughLine(now), /up from 40% last week\.$/);
});

await check('Monday: the line is staged once for the morning check-in, and today\'s snapshot is kept', async () => {
  const staged: Array<{ source: string; line: string; subject?: string }> = [];
  const line = await L.stageWeeklyLine(now, (source, l, o) => staged.push({ source, line: l, subject: o.subject }));
  assert.match(line, /^Promises kept: 3 of 5/);
  assert.equal(staged.length, 1);
  assert.match(staged[0].line, /^🤝 Promises kept: 3 of 5 \(60%\)/);
  assert.equal(staged[0].subject, 'promise-ledger:2026-11-17');
  assert.ok(db.getMemory('promise-ledger', 'follow_through:2026-11-17'), 'snapshot for next week');
});

await check('fewer than three promises: no line, nothing staged', async () => {
  raw.prepare('DELETE FROM facts').run();
  raw.prepare('DELETE FROM jobs').run();
  assert.equal(L.followThroughLine(now), '');
  assert.equal(await L.stageWeeklyLine(now, () => { throw new Error('must not stage'); }), '');
});

await check('no model calls', () => {
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM llm_usage').get() as { n: number }).n, usage0);
});

rmSync(tempRoot, { recursive: true, force: true });
console.log(`\n${passed} passed`);
