// The live Omi receiver: secret gate, parsing, codes masked, repeats kept once, old rows dropped,
// and the secret never logged. Isolated DB; no network beyond a loopback test server.
//   npm run test:omi-live
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-omi-live-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  botName: 'Juniper',
  owner: { id: 'owner', name: 'Alex', fullName: 'Alex Rivera', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  members: [],
  people: [],
  timezone: 'America/New_York',
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');
const SECRET = 'test-secret-0123456789abcdefghij';
process.env.OMI_LIVE_SECRET = SECRET;
delete process.env.OMI_LIVE_KEEP_H;

const live = await import('../src/omi-live.js');
const db = (await import('../src/db.js')).default;

let passed = 0;
const pass = (name: string) => { passed++; console.log(`PASS  ${name}`); };
const count = () => (db.prepare('SELECT COUNT(*) n FROM omi_live_segments').get() as { n: number }).n;

try {
  // Parsing: bare array, wrapped, snake/camel, empty text dropped.
  const segs = live.parseSegments([
    { text: 'Hey Juniper, remind me to email the deck to alex@example.com', speaker: 'SPEAKER_00', speakerId: 0, is_user: true, start: 1.2, end: 3.4 },
    { text: '  ', speaker: 'SPEAKER_01' },
    { text: 'Sounds good, call me at 555-0142', speaker_id: '1', is_user: false, start: '4', end: 5 },
  ]);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].isUser, true);
  assert.equal(segs[1].speakerId, 1);
  assert.equal(segs[1].start, 4);
  assert.equal(live.parseSegments({ segments: [{ text: 'x' }] }).length, 1);
  assert.equal(live.parseSegments('nope').length, 0);
  pass('parses bare and wrapped batches, drops empty lines');

  // Secret: exact match only; unset or short means off.
  assert.equal(live.secretMatches(SECRET), true);
  assert.equal(live.secretMatches(SECRET + 'x'), false);
  assert.equal(live.secretMatches(''), false);
  process.env.OMI_LIVE_SECRET = 'short';
  assert.equal(live.secretMatches('short'), false);
  delete process.env.OMI_LIVE_SECRET;
  assert.equal(live.secretMatches(SECRET), false);
  process.env.OMI_LIVE_SECRET = SECRET;
  pass('secret: exact match only, off when unset or short');

  // Repeats kept once; old rows dropped.
  const now = Date.now();
  assert.equal(live.recordBatch('s1', segs, now - 72 * 3600_000), 2);
  assert.equal(live.recordBatch('s1', segs, now), 2, 'the 72h-old copies were dropped, so these are new');
  assert.equal(live.recordBatch('s1', segs, now + 1000), 0, 'same segments again are not added');
  assert.equal(count(), 2);
  pass('repeats kept once, rows past 48h dropped');

  // A sign-in code is masked before it is stored.
  assert.equal(live.recordBatch('s2', live.parseSegments([{ text: 'your verification code is 482913', start: 7 }]), now), 1);
  const stored = (db.prepare("SELECT text FROM omi_live_segments WHERE session_id = 's2'").get() as { text: string }).text;
  assert.ok(!stored.includes('482913'), stored);
  assert.ok(stored.includes('••••••'), stored);
  pass('codes masked before storing');

  const st = live.liveStats(now - 3600_000);
  assert.equal(st.segments, 3);
  assert.equal(st.sessions, 2);
  assert.equal(st.mine, 1);
  assert.equal(st.unknownSpeaker, 1);
  assert.deepEqual(st.assistantLines, ['Hey Juniper, remind me to email the deck to alex@example.com']);
  pass('stats: counts, and only lines that say the assistant\'s name');

  // Over HTTP: right secret → 200 {}, wrong → 404, bad JSON → 400, and no log line carries the secret.
  const logs: string[] = [];
  const orig = { log: console.log, warn: console.warn };
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  console.warn = (...a: unknown[]) => { logs.push(a.join(' ')); };
  const server = createServer((req, res) => { void live.handleOmiLive(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const send = (path: string, body: string, method = 'POST'): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, body: b }));
      });
      req.on('error', reject); req.end(body);
    });
  let ok: { status: number; body: string }, wrong: number, bad: number, get: number, off: number;
  try {
    ok = await send(`/omi/live/${SECRET}?session_id=abc123&uid=u1`, JSON.stringify([{ text: 'new line', is_user: false, start: 9 }]));
    wrong = (await send('/omi/live/wrong-secret-0123456789abcdef?session_id=x', '[]')).status;
    bad = (await send(`/omi/live/${SECRET}`, 'not json')).status;
    get = (await send(`/omi/live/${SECRET}`, '', 'GET')).status;
    delete process.env.OMI_LIVE_SECRET;
    off = (await send(`/omi/live/${SECRET}`, '[]')).status;
    process.env.OMI_LIVE_SECRET = SECRET;
  } finally {
    server.close();
    Object.assign(console, orig);
  }
  assert.equal(ok.status, 200);
  assert.equal(ok.body, '{}', 'nothing for Omi to show in its own app');
  assert.equal(wrong, 404);
  assert.equal(bad, 400);
  assert.equal(get, 404);
  assert.equal(off, 404, 'unset secret refuses everything');
  assert.equal(count(), 4);
  assert.ok(logs.length > 0);
  assert.ok(logs.every((l) => !l.includes(SECRET)), 'the secret never reaches a log line');
  pass('HTTP: 200 {} on the secret path, 404/400 otherwise, secret never logged');

  assert.equal(live.clearLive(), 4);
  assert.equal(count(), 0);
  pass('clear deletes every stored line');

  console.log(`\ntest-omi-live: ${passed} passed`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
