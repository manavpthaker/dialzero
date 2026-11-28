// Items ↔ people (src/people/item-links.ts, link.ts originPerson, link-pass.ts stepItems, at-send.ts): a new item names
// its one real person from its origin; the strict full-name rule and contact details fill the rest; the nightly pass
// repairs links and syncs item_episodes; a first message the owner's Go sends to someone new makes a person.
// Isolated DB, made-up people and 555 numbers, nothing sent, no model calls.
//   npm run test:item-links
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'assistant-item-links-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
delete process.env.ITEMS_ENABLED;
delete process.env.PEOPLE_AT_SEND;

const dbm = await import('../src/db.js');
const db = dbm.default;
const I = await import('../src/people/identity.js');
const B = await import('../src/people/business.js');
const L = await import('../src/people/link.js');
const G = await import('../src/people/item-links.js');
const P = await import('../src/people/link-pass.js');
const S = await import('../src/people/at-send.js');
const E = await import('../src/memory/episodes.js');
const { applyCommand } = await import('../src/items/apply.js');
const { ensureItems, getItem } = await import('../src/items/store.js');
const { prepareSendIMessage } = await import('../src/tools/outbound-send.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const person = (name: string, o: { phone?: string; email?: string; relationship?: string } = {}) =>
  dbm.upsertPerson({ name, ...(o.phone ? { phones: [o.phone] } : {}), ...(o.email ? { emails: [o.email] } : {}), ...(o.relationship ? { relationship: o.relationship } : {}) });
let k = 0;
const create = (title: string, o: { kind?: string; origin?: string; legacy?: string; state?: 'needs_you' | 'done'; at?: string; cp?: string | null } = {}) =>
  applyCommand({ type: 'create', key: `t${++k}`, kind: o.kind ?? 'todo', title, state: o.state ?? 'needs_you', owner: 'owner', origin: o.origin ?? `test:${k}`, legacyRef: o.legacy, counterparty: o.cp ?? null, by: 'rule', reason: 't', source: 'test', sourceKey: `t${k}`, ...(o.at ? { at: o.at } : {}) }).item!;
const cp = (id: string) => getItem(id)!.counterparty_entity_id;
const T0 = Date.parse('2026-11-20T12:00:00Z');
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const textRow = (chat: string, sender: string, body: string, at: string) => Number(db.prepare('INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES (?, ?, ?, ?, ?)').run(chat, sender, sender === 'me' ? 'out' : 'in', body, at).lastInsertRowid);
const ep = (source: string, ref: string, thread: string | null, at: string, trust: 'owner' | 'person' | 'assistant' = 'person') =>
  E.writeEpisodes([{ source, source_ref: ref, thread_ref: thread, actor: null, participants: [], t_ref: at, body_text: `body ${ref}`, trust }]);
const epId = (ref: string) => (db.prepare('SELECT id FROM episodes WHERE source_ref = ?').get(ref) as { id: string }).id;
const linksOf = (item: string) => db.prepare('SELECT episode_id, role FROM item_episodes WHERE item_id = ? ORDER BY episode_id').all(item) as Array<{ episode_id: string; role: string }>;
const peopleCount = () => (db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;

ensureItems(); E.ensureEpisodes(); L.ensureLinks(); G.ensureItemEpisodes();
db.exec(`CREATE TABLE IF NOT EXISTS call_log (id INTEGER PRIMARY KEY AUTOINCREMENT, errand_id INTEGER, action_id INTEGER, target TEXT, phone TEXT, summary TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);

const me = person('Casey Owner', { phone: '+12025550100', email: 'casey@example.com' });
const sam = person('Sam Rivera', { phone: '+12025550102' });
const jordan = person('Jordan Lee', { phone: '+12025550103' });
const lisa = person('Lisa Lane', { email: 'lisa.lane@example.com' });
const pharm = person('Example Pharmacy', { phone: '+12025550121' });
person('Taylor Kim', { phone: '+12025550104' });
person('Taylor Kim', { phone: '+12025550105' });
I.seedIdentity();
L.resetOwnerCache(); B.resetBusinessCache();

await check("a new item names its one real person from its origin; never the owner, a business or two people", () => {
  const one = textRow('+12025550102', '+12025550102', 'can you look at the lease?', iso(0));
  ep('imessage', `imessage_log:${one}`, 'imessage:+12025550102', iso(0));
  assert.equal(cp(create('Look at the lease', { origin: `imessage_log:${one}` })), `people:${sam}`);
  const biz = textRow('+12025550121', '+12025550121', 'your refill is ready', iso(1));
  ep('imessage', `imessage_log:${biz}`, 'imessage:+12025550121', iso(1));
  assert.ok(B.isBusinessPerson(pharm));
  assert.equal(cp(create('Pick up the refill', { origin: `imessage_log:${biz}` })), null, 'a business');
  const group = 'chat900';
  const g1 = textRow(group, '+12025550102', 'dinner sat?', iso(2));
  textRow(group, '+12025550103', 'yes', iso(2));
  ep('imessage', `imessage_log:${g1}`, `imessage:${group}`, iso(2));
  assert.equal(cp(create('Pick a dinner place for Saturday', { origin: `imessage_log:${g1}` })), null, 'two people in that chat');
  const mine = textRow('+12025550100', '+12025550100', 'note to self', iso(3));
  ep('imessage', `imessage_log:${mine}`, 'imessage:+12025550100', iso(3));
  assert.equal(cp(create('A note to self', { origin: `imessage_log:${mine}` })), null, 'never the owner');
});
await check('a person named in full gets linked; a name two people share does not; a business name never', () => {
  const it = create('Call Jordan Lee about the lease');
  const two = create('Lunch with Taylor Kim');
  const shop = create('Pick up the order at Example Pharmacy');
  const r = G.stepItemPeople({ apply: true });
  assert.equal(cp(it), `people:${jordan}`);
  assert.equal(cp(two), null, 'two Taylor Kims: no guess');
  assert.equal(cp(shop), null);
  assert.ok(r.filled.named >= 1);
});
await check('a contact detail resolves: an errand target, an email loop, a phone in the title; a no-reply address never', () => {
  const e = dbm.createErrand({ action_id: null, goal: 'book a viewing', deadline: null, envelope_json: JSON.stringify({ goal: 'book a viewing', targets: [{ name: 'the agent', phone: '+12025550103' }], notes: [] }) });
  const errand = create('Book a viewing', { kind: 'errand', legacy: `errand:${e}`, origin: `errand:${e}` });
  const loop = Number(db.prepare("INSERT INTO email_open_loops (loop_key, source_message_id, subject, contact) VALUES ('l1', 'm1', 'Re: the proposal', 'Lisa.Lane@example.com')").run().lastInsertRowid);
  const mail = create('Re: the proposal', { kind: 'email', legacy: `email_open_loops:${loop}`, origin: `email_open_loops:${loop}` });
  const call = create('Call 202-555-0102 about Saturday', { kind: 'call' });
  const noreply = Number(db.prepare("INSERT INTO email_open_loops (loop_key, source_message_id, subject, contact) VALUES ('l2', 'm2', 'Your receipt', 'noreply@shop.example.com')").run().lastInsertRowid);
  const receipt = create('Your receipt', { kind: 'email', legacy: `email_open_loops:${noreply}`, origin: `email_open_loops:${noreply}` });
  const r = G.stepItemPeople({ apply: true });
  assert.equal(cp(errand), `people:${jordan}`);
  assert.equal(cp(mail), `people:${lisa}`);
  assert.equal(cp(call), `people:${sam}`);
  assert.equal(cp(receipt), null);
  assert.equal(r.filled.contact, 3);
});
await check('an item links to its origin and thread entries, capped at the origin plus 20, old chat left out', () => {
  const chat = '+12025550103';
  const old = textRow(chat, chat, 'ages ago', iso(-60 * 1440)); ep('imessage', `imessage_log:${old}`, `imessage:${chat}`, iso(-60 * 1440));
  const o = textRow(chat, chat, 'can you check the invoice?', iso(0)); ep('imessage', `imessage_log:${o}`, `imessage:${chat}`, iso(0));
  for (let i = 1; i <= 30; i++) { const r = textRow(chat, i % 2 ? 'me' : chat, `msg ${i}`, iso(i * 60)); ep('imessage', `imessage_log:${r}`, `imessage:${chat}`, iso(i * 60), i % 2 ? 'owner' : 'person'); }
  const it = create('Check the invoice for Jordan', { origin: `imessage_log:${o}`, at: iso(0) });
  G.stepItemEpisodes({ apply: true, now: T0 + 3 * 86_400_000 });
  const links = linksOf(it);
  assert.equal(links.length, 21, 'origin plus 20');
  assert.equal(links.filter((l) => l.role === 'origin').length, 1);
  assert.equal(links.find((l) => l.role === 'origin')!.episode_id, epId(`imessage_log:${o}`));
  assert.ok(!links.some((l) => l.episode_id === epId(`imessage_log:${old}`)), 'a text 60 days before is not this conversation');
  assert.ok(links.some((l) => l.episode_id === epId(`imessage_log:${o + 30}`)), 'the newest kept');
  assert.ok(links.some((l) => l.role === 'reply') && links.some((l) => l.role === 'update'), "the owner's texts are replies, theirs updates");
  // An email loop: its own entry is the origin, the rest of the thread comes with it.
  const loop = Number(db.prepare("INSERT INTO email_open_loops (loop_key, source_message_id, source_thread_key, subject, contact) VALUES ('l3', 'm3', 'th-9', 'Invoice question', 'lisa.lane@example.com')").run().lastInsertRowid);
  ep('email', `email_open_loops:${loop}`, 'email:th-9', iso(10));
  ep('email', 'email_open_loops:9001', 'email:th-9', iso(20), 'owner');
  const mail = create('Invoice question', { kind: 'email', legacy: `email_open_loops:${loop}`, origin: `email_open_loops:${loop}`, at: iso(10) });
  G.stepItemEpisodes({ apply: true, now: T0 + 86_400_000 });
  assert.deepEqual(linksOf(mail).map((l) => l.role).sort(), ['origin', 'reply']);
  // An errand: its proposal is the origin, its calls are updates; the number's other calls are not this errand.
  const act = dbm.proposeAction({ kind: 'call', tool_name: 'call_now', summary: 'Call Jordan about the invoice', payload_json: '{}', created_by_group: 'admin' } as never);
  const e = dbm.createErrand({ action_id: act, goal: 'ask about the invoice', deadline: null, envelope_json: '{}' });
  const c1 = Number(db.prepare('INSERT INTO call_log (errand_id, phone) VALUES (?, ?)').run(e, '+12025550103').lastInsertRowid);
  const other = Number(db.prepare('INSERT INTO call_log (errand_id, phone) VALUES (?, ?)').run(null, '+12025550103').lastInsertRowid);
  ep('actions', `actions:${act}`, `actions:${act}`, iso(0), 'assistant');
  ep('call', `call_log:${c1}`, 'phone:+12025550103', iso(5), 'assistant');
  ep('call', `call_log:${other}`, 'phone:+12025550103', iso(6), 'assistant');
  const errand = create('Ask Jordan about the invoice', { kind: 'errand', legacy: `errand:${e}`, origin: `errand:${e}`, at: iso(0) });
  G.stepItemEpisodes({ apply: true, now: T0 + 86_400_000 });
  const el = linksOf(errand);
  assert.equal(el.find((l) => l.role === 'origin')?.episode_id, epId(`actions:${act}`));
  assert.ok(el.some((l) => l.episode_id === epId(`call_log:${c1}`) && l.role === 'update'));
  assert.ok(!el.some((l) => l.episode_id === epId(`call_log:${other}`)));
});
await check('the nightly pass repairs links (a bare id, the owner, a business) and a rerun changes nothing', async () => {
  const bare = create('Bare link', { cp: String(sam) });
  const owner = create('Owner link', { cp: `people:${me}` });
  const shop = create('Business link', { cp: `people:${pharm}` });
  assert.equal(cp(shop), null, 'a business is never set at create');
  const r = await P.runNightly() as { items: { repaired: { bare_id: number; cleared: number } } };
  assert.equal(cp(bare), `people:${sam}`);
  assert.equal(cp(owner), null);
  assert.equal(cp(shop), null);
  assert.ok(r.items.repaired.bare_id >= 1 && r.items.repaired.cleared >= 1, JSON.stringify(r.items));
  const again = P.stepItems({ apply: true });
  assert.deepEqual(again.repaired, { bare_id: 0, merged_away: 0, cleared: 0 });
  assert.deepEqual(G.stepItemPeople({ apply: true }).filled, { named: 0, contact: 0 });
  const e2 = G.stepItemEpisodes({ apply: true, now: T0 + 86_400_000 });
  assert.deepEqual([e2.added, e2.removed, e2.changed], [0, 0, 0]);
});

const sendAction = (payload: Record<string, unknown>, tool = 'send_imessage') => {
  const id = dbm.proposeAction({ kind: 'message', tool_name: tool, summary: 'Text someone', payload_json: JSON.stringify(payload), created_by_group: 'admin' } as never);
  return dbm.getAction(id)!;
};
await check("a first text the owner's Go sends to someone new makes a person (name, number) and names them on its item", () => {
  const prepared = prepareSendIMessage({ to: '202-555-0161', text: 'Hi, this is about the bike you listed', name: 'Morgan Park' });
  assert.ok(!('error' in prepared));
  const payload = (prepared as { payload: Record<string, unknown>; summary: string }).payload;
  assert.equal(payload.name, 'Morgan Park');
  assert.match((prepared as { summary: string }).summary, /^Text Morgan Park \(\+12025550161\)/);
  const a = sendAction(payload);
  const item = create('Text Morgan Park about the bike', { kind: 'errand', legacy: `action:${a.id}`, origin: `action:${a.id}` });
  const n0 = peopleCount();
  S.peopleAtSend(a);
  assert.equal(peopleCount(), n0 + 1);
  const p = I.resolveIdentifier('phone', '+12025550161')!.personId;
  assert.equal(I.personName(p), 'Morgan Park');
  assert.equal(cp(item), `people:${p}`);
});
await check('never at send: a business, a shared mailbox, a full name already in people, the owner, no name, or a second message', () => {
  const n0 = peopleCount();
  S.peopleAtSend(sendAction({ to: '+12025550162', text: 'hi', name: 'Example Roofing LLC' }));
  S.peopleAtSend(sendAction({ to: ['info@sample-shop.example.com'], subject: 'q', body: 'q', name: 'Riley Shop' }, 'send_email'));
  S.peopleAtSend(sendAction({ to: '+12025550163', text: 'hi', name: 'Jordan Lee' }));
  S.peopleAtSend(sendAction({ to: '+12025550100', text: 'note', name: 'Casey Owner' }));
  S.peopleAtSend(sendAction({ to: '+12025550164', text: 'hi' }));
  // Already written to from this Mac: not a first message.
  textRow('+12025550165', 'me', 'hey there', iso(100));
  S.peopleAtSend(sendAction({ to: '+12025550165', text: 'hi again', name: 'Drew Hart' }));
  assert.equal(peopleCount(), n0, 'nobody made');
  assert.equal(S.planAtSend({ actionId: 0, channel: 'imessage', to: ['+12025550102'], personId: null, name: 'Sam' }).action, 'link', 'someone already in people is linked, not made');
  assert.match((S.planAtSend({ actionId: 0, channel: 'email', to: ['info@sample-shop.example.com'], personId: null, name: 'Riley Shop' }) as { why: string }).why, /shared mailbox/);
});
await check('PEOPLE_AT_SEND=false: nobody is made', () => {
  process.env.PEOPLE_AT_SEND = 'false';
  const n0 = peopleCount();
  S.peopleAtSend(sendAction({ to: '+12025550166', text: 'hi', name: 'Avery Stone' }));
  assert.equal(peopleCount(), n0);
  delete process.env.PEOPLE_AT_SEND;
});

console.log(`\n${passed} passed`);
process.exit(0);
