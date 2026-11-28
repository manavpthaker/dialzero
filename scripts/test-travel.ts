// Live Amtrak status and walk/drive times (src/travel.ts), with the feeds stubbed.
//   npm run test:travel
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-travel-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
const { trainStatus, travelTime } = await import('../src/travel.js');

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log(`ok - ${name}`); }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A made-up run of train 171, running late.
const t171 = { '171': [{ routeName: 'Northeast Regional', trainNum: '171', trainID: '171-17', lastValTS: '2026-11-17T08:04:39-05:00', statusMsg: ' ', alerts: [], stations: [
  { name: 'Boston South Station', code: 'BOS', schDep: '2026-11-17T06:03:00-05:00', dep: '2026-11-17T07:16:00-05:00', status: 'Departed' },
  { name: 'Providence', code: 'PVD', schDep: '2026-11-17T06:19:00-05:00', dep: '2026-11-17T07:39:00-05:00', status: 'Departed' },
  { name: 'New London', code: 'NLC', schDep: '2026-11-17T06:33:00-05:00', dep: '2026-11-17T08:01:00-05:00', status: 'Departed' },
  { name: 'New Haven', code: 'NHV', schArr: '2026-11-17T06:58:00-05:00', arr: '2026-11-17T08:26:00-05:00', schDep: '2026-11-17T06:58:00-05:00', dep: '2026-11-17T08:26:00-05:00', status: 'Enroute', platform: '4' },
  { name: 'New York Penn', code: 'NYP', schArr: '2026-11-17T09:35:00-05:00', arr: '2026-11-17T10:58:00-05:00', status: 'Enroute' },
] }] };
const now = Date.parse('2026-11-17T08:05:00-05:00');

await check('a late train: real times and minutes late, never "no delay figure"', async () => {
  const out = await trainStatus({ train: '171', station: 'New London' }, { fetch: async () => json(t171), now });
  assert.match(out, /Left Boston South Station at 7:16 AM, 73 min late \(scheduled 6:03 AM\)/);
  assert.match(out, /New London: left 8:01 AM, 88 min late \(scheduled 6:33 AM\)/);
  assert.match(out, /Next stop New Haven, expected 8:26 AM/);
  assert.match(out, /Arrives New York Penn 10:58 AM \(scheduled 9:35 AM\)/);
});

await check('station by code, an unknown stop lists the stops, a missing train and a down feed say so', async () => {
  assert.match(await trainStatus({ train: 171, station: 'nhv' }, { fetch: async () => json(t171), now }), /New Haven: expected 8:26 AM, 88 min late.*track 4/);
  assert.match(await trainStatus({ train: '171', station: 'Chicago' }, { fetch: async () => json(t171), now }), /No stop matching "Chicago".*New London/);
  assert.match(await trainStatus({ train: '12' }, { fetch: async () => json([]), now }), /no live run of train 12/);
  assert.match(await trainStatus({ train: '171' }, { fetch: async () => json({}, 503), now }), /didn't answer \(503\).*don't guess/);
  assert.match(await trainStatus({ train: '171' }, { fetch: async () => { throw new Error('down'); }, now }), /don't guess/);
  assert.match(await trainStatus({ train: 'my train' }), /train number/);
});

await check('station to the office: a saved address, a geocoded landmark, walk and drive from the router', async () => {
  const urls: string[] = [];
  const out = await travelTime({ from: 'South Station, Boston', to: 'the office' }, {
    places: () => [{ name: 'work', address: '1 Example Plaza, Boston' }],
    fetch: async (url) => {
      urls.push(url);
      if (url.includes('nominatim') && url.includes('Example')) return json([{ lat: '42.3601', lon: '-71.0589', display_name: '1 Example Plaza, Boston, MA' }]);
      if (url.includes('nominatim')) return json([{ lat: '42.3523', lon: '-71.0552', display_name: 'South Station, Atlantic Avenue, Boston, MA' }]);
      if (url.includes('routed-foot')) return json({ code: 'Ok', routes: [{ duration: 2661, distance: 3326 }] });
      return json({ code: 'Ok', routes: [{ duration: 600, distance: 3900 }] });
    },
  });
  assert.match(out, /to work \(1 Example Plaza, Boston\)/);
  assert.match(out, /Walking: about 44 min, 2\.1 miles/);
  assert.match(out, /Driving: about 10 min, 2\.4 miles \(without traffic\)/);
  assert.ok(urls.some((u) => u.includes(encodeURIComponent('1 Example Plaza, Boston'))), 'the saved address is what gets looked up');
  assert.ok(urls.every((u) => !/office/i.test(u)), 'the word "office" is resolved to the saved address, never sent');
});

await check('a place it cannot find: ask for the address, never a guess', async () => {
  const out = await travelTime({ from: 'the station', to: 'somewhere' }, { places: () => [], fetch: async () => json([]) });
  assert.match(out, /Couldn't find "the station".*don't guess/);
});

rmSync(tempRoot, { recursive: true, force: true });
console.log(`\n${passed} passed`);
