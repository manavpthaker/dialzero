// Companies from email domains: org nodes in the identity model, never personal providers or platforms, only where the
// owner wrote to someone, a works_at link the owner's removal keeps off, one homepage read per company with "nothing"
// saved, no redirects off the domain, and no request ever reaching a private address. Made-up companies only.
//   npm run test:companies
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'assistant-companies-'));
process.env.ASSISTANT_DB_PATH = join(dir, 'isolated.db');
process.env.ASSISTANT_CONTEXT_ROOT = join(dir, 'context');
writeFileSync(join(dir, 'profile.json'), JSON.stringify({
  botName: 'Pip', householdName: 'Test House',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [], people: [],
}));
process.env.ASSISTANT_PROFILE_PATH = join(dir, 'profile.json');
process.env.OWNER_DOMAINS = 'rivera.example';
process.env.USER_OWNER_EMAIL = 'alex@rivera.example';
delete process.env.COMPANIES_ENABLED;
const c = await import('../src/companies.js');
const pd = await import('../src/lib/personal-domains.js');
const id = await import('../src/people/identity.js');
const { default: db, getMemory } = await import('../src/db.js');
id.ensureIdentity();

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

await check('personal providers, their subdomains, schools and government are never companies; subdomains roll up', () => {
  for (const d of ['gmail.com', 'icloud.com', 'outlook.com', 'hey.com', 'fastmail.com', 'privaterelay.appleid.com', 'mail.yahoo.com']) assert.equal(pd.notACompany(d), 'personal', d);
  for (const d of ['example.edu', 'state.example.gov', 'ox.ac.uk', 'sd.k12.ca.us']) assert.equal(pd.notACompany(d), 'school_or_gov', d);
  assert.equal(pd.notACompany('acme.com'), null);
  assert.equal(pd.rootDomain('mail.eu.acme.com'), 'acme.com');
  assert.equal(pd.rootDomain('shop.acme.co.uk'), 'acme.co.uk');
});
await check('platforms, banks and payment services are never companies', () => {
  for (const d of ['icims.com', 'zendesk.com', 'google.com', 'mail.google.com', 'linkedin.com', 'stripe.com', 'paypal.com', 'capitalone.com', 'bill.com', 'affirm.com', 'anthropic.com']) assert.equal(pd.notACompany(d), 'platform', d);
  assert.equal(pd.notACompany('examplelaw.com'), null);
});

db.exec(`INSERT INTO people (id, name) VALUES (1, 'Sam Ortiz'), (2, 'Ana Ruiz'), (3, 'Jo Lee'), (4, 'Kim Park'), (5, 'Mom'), (6, 'Ira Shah'), (7, 'Dee Cole');
  CREATE TABLE IF NOT EXISTS email_sends (id INTEGER PRIMARY KEY, to_addr TEXT NOT NULL);
  INSERT INTO email_sends (to_addr) VALUES ('kim@vistarealty.example');`);
for (const [p, e] of [[1, 'sam@ortizfence.example'], [2, 'ana@mail.ortizfence.example'], [3, 'jo@solo.example'], [4, 'kim@vistarealty.example'], [5, 'mom@gmail.com'], [6, 'ira@rivera.example'], [7, 'noreply@shop.example']] as const) id.addIdentifier(p, 'email', e, 'test');
// Who the owner wrote to: Ortiz Fence and an empty one, not solo.
const SENT = new Set(['ortizfence.example', 'nobodyhere.example']);

await check('which domains: someone there the owner wrote to; received mail never counts; nobody there, no company; their own domain never', () => {
  const plan = c.planCompanies({ sent: SENT });
  assert.deepEqual(plan.map((p) => p.domain), ['ortizfence.example', 'vistarealty.example'], 'solo only wrote to them; nobodyhere has nobody; shop is noreply@; gmail is personal; rivera.example is the owner\'s');
  assert.deepEqual(plan[0].people, [1, 2]);
  assert.match(plan[1].why, /wrote/, 'a send the assistant made counts (email_sends)');
  assert.deepEqual(c.planCompanies().map((p) => p.domain), ['vistarealty.example'], 'without the sent mail, only the assistant\'s sends count');
});

await check('a personal site is not a company: the only person there has their last name in the domain', () => {
  assert.equal(c.personalSite('riverafamily.example', 'Ann Rivera'), true);
  assert.equal(c.personalSite('dlee.example', 'Lee, Dana'), true);
  assert.equal(c.personalSite('examplelaw.com', 'Pat Ruiz'), false);
  assert.equal(c.personalSite('myqarry.example', 'Pat from Qarry'), false, 'after "from" is the company');
});

await check('names: a tagline never becomes the name; before a lookup the domain reads as a name', () => {
  assert.equal(c.usableName('AI-Powered Front Office Consultancy'), null);
  assert.equal(c.usableName('Expert Restaurant Tech Solutions & Guides'), null);
  assert.equal(c.usableName('Example IT Staffing Agency For You'), null, 'over 4 words');
  assert.equal(c.usableName('Example Law'), 'Example Law');
  assert.equal(c.readableDomain('brightventures.com'), 'Bright Ventures');
  assert.equal(c.readableDomain('impactgrouphr.com'), 'Impact Group HR');
  assert.equal(c.readableDomain('tm-firm.com'), 'TM Firm');
  assert.equal(c.shownName('brightventures.com', 'brightventures.com'), 'Bright Ventures');
  assert.equal(c.shownName('Example Insurance', 'exampleinsurance.com'), 'Example Insurance');
});

await check('sentDomains: read-only looks at sent mail; only mail from the owner\'s own addresses counts; email down is nothing', async () => {
  const asked: string[] = [];
  const reader: import('../src/companies.js').MailReader = {
    async sentTo(d) {
      asked.push(`to:${d}`);
      if (d === 'ortizfence.example') return [{ date: '2026-11-18T10:00:00Z', fromEmail: 'alex@rivera.example' }];
      if (d === 'solo.example') return [{ date: '2026-11-18T10:00:00Z', fromEmail: 'jo@solo.example' }];
      throw new Error('email down');
    },
    async newestFrom(d) { asked.push(`from:${d}`); return d === 'ortizfence.example' ? '2026-11-20T15:00:00Z' : null; },
  };
  const sent = await c.sentDomains(['ortizfence.example', 'solo.example', 'down.example'], reader);
  assert.deepEqual([...sent], ['ortizfence.example']);
  assert.equal(getMemory('companies', 'last:ortizfence.example'), '2026-11-20T15:00:00.000Z');
  assert.deepEqual([...await c.sentDomains(['ortizfence.example'], null)], [], 'no email connected');
});

await check('dry run: counts, writes nothing', () => {
  const before = (db.prepare('SELECT COUNT(*) AS n FROM person_nodes').get() as { n: number }).n;
  const r = c.applyCompanies({ dryRun: true, sent: SENT });
  assert.deepEqual({ d: r.domains, m: r.companiesMade, l: r.linksAdded }, { d: 2, m: 2, l: 3 });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM person_nodes').get() as { n: number }).n, before);
});

let fence = 0;
await check('real run: org nodes with a domain identifier and works_at / employs edges; a rerun adds nothing', () => {
  const r = c.applyCompanies({ sent: SENT });
  assert.equal(r.companiesMade, 2); assert.equal(r.linksAdded, 3);
  fence = id.resolveIdentifier('domain', 'ortizfence.example')!.personId;
  assert.equal(id.nodeKind(fence), 'org');
  assert.equal(id.resolveIdentifier('domain', 'www.ortizfence.example')?.personId, fence);
  assert.deepEqual((db.prepare("SELECT from_person FROM person_edges WHERE rel = 'works_at' AND to_person = ? ORDER BY 1").all(fence) as Array<{ from_person: number }>).map((x) => x.from_person), [1, 2]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM person_edges WHERE rel = 'employs' AND from_person = ?").get(fence) as { n: number }).n, 2);
  const again = c.applyCompanies({ sent: SENT });
  assert.equal(again.companiesMade + again.linksAdded, 0);
  assert.deepEqual(c.worksAtOf(1).map((x) => x.name), ['Ortizfence']);
});

await check('the owner\'s removal stays: the rule never puts the link back', () => {
  c.removeWorksAt(2, fence);
  const r = c.applyCompanies({ sent: SENT });
  assert.equal(r.linksKeptOff, 1); assert.equal(r.linksAdded, 0);
  assert.equal(db.prepare("SELECT 1 FROM person_edges WHERE from_person = 2 AND rel = 'works_at' AND to_person = ?").get(fence), undefined);
});

await check('reading a homepage: og:site_name, then the title', () => {
  assert.deepEqual(c.readHomepage('<head><meta property="og:site_name" content="Ortiz Fence &amp; Gate"></head>'), { name: 'Ortiz Fence & Gate' });
  assert.deepEqual(c.readHomepage('<title>Vista: Real Estate, Apartments</title>'), { name: 'Vista' });
});

const calls: string[] = [];
const fake = (pages: Record<string, { status: number; type?: string; body?: string; location?: string }>): import('../src/companies.js').Fetcher =>
  async (url) => { calls.push(url); const p = pages[url]; return p ? { status: p.status, type: p.type ?? 'text/html', body: Buffer.from(p.body ?? '', 'latin1'), location: p.location ?? null } : null; };

await check('a lookup: the name saved, the domain name replaced, and never looked up again', async () => {
  const f = fake({ 'https://ortizfence.example/': { status: 301, location: 'https://www.ortizfence.example/' },
    'https://www.ortizfence.example/': { status: 200, body: '<meta property="og:site_name" content="Ortiz Fence">' } });
  const l = await c.lookupCompany(fence, 'ortizfence.example', { fetcher: f });
  assert.equal(l!.status, 'found'); assert.equal(l!.name, 'Ortiz Fence');
  assert.equal(id.personName(fence), 'Ortiz Fence');
  const n = calls.length;
  await c.lookupCompany(fence, 'ortizfence.example', { fetcher: f });
  assert.equal(calls.length, n, 'no second fetch');
});

await check('"nothing found" is saved and never retried; a failure retries once after 30 days', async () => {
  const z = id.resolveIdentifier('domain', 'vistarealty.example')!.personId;
  const now = Date.parse('2026-12-01T00:00:00Z');
  const l = await c.lookupCompany(z, 'vistarealty.example', { fetcher: fake({}), now });
  assert.equal(l!.status, 'failed');
  assert.equal(c.lookupDue(z, now + 29 * 86_400_000), false); assert.equal(c.lookupDue(z, now + 31 * 86_400_000), true);
  const l2 = await c.lookupCompany(z, 'vistarealty.example', { fetcher: fake({ 'https://vistarealty.example/': { status: 200, body: '<p>hi</p>' } }), now: now + 31 * 86_400_000 });
  assert.equal(l2!.status, 'nothing');
  assert.equal(c.lookupDue(z, now + 400 * 86_400_000), false, 'nothing is final');
});

await check('never a redirect off the domain, never plain http', async () => {
  const org = id.createNode('evil.example', 'org', 'domain');
  calls.length = 0;
  const l = await c.lookupCompany(org, 'evil.example', { fetcher: fake({ 'https://evil.example/': { status: 302, location: 'https://tracker.example/' } }) });
  assert.equal(l!.status, 'failed'); assert.deepEqual(calls, ['https://evil.example/']);
  const l2 = await c.lookupCompany(id.createNode('plain.example', 'org', 'domain'), 'plain.example', { fetcher: fake({ 'https://plain.example/': { status: 301, location: 'http://plain.example/' } }) });
  assert.equal(l2!.status, 'failed');
});

await check('private addresses are refused: loopback, 10/8, 172.16/12, 192.168/16, 169.254/16, CGNAT and tailnet, ULA, link-local, mapped forms', () => {
  for (const a of ['127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '100.101.7.9', '0.0.0.0',
    '::1', '::', 'fd7a:115c:a1e0::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.0.1', '64:ff9b::10.0.0.1', '224.0.0.1', 'not-an-ip'])
    assert.equal(c.blockedAddress(a), true, a);
  for (const a of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(c.blockedAddress(a), false, a);
});

await check('the guarded lookup: refuses a domain whose DNS points anywhere private, and hands the socket the address it checked', async () => {
  const look = (answers: Array<{ address: string; family: number }>) => new Promise<{ err: string | null; addr?: unknown }>((done) => {
    c.safeLookup(async () => answers)('x.example', { all: false } as never, ((err: Error | null, addr?: unknown) => done({ err: err ? (err as Error & { code?: string }).code ?? err.message : null, addr })) as never);
  });
  assert.equal((await look([{ address: '127.0.0.1', family: 4 }])).err, 'EBLOCKED');
  assert.equal((await look([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }])).err, 'EBLOCKED', 'any private answer refuses');
  assert.equal((await look([{ address: 'fd7a:115c:a1e0::9', family: 6 }])).err, 'EBLOCKED');
  assert.deepEqual(await look([{ address: '93.184.216.34', family: 4 }]), { err: null, addr: '93.184.216.34' });
});

await check('a real request to a domain resolving to this Mac never connects, and the lookup counts it as failed', async () => {
  let asked = 0;
  const fetcher = c.guardedFetch(async () => { asked++; return [{ address: '127.0.0.1', family: 4 }]; });
  assert.equal(await fetcher('https://evil-rebind.example/', { timeoutMs: 2000, maxBytes: 1000 }), null);
  assert.equal(asked, 1, 'the check is the connection\'s own lookup: one answer, used once');
  assert.equal(await fetcher('https://127.0.0.1/', { timeoutMs: 2000, maxBytes: 1000 }), null, 'an address in the URL itself');
  assert.equal(await fetcher('https://[::1]/', { timeoutMs: 2000, maxBytes: 1000 }), null);
  const net = await import('node:net');
  let hits = 0;
  const srv = net.createServer((sock) => { hits++; sock.destroy(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    assert.equal(await fetcher(`https://evil-rebind.example:${port}/`, { timeoutMs: 2000, maxBytes: 1000 }), null);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hits, 0, 'no connection reached the local listener');
    // Control: the listener is reachable without the guard, so the check above means something.
    await new Promise<void>((r) => { const s2 = net.connect(port, '127.0.0.1', () => { s2.destroy(); r(); }); s2.on('error', () => r()); });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(hits, 1);
  } finally { srv.close(); }
  const org = id.createNode('rebind.example', 'org', 'domain');
  const l = await c.lookupCompany(org, 'rebind.example', { fetcher: c.guardedFetch(async () => [{ address: '192.168.1.10', family: 4 }]) });
  assert.equal(l!.status, 'failed');
});

await check('resolveIdentifier("domain") never returns a person, only an org', () => {
  for (const d of ['ortizfence.example', 'vistarealty.example']) assert.equal(id.nodeKind(id.resolveIdentifier('domain', d)!.personId), 'org', d);
  id.addIdentifier(3, 'domain', 'solo.example', 'test');
  assert.equal(id.resolveIdentifier('domain', 'solo.example'), null);
});

await check('tools: company_info lists and shows who works there; not_at_company is the owner\'s only', async () => {
  const tools = (await import('../src/tools/people.js')).peopleTools;
  const t = (n: string) => tools.find((x) => x.definition.name === n)!.handler;
  assert.match(String(await t('company_info')({})), /Ortiz Fence \(ortizfence\.example\)/);
  assert.match(String(await t('company_info')({ company: 'ortiz' })), /People: Sam Ortiz/);
  assert.match(String(await t('find_person')({ query: 'Sam Ortiz' })), /Works at \(from their email\): Ortiz Fence/);
  assert.match(String(await t('not_at_company')({ person: 'Sam Ortiz', company: 'Ortiz' }, { groupKey: 'admin', userId: 'casey' })), /Only the owner/);
  assert.match(String(await t('not_at_company')({ person: 'Sam Ortiz', company: 'Ortiz' }, { groupKey: 'admin', userId: 'owner' })), /Took Sam Ortiz off Ortiz Fence/);
  assert.deepEqual(c.worksAtOf(1), []);
});

await check('forget: a company by its domain goes with its links and is never made again; a record entry\'s handles go too', async () => {
  const F = await import('../src/memory/forget.js');
  const plan = F.forgetPlan({ subject: 'vistarealty.example' });
  assert.match(F.forgetCounts(plan), /1 people entry/);
  const done = F.applyForget(plan);
  assert.equal(done.people, 1);
  assert.equal(id.resolveIdentifier('domain', 'vistarealty.example'), null);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM person_edges WHERE rel = 'works_at' AND from_person = 4").get() as { n: number }).n, 0);
  assert.equal(getMemory('companies', 'last:vistarealty.example'), undefined);
  const again = c.applyCompanies({ sent: SENT });
  assert.equal(again.companiesMade, 0, 'a forgotten company is never made again');
  // A nickname, a question naming someone, and a record entry's raw handles.
  id.addAlias(3, 'JoJo', 'test');
  id.ask('payer', 'payer:jojo', 'Who is JoJo, who sent you $5 by Zelle?', {});
  const E = await import('../src/memory/episodes.js');
  db.prepare("INSERT INTO imessage_log (chat_id, sender, direction, text, ts) VALUES ('+15555550140', '+15555550140', 'in', 'JoJo here, new number', '2026-11-20T12:00:00Z')").run();
  E.fillEpisodes(['imessage']);
  assert.ok((db.prepare("SELECT COUNT(*) AS n FROM episode_handles WHERE value_norm = '+15555550140'").get() as { n: number }).n > 0);
  const p2 = F.forgetPlan({ subject: 'JoJo', phrase: 'JoJo here' });
  F.applyForget(p2);
  assert.deepEqual(id.candidatesForName('JoJo'), []);
  assert.equal(db.prepare("SELECT 1 FROM identity_asks WHERE question LIKE '%JoJo%'").get(), undefined);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM episode_handles WHERE value_norm = '+15555550140'").get() as { n: number }).n, 0, 'the raw handle is gone with the entry');
});

await check('COMPANIES_ENABLED off (default): the nightly part does nothing', async () => {
  assert.equal(c.companiesOn(), false);
  assert.deepEqual(await c.companiesTick(), { made: 0, linked: 0, looked: 0 });
});
console.log(`\n${passed} passed`);
process.exit(0);
