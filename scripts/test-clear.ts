// Clear it with a reason (src/items/clear.ts): one clear closes as the owner, a reason right after upgrades that same
// close, undo restores, three not-mine (or wrong) from one source asks once to stop it, stop blocks the next one
// (logged), keep asks again only after 3 more strikes, "wrong" lands on the own-mistakes list, the owner's own to-dos
// are never struck, a blocked text thread makes no new loops, learned_rules lists and turns back on, and forget takes
// the rules too. Isolated DB, the model stubbed, nothing sent.
//   npm run test:clear
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'assistant-clear-'));
process.env.ASSISTANT_DB_PATH = join(root, 't.db');
process.env.ASSISTANT_PROFILE_PATH = join(root, 'no-profile.json');
process.env.TEXT_LOOPS_LOG = join(root, 'text-loops.log');
process.env.USER_OWNER = '+12025550100';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_CALENDAR_CLIENT_ID', 'GOOGLE_CALENDAR_REFRESH_TOKEN']) process.env[k] = '';
delete process.env.ITEMS_ENABLED;

const { default: db, ...d } = await import('../src/db.js');
const { mirrorPass } = await import('../src/items/mirror.js');
const clear = await import('../src/items/clear.js');
const close = await import('../src/items/close.js');
const jobs = await import('../src/jobs.js');
const loops = await import('../src/text-loops.js');
const forget = await import('../src/memory/forget.js');
const { jobTools } = await import('../src/tools/jobs.js');
const { initUsers } = await import('../src/user-resolver.js');
initUsers();

const logs: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => { const s = a.map(String).join(' '); if (s.startsWith('[clear]')) logs.push(s); else if (!/^\[(items|actor-guard)\]/.test(s)) realLog(...a); };

let passed = 0;
const settle = () => new Promise((r) => setTimeout(r, 40));
const check = async (name: string, fn: () => void | Promise<void>) => { logs.length = 0; await fn(); await settle(); passed++; realLog(`PASS  ${name}`); };
let n = 0;
const WORDS = ['walrus', 'quartz', 'fjord', 'cobalt', 'saffron', 'tundra', 'zephyr', 'basalt', 'meadow', 'citadel', 'lagoon', 'glacier'];
/** A to-do the way the assistant files one: from an email (its sender is the source), or from Omi, or the owner's own. */
const task = (title: string, from?: string | null, source = 'omi') => {
  const t = `${title} ${WORDS[n % WORDS.length]}${++n}`;
  const msg = `<m${n}@example.test>`;
  const id = d.createTask({ title: t, group_id: 'admin', assignee: 'owner', source: from ? 'agent' : source, ...(from ? { source_ref: `email:${msg}` } : {}) } as never);
  if (from) d.upsertEmailOpenLoop({ loopKey: `loop:${n}`, sourceMessageId: msg, subject: t, contact: `Promo Team <${from}>`, taskId: id });
  mirrorPass();
  return { id, item: (db.prepare('SELECT id FROM items WHERE legacy_ref = ?').get(`task:${id}`) as { id: string }).id };
};
const state = (item: string) => (db.prepare('SELECT state FROM items WHERE id = ?').get(item) as { state: string }).state;
const closeEvents = (item: string) => (db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE item_id = ? AND type = 'state' AND source = 'owner-clear'").get(item) as { n: number }).n;
const lastData = (item: string) => JSON.parse((db.prepare("SELECT data FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(item) as { data: string }).data) as Record<string, unknown>;
const { getOwner } = await import('../src/config.js');
const OWNER_CTX = { userId: getOwner().id, groupKey: 'admin' } as never;
const tool = (name: string) => jobTools.find((t) => t.definition.name === name)!;

try {
  await check('clear with each reason: did_it → done, the rest dropped; the close event says who, reason, kind and source', () => {
    for (const reason of ['did_it', 'not_needed', 'not_mine', 'wrong'] as const) {
      const t = task(`Clear me ${reason}`, `sender-${reason}@example.test`);
      const r = clear.clearItem(t.item, reason);
      assert.ok(r.ok, r.line);
      assert.equal(state(t.item), reason === 'did_it' ? 'done' : 'dropped');
      assert.equal(d.getTaskById(t.id)!.status, reason === 'did_it' ? 'done' : 'cancelled', 'its task follows');
      const data = lastData(t.item);
      assert.deepEqual([data.cleared, data.reason, data.item_kind, data.source_type, data.source_id], [true, reason, 'todo', 'sender', `sender-${reason}@example.test`]);
      const ev = db.prepare("SELECT by FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(t.item) as { by: string };
      assert.equal(ev.by, 'owner');
    }
  });

  await check('a plain clear, then a reason: the same close is upgraded (dropped → done for did_it), never a second close', () => {
    const t = task('Return the drill');
    assert.ok(clear.clearItem(t.item).ok);
    assert.equal(state(t.item), 'dropped');
    assert.equal(lastData(t.item).reason, null);
    const r = clear.clearReason(t.item, 'did_it');
    assert.ok(r.ok, r.line);
    assert.equal(state(t.item), 'done');
    assert.equal(d.getTaskById(t.id)!.status, 'done', 'its task says done too');
    assert.equal(closeEvents(t.item), 1, 'one close event');
    assert.equal(lastData(t.item).reason, 'did_it');
    assert.equal(lastData(t.item).to, 'done');
    assert.ok(clear.clearReason(t.item, 'not_needed').ok);
    assert.equal(state(t.item), 'dropped');
    assert.equal(d.getTaskById(t.id)!.status, 'cancelled');
    assert.equal(closeEvents(t.item), 1);
    assert.equal(clear.clearReason(t.item, 'bogus').ok, false);
  });

  await check('undo after a clear (even an upgraded one) restores the item and its task', () => {
    const t = task('Book the window cleaner');
    clear.clearItem(t.item, 'not_needed');
    const u = close.undoClose(t.item, { by: 'owner', source: 'test', reason: 'Undo' });
    assert.ok(u.changed, u.why);
    assert.equal(state(t.item), 'needs_you');
    assert.equal(d.getTaskById(t.id)!.status, 'open');
    const t2 = task('Sort the recycling');
    clear.clearItem(t2.item);
    clear.clearReason(t2.item, 'did_it');
    assert.ok(close.undoClose(t2.item, { by: 'owner', source: 'test', reason: 'Undo' }).changed);
    assert.equal(state(t2.item), 'needs_you');
    assert.equal(d.getTaskById(t2.id)!.status, 'open');
  });

  await check('three not_mine from one sender ask once; stop blocks the next item from it (logged), and the ask never comes again', () => {
    const from = 'promos@shop.example';
    let ask: string | null | undefined = null;
    for (let i = 0; i < 3; i++) { const t = task('Promo: deal of the day', from); ask = clear.clearItem(t.item, 'not_mine').ask; if (i < 2) assert.equal(ask, null); }
    assert.ok(ask, 'the ask after the third');
    const it = db.prepare('SELECT title, state, kind, owner FROM items WHERE id = ?').get(ask!) as { title: string; state: string; kind: string; owner: string };
    assert.deepEqual([it.title, it.state, it.kind, it.owner], [`Stop making these from ${from}?`, 'needs_you', 'source_ask', 'owner']);
    assert.ok(logs.some((l) => l.startsWith('[clear] asked: stop making these from sender promos@shop.example')));
    // It waits on the owner in the list, by text.
    assert.match(jobs.describeOpenItems(), /Waiting on you\n(- .*\n)*- Stop making these from promos@shop\.example\? Reply stop or keep\. \(Latest: Promo: deal of the day/);
    const t4 = task('Promo: another deal', from);
    assert.equal(clear.clearItem(t4.item, 'not_mine').ask, null, 'no second ask');
    assert.ok(clear.answerSourceAsk(ask!, 'stop').ok);
    assert.equal(state(ask!), 'done');
    assert.equal(clear.isBlocked('sender', from), true);
    const t5 = task('Promo: one more', from);
    assert.equal(state(t5.item), 'dropped', 'blocked at once');
    assert.equal(d.getTaskById(t5.id)!.status, 'cancelled', 'its task too');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM source_block_log WHERE source_id = ?').get(from) as { n: number }).n, 1, 'never silent: logged');
    assert.ok(logs.some((l) => l.startsWith('[clear] blocked sender promos@shop.example: todo: Promo: one more')));
    const ev = db.prepare("SELECT by, source, reason FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(t5.item) as { by: string; source: string; reason: string };
    assert.deepEqual([ev.by, ev.source, ev.reason], ['rule', 'source-block', `The owner said stop making these from ${from}`]);
  });

  await check('keep: asks again only after 3 MORE not_mine or wrong from that source; nothing is blocked meanwhile', () => {
    const from = 'news@keep.example';
    let ask: string | null | undefined = null;
    for (let i = 0; i < 3; i++) { const t = task('Newsletter item', from); ask = clear.clearItem(t.item, 'not_mine').ask ?? ask; }
    assert.ok(ask);
    assert.ok(clear.answerSourceAsk(ask!, 'keep').ok);
    for (let i = 0; i < 2; i++) { const t = task('Newsletter item again', from); assert.equal(clear.clearItem(t.item, i === 0 ? 'not_mine' : 'wrong').ask, null, 'not yet'); }
    const kept = task('Newsletter item kept', from);
    assert.equal(state(kept.item), 'needs_you', 'not blocked');
    const again = clear.clearItem(kept.item, 'not_mine').ask;
    assert.ok(again && again !== ask, 'the third more asks again, as a new ask');
  });

  await check("the owner's own to-dos (their chat, by hand, Google Tasks) are never struck, whatever the reason", () => {
    for (const source of ['agent', 'manual', 'google-pull']) {
      for (let i = 0; i < 3; i++) { const t = task('My own thing', null, source); assert.equal(clear.clearItem(t.item, 'not_mine').ask, null); }
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM source_marks WHERE source_type = 'owner'").get() as { n: number }).n, 0);
  });

  await check('rules learned: each stopped source with when and how many it blocked; turn back on removes the block', () => {
    const from = 'promo@rules.example';
    let ask: string | null | undefined = null;
    for (let i = 0; i < 3; i++) { const t = task('Promo', from); ask = clear.clearItem(t.item, 'wrong').ask ?? ask; }
    clear.answerSourceAsk(ask!, 'stop');
    task('Promo blocked one', from); task('Promo blocked two', from);
    const row = clear.rulesLearned().find((r) => r.id === from)!;
    assert.equal(row.type, 'sender'); assert.equal(row.label, from); assert.equal(row.blocked, 2); assert.ok(row.at);
    assert.match(clear.learnedRulesText(), /Sources the owner stopped:\n(- .*\n)*- promo@rules\.example: stopped \d{4}-\d\d-\d\d, 2 blocked since/);
    assert.match(clear.learnedRulesText('rules.example'), /^Back on\. New things from promo@rules\.example land on their list again\./);
    assert.ok(!clear.rulesLearned().some((r) => r.id === from), 'gone from the list');
    assert.equal(state(task('Promo after', from).item), 'needs_you', 'files again');
    assert.equal(clear.unblockSource('sender', from).ok, false, 'only a stopped one');
  });

  await check("wrong lands on the assistant's own-mistakes list; changing the reason takes it (and the strike) off", () => {
    const t = task('Pay the gas bill twice', 'billing@utility.example');
    clear.clearItem(t.item, 'wrong');
    assert.ok(clear.mistakes().some((m) => m.item === t.item && m.kind === 'wrong'));
    assert.ok(db.prepare('SELECT 1 FROM source_marks WHERE item_id = ?').get(t.item));
    clear.clearReason(t.item, 'not_needed');
    assert.ok(!clear.mistakes().some((m) => m.item === t.item));
    assert.equal(db.prepare('SELECT 1 FROM source_marks WHERE item_id = ?').get(t.item), undefined);
  });

  await check('by text: clear_item names the item and the reason; a bare reason right after upgrades that clear', async () => {
    const t = task('Renew the museum membership');
    const said = String(await tool('clear_item').handler({ which: 'museum membership' }, OWNER_CTX));
    assert.match(said, /^Cleared: Renew the museum membership/);
    assert.match(said, /give a reason: did it, not needed, not mine, wrong/);
    assert.equal(state(t.item), 'dropped');
    const said2 = String(await tool('clear_item').handler({ reason: 'did_it' }, OWNER_CTX));
    assert.match(said2, /^Got it\. Cleared as did it: Renew the museum membership/);
    assert.equal(state(t.item), 'done');
    assert.equal(closeEvents(t.item), 1);
    assert.match(String(await tool('clear_item').handler({ which: 'museum' }, { userId: '+12025550199' } as never)), /^Only the owner/);
    assert.match(String(await tool('clear_item').handler({ which: 'museum', reason: 'meh' }, OWNER_CTX)), /did_it, not_needed, not_mine, wrong/);
  });

  await check('by text: the third strike asks the question; "stop" through answer_job blocks; learned_rules lists it', async () => {
    const from = 'deals@text.example';
    let last = '';
    for (let i = 0; i < 3; i++) { task(`Flash sale ${i}`, from); last = String(await tool('clear_item').handler({ which: `flash sale ${WORDS[(n - 1) % WORDS.length]}${n}`, reason: 'not_mine' }, OWNER_CTX)); }
    assert.match(last, /Then ask them, in one line: "Stop making these from deals@text\.example\? Reply stop or keep\."/);
    const said = await jobs.answerItem('deals text example', 'stop');
    assert.match(said, /^Stopped\. Nothing new from deals@text\.example lands on their list/);
    assert.equal(clear.isBlocked('sender', from), true);
    assert.match(String(await tool('learned_rules').handler({}, OWNER_CTX)), /deals@text\.example: stopped/);
    assert.match(String(await tool('learned_rules').handler({}, OWNER_CTX)), /Lately cleared as wrong/);
  });

  await check('a blocked text thread makes no new loops: each is logged and counted, and with nothing open it is not read', async () => {
    const chat = '+12025552177';
    const replies: string[] = [];
    let calls = 0;
    let now = Date.parse('2026-11-20T15:00:00Z');
    loops.setTextLoopDeps({ extract: async () => { calls++; return replies.shift() ?? '{"loops":[]}'; }, now: () => now });
    let src = 1;
    const text = (body: string, min: number) => db.prepare('INSERT INTO imessage_log (rowid_src, chat_id, chat_name, sender, direction, text, ts, privacy_scope) VALUES (?, ?, NULL, ?, \'in\', ?, ?, NULL)')
      .run(src++, chat, chat, body, new Date(now - min * 60_000).toISOString());
    // Three loops from this thread cleared as not mine, then stop.
    let ask: string | null | undefined = null;
    for (let i = 0; i < 3; i++) {
      text(`Can you pick up order ${i}?`, 30 - i);
      replies.push(JSON.stringify({ loops: [{ kind: 'owe_reply', who: 'Jordan', summary: `Jordan asked about order ${i}`, confidence: 0.9 }] }));
      await loops.textLoopsPass();
      const job = jobs.openItems().find((x) => x.title.includes(`order ${i}`))!;
      mirrorPass();
      const it = (db.prepare('SELECT id FROM items WHERE legacy_ref = ?').get(job.key) as { id: string }).id;
      ask = clear.clearItem(it, 'not_mine').ask ?? ask;
      now += 60_000;
    }
    assert.ok(ask);
    assert.equal(db.prepare('SELECT title FROM items WHERE id = ?').pluck().get(ask!), 'Stop making these from texts with Jordan?');
    clear.answerSourceAsk(ask!, 'stop');
    assert.equal(clear.isBlocked('chat', chat), true);
    const before = calls;
    text('Can you pick up order 9?', 1);
    await loops.textLoopsPass();
    assert.equal(calls, before, 'not read: nothing open there');
    assert.equal(jobs.openItems().some((x) => x.title.includes('order 9')), false, 'no new loop');
    const logged = db.prepare("SELECT what FROM source_block_log WHERE source_type = 'chat' AND source_id = ?").all(chat) as Array<{ what: string }>;
    assert.equal(logged.length, 1);
    assert.match(logged[0].what, /^new texts with .+: not read for new loops$/);
    loops.setTextLoopDeps(null);
  });

  await check('the two names a later step codes against: isBlocked(type, id) and noteBlocked(type, id, what)', () => {
    assert.equal(clear.isBlocked('sender', 'nobody@example.test'), false);
    clear.noteBlocked('sender', 'promos@shop.example', 'email: a promo');
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM source_block_log WHERE source_id = 'promos@shop.example'").get() as { n: number }).n, 2);
  });

  await check('forget a sender: its name, strikes, block log and mistakes go, but a stopped sender stays stopped', () => {
    const plan = forget.forgetPlan({ phrase: 'promos@shop.example' });
    assert.match(forget.forgetCounts(plan), /learned-rule entr/);
    const done = forget.applyForget(plan);
    assert.ok(done.rules >= 3, `removed ${done.rules}`);
    assert.equal((db.prepare("SELECT label FROM source_rules WHERE source_id = 'promos@shop.example'").get() as { label: string | null } | undefined)?.label, null, 'the block is kept without its label');
    assert.equal(db.prepare("SELECT 1 FROM source_block_log WHERE source_id = 'promos@shop.example'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM source_marks WHERE source_id = 'promos@shop.example'").get(), undefined);
    assert.equal(clear.isBlocked('sender', 'promos@shop.example'), true, 'forgetting never brings a stopped sender back');
    const p2 = forget.forgetPlan({ phrase: 'gas bill' });
    forget.applyForget(p2);
    assert.ok(!clear.mistakes().some((m) => /gas bill/i.test(m.title)));
  });

  realLog(`\n${passed} passed`);
} finally { console.log = realLog; rmSync(root, { recursive: true, force: true }); }
process.exit(0);
