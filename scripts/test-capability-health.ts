// Daily checks into capability_health; a red check leads the morning check-in and every owner reply's context.
//   npm run test:capability-health
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-health-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(root, 'no-profile.json');
Object.assign(process.env, {
  MODULES_ON: 'phone,checkins,email-watcher,browser', MODULES_OFF: '', CANARY_ENABLED: 'true', CANARY_CRON: '20 8 * * *',
  PHONE_PUBLIC_URL: 'https://phone.example.com', INBOX_SIGNAL_ENABLED: 'true', OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test',
  CANARY_SITES: 'Example Shop|https://shop.example.com/orders|your orders are listed|live;Example Bank|https://bank.example.com/|your accounts show;Example Air|https://air.example.com/me|your name shows',
});
const db = await import('../src/db.js');
const h = await import('../src/capability-health.js');
const c = await import('../src/canary.js');
const checkins = await import('../src/checkins.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

try {
  await check('the checks that apply here follow the setup (keys, modules, the morning check)', () => {
    assert.deepEqual(h.expectedChecks().sort(), ['anthropic', 'browse', 'call', 'email_in', 'morning_checkin', 'openai', 'signed_in_browse']);
    assert.deepEqual(h.expectedChecks({ OPENAI_API_KEY: 'x' }).filter((x) => x !== 'morning_checkin'), ['openai'], 'no canary, no email watcher, no Anthropic key');
  });
  await check('the morning check and the quick checks land in capability_health, newest per check', async () => {
    h.setOpenAiProbe(async () => ({ ok: false, detail: 'OpenAI says the account is out of credits (add credits at platform.openai.com, Billing)' }));
    h.setAnthropicProbe(async () => ({ ok: true, detail: '' }));
    db.setMemory('system', 'inbox-signal-daemon_last_tick', new Date().toISOString());
    h.recordMorningCheck({ ok: false, detail: 'no result within 6 minutes' }, { ok: true, detail: 'signed in', site: 'Example Shop' });
    await h.quickChecks();
    const by = Object.fromEntries(h.latest().map((x) => [x.check, x.ok]));
    assert.deepEqual([by.call, by.signed_in_browse, by.browse, by.openai, by.anthropic, by.email_in], [false, true, true, false, true, true]);
  });
  await check('red lines, in plain words; a later green clears one', () => {
    const lines = h.redLines();
    assert.ok(lines.includes("The OpenAI account (calls and transcription) isn't working: OpenAI says the account is out of credits (add credits at platform.openai.com, Billing)"));
    assert.ok(lines.some((l) => /^Phone calls aren't working: no result within 6 minutes/.test(l)));
    h.recordMorningCheck({ ok: true, detail: '' }, { ok: true, detail: '', site: 'Example Shop' });
    assert.ok(!h.redLines().some((l) => /^Phone calls/.test(l)));
  });
  await check('the browser never reaching the job is a red Website jobs, apart from a site that is signed out', () => {
    h.recordMorningCheck({ ok: true, detail: '' }, { ok: false, detail: "My browser tools aren't available in this session.", site: 'Example Shop' });
    assert.ok(h.redLines().some((l) => /^Website jobs aren't working/.test(l)));
    h.recordMorningCheck({ ok: true, detail: '' }, { ok: false, detail: 'the sign-in form showed', site: 'Example Bank' });
    assert.ok(!h.redLines().some((l) => /^Website jobs/.test(l)));
    assert.ok(h.redLines().some((l) => /^Signed-in websites aren't working: Example Bank: the sign-in form showed/.test(l)));
  });
  await check('a red check leads the morning check-in, and goes into the reply context', async () => {
    const out = checkins.withHealth('☀️ Busy day\n\n1. 📅 Dentist at 9\n\n↩ "more"', h.redLines())!;
    assert.match(out, /^🔴 Not working right now:\n- /);
    assert.ok(out.indexOf('Dentist') > out.indexOf('Not working'));
    assert.equal(checkins.withHealth('x', []), 'x');
    assert.match(h.healthBlock(), /^NOT WORKING RIGHT NOW \(today's checks\): .*Never say you're doing it\.$/);
    const sent: string[] = [];
    const text = await checkins.runCheckin('morning', {
      send: async (_to, t) => { sent.push(t); }, target: () => '+15555550100', compose: async () => null, health: async () => h.redLines(),
    });
    assert.ok(text && /^🔴 Not working right now/.test(text), 'reds alone still go out');
    assert.equal(h.latest().find((x) => x.check === 'morning_checkin')?.ok, true, 'the check-in records itself');
  });
  await check('wired: the morning check records and runs the quick checks; replies carry the reds', () => {
    assert.match(readFileSync('src/canary.ts', 'utf8'), /h\.recordMorningCheck\(call, web\); await h\.quickChecks\(\);/);
    assert.match(readFileSync('src/context-resolver.ts', 'utf8'), /const health = !isSharedAudience && user\.tone === 'direct' \? healthBlock\(\) : '';/);
    assert.match(readFileSync('src/checkins.ts', 'utf8'), /text = withHealth\(text, health\);/);
  });
  await check('green for 3 days needs every check that applies, every day, all green', () => {
    assert.equal(h.greenDays(3), false);
  });
  await check('dead-man switch: no morning check in 26 hours is a red line; a late start catches up', () => {
    const later = Date.now() + 27 * 3_600_000;
    assert.match(h.missedMorningCheck(later) ?? '', /^The morning check didn't run \(last ran /);
    assert.ok(h.redLines(later)[0].startsWith("The morning check didn't run"));
    assert.equal(h.missedMorningCheck(), null);
    db.setMemory('canary', 'last', JSON.stringify({ at: '2026-11-19T13:20:00.000Z' }));
    assert.equal(c.missedToday(new Date('2026-11-20T14:07:00.000Z')), true, '9:07 local, last check yesterday');
    assert.equal(c.missedToday(new Date('2026-11-20T12:00:00.000Z')), false, '7:00 local is before the check');
    db.setMemory('canary', 'last', JSON.stringify({ at: '2026-11-20T13:21:00.000Z' }));
    assert.equal(c.missedToday(new Date('2026-11-20T14:07:00.000Z')), false, 'already ran today');
    assert.equal(c.missedToday(new Date('2026-11-21T14:07:00.000Z'), '*/30 * * * *'), false, 'not a daily time: no catch-up');
    assert.equal(c.cronDailyMinute('5 7 * * *'), 7 * 60 + 5);
  });
  await check('anthropic credits: a red line when the account is dry, gone when it answers', async () => {
    h.setAnthropicProbe(async () => ({ ok: false, detail: 'Anthropic says the account is out of credits (add credits at console.anthropic.com, Plans & Billing; turn on auto-reload)' }));
    await h.quickChecks();
    assert.ok(h.redLines().some((l) => /\(Anthropic credits\) isn't working: Anthropic says the account is out of credits/.test(l)));
    h.setAnthropicProbe(async () => ({ ok: true, detail: '' }));
    await h.quickChecks();
    assert.ok(!h.redLines().some((l) => /Anthropic credits/.test(l)));
  });
  await check('the signed-in check rotates only among sites marked live or with a recent pass', () => {
    const now = Date.parse('2026-11-21T13:20:00Z');
    const names = () => c.signedInSites(now).map((x) => x.name);
    assert.deepEqual(names(), ['Example Shop']);
    db.setMemory('canary', 'site_ok:Example Bank', new Date(now - 3 * 86_400_000).toISOString());
    assert.deepEqual(names(), ['Example Shop', 'Example Bank'], 'a pass 3 days ago counts');
    db.setMemory('canary', 'site_ok:Example Bank', new Date(now - 20 * 86_400_000).toISOString());
    assert.ok(!names().includes('Example Bank'), 'a pass 20 days ago does not');
    assert.deepEqual(c.signedInSites(now, c.canarySites('A|https://a.example.com/|x;B|https://b.example.com/|y')).map((x) => x.name), ['A', 'B'], 'a new setup: every site');
  });
  await check('an excused red (a flaw in the check, with why) needs the owner\'s OK, stays on record, leaves the green-day count', () => {
    h.record('signed_in_browse', false, 'Example Air: practice run needed the owner (login)');
    const id = (db.default.prepare(`SELECT MAX(id) AS id FROM capability_health WHERE "check" = 'signed_in_browse'`).get() as { id: number }).id;
    assert.equal(h.excuse(id, '', 'owner'), false, 'a reason is required');
    assert.equal(h.excuse(id, 'x', 'nobody' as never), false, 'an OK is required');
    assert.equal(h.excuse(id, 'the check rotated to a site with no sign-in', 'owner'), true);
    assert.equal(h.excuse(id, 'again', 'owner'), false, 'once');
    const row = db.default.prepare('SELECT ok, excused, excused_by FROM capability_health WHERE id = ?').get(id) as { ok: number; excused: string; excused_by: string };
    assert.deepEqual({ ...row }, { ok: 0, excused: 'the check rotated to a site with no sign-in', excused_by: 'owner' });
    assert.equal(h.greenDaysReport(3).excused.length, 1, 'listed with the green-day count');
    assert.match(h.excusedLines()[0], /^1 check excused: Signed-in websites \(the check rotated .*; OK'd by the owner\)$/);
  });
  console.log(`\nCapability health tests passed: ${passed} checks.`);
} finally { rmSync(root, { recursive: true, force: true }); }
process.exit(0);
