// The reboot line: the first start after a boot is noted once; a panic report since the boot means a crash; the
// line leads the red lines for a day.   npm run test:reboot-watch
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-reboot-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(root, 'no-profile.json');
const rw = await import('../src/reboot-watch.js');
const h = await import('../src/capability-health.js');
const { getBotName } = await import('../src/config.js');
let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

const dir = mkdtempSync(join(tmpdir(), 'panic-'));
const boot = new Date('2026-11-20T06:15:32Z'), back = new Date('2026-11-20T14:07:00Z');
await check('a crash: a panic report since the boot, its reason, and the assistant off until the login', () => {
  const f = join(dir, 'panic-full-2026-11-20-090728.0002.panic');
  writeFileSync(f, '{"bug_type":"210"}\n{"panicString" : "panic(cpu 0 caller 0xfffffe): watchdog timeout: no checkins from watchdogd in 94 seconds (0 total checkins since monitoring last enabled)\\nDebugger message: panic"}');
  utimesSync(f, back, back);
  const r = rw.noteStart(back, boot, dir)!;
  assert.equal(r.crashed, true);
  assert.match(r.why ?? '', /^watchdog timeout: no checkins from watchdogd in 94 seconds/);
  const line = rw.rebootLine(back.getTime() + 3_600_000)!;
  assert.equal(line, `This Mac crashed (watchdog timeout: no checkins from watchdogd in 94 seconds) and restarted at Fri 1:15 AM, and ${getBotName()} was off until Fri 9:07 AM (waiting for a login)`);
  assert.equal(h.redLines(back.getTime() + 3_600_000)[0], line, 'it leads the red lines');
});
await check('noted once per boot; gone after a day; a clean restart says so', () => {
  assert.equal(rw.noteStart(new Date('2026-11-20T15:00:00Z'), boot, dir), null, 'a service restart is not a reboot');
  assert.equal(rw.rebootLine(back.getTime() + 25 * 3_600_000), null);
  const clean = mkdtempSync(join(tmpdir(), 'nopanic-'));
  const b2 = new Date('2026-11-25T08:00:00Z');
  rw.noteStart(new Date('2026-11-25T08:02:00Z'), b2, clean);
  assert.equal(rw.rebootLine(Date.parse('2026-11-25T09:00:00Z')), 'This Mac restarted at Wed 3:00 AM');
});
console.log(`\nReboot watch tests passed: ${passed} checks.`);
process.exit(0);
