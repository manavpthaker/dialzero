// This Mac's disk (src/disk-watch.ts): warns once per drop, clears only stale temporary packs.
//   npm run test:disk-watch
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-disk-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
const { clearStalePacks, runDiskWatch, clearedSince } = await import('../src/disk-watch.js');

const pack = join(root, 'pack');
mkdirSync(pack);
let free = 50;
const sent: Array<{ text: string; level: string }> = [];
const deps = { freeGb: () => free, send: async (text: string, level: string) => { sent.push({ text, level }); }, packDirs: () => [pack], now: () => Date.now() };
let passed = 0;
const pass = (name: string) => { passed++; console.log(`PASS  ${name}`); };

try {
  const old = new Date(Date.now() - 7 * 3_600_000);
  for (const name of ['tmp_pack_old', 'pack-real.pack', 'pack-real.idx']) { writeFileSync(join(pack, name), 'x'); utimesSync(join(pack, name), old, old); }
  writeFileSync(join(pack, 'tmp_pack_running'), 'x');
  const cleared = clearStalePacks([pack, join(root, 'missing')], Date.now());
  assert.equal(cleared.files, 1);
  assert.equal(existsSync(join(pack, 'tmp_pack_old')), false);
  assert.equal(existsSync(join(pack, 'tmp_pack_running')), true);
  assert.equal(existsSync(join(pack, 'pack-real.pack')), true);
  assert.equal(existsSync(join(pack, 'pack-real.idx')), true);
  pass('clears only temporary packs past any running fetch');

  await runDiskWatch(deps);
  assert.equal(sent.length, 0);
  pass('plenty of space: quiet');

  free = 25;
  assert.equal((await runDiskWatch(deps)).sent, false);
  pass('25 GB is fine');

  free = 9;
  assert.equal((await runDiskWatch(deps)).sent, true);
  assert.match(sent[0].text, /9\.0 GB/);
  assert.equal(sent[0].level, 'low');
  assert.equal((await runDiskWatch(deps)).sent, false);
  pass('warns once when it drops below 20 GB');

  free = 0.4;
  assert.equal((await runDiskWatch(deps)).sent, true);
  assert.match(sent[1].text, /400 MB/);
  assert.equal(sent[1].level, 'critical');
  pass('warns again, louder, when it gets critical');

  free = 21;
  assert.equal((await runDiskWatch(deps)).sent, false);
  free = 9;
  assert.equal((await runDiskWatch(deps)).sent, false);
  pass('hovering near the line does not repeat');

  free = 30;
  await runDiskWatch(deps);
  free = 8;
  assert.equal((await runDiskWatch(deps)).sent, true);
  pass('warns again after it has really recovered');

  free = 30;
  await runDiskWatch(deps);
  let t = Date.now();
  const before = sent.length;
  free = 19;
  for (let i = 0; i < 7 * 144; i++) { t += 600_000; await runDiskWatch({ ...deps, packDirs: () => [], now: () => t }); }
  assert.equal(sent.length - before, 1);
  pass('sitting just under 20 GB for a week warns once');

  const pack2 = join(root, 'pack2');
  mkdirSync(pack2);
  writeFileSync(join(pack2, 'tmp_pack_dead'), 'x');
  const old2 = new Date(Date.now() - 7 * 3_600_000);
  utimesSync(join(pack2, 'tmp_pack_dead'), old2, old2);
  const mark = Date.now() - 1000;
  await runDiskWatch({ ...deps, packDirs: () => [pack2] });
  const log = clearedSince(mark);
  assert.equal(log.length, 1);
  assert.equal(log[0].what, 'leftover');
  assert.equal(log[0].files, 1);
  pass('cleared leftover downloads are logged');
  console.log(`\nDisk watch tests passed: ${passed} checks.`);
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
} catch (err) {
  console.error(err);
  rmSync(root, { recursive: true, force: true });
  process.exit(1);
}
