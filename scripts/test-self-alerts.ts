// The assistant's own self-checks as standing items (src/items/self-alerts.ts): one item per check, keyed
// assistant:<check>; red opens or updates it in place, green closes it with evidence, the owner sees it only for
// billing, sign-ins or a fix on this Mac (or after 24 hours red), an excuse holds it off 24 hours, and the watchdog
// and disk watch keep texting exactly as before. Isolated DB, no model calls, nothing sent.
//   npm run test:self-alerts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-self-alerts-'));
process.env.ASSISTANT_DB_PATH = join(root, 't.db');
process.env.ASSISTANT_PROFILE_PATH = join(root, 'no-profile.json');
process.env.USER_OWNER = '+12025550100';
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) process.env[k] = '';
delete process.env.ITEMS_ENABLED;
delete process.env.SELF_ALERT_ITEMS;
delete process.env.DISK_WATCH_ENABLED;

const db = (await import('../src/db.js')).default;
const jobs = await import('../src/jobs.js');
const sa = await import('../src/items/self-alerts.js');
const { itemByKey } = await import('../src/items/store.js');
const close = await import('../src/items/close.js');
const cap = await import('../src/capability-health.js');
const wd = await import('../src/watchdog.js');
const dw = await import('../src/disk-watch.js');
const checkins = await import('../src/checkins.js');
const { stillWanted } = await import('../src/items/actor-guard.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const events = (id: string) => (db.prepare('SELECT type FROM item_events WHERE item_id = ? ORDER BY seq').all(id) as Array<{ type: string }>).map((e) => e.type);
const alerts = () => (db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'alert'").get() as { n: number }).n;
const tick = () => new Promise((r) => setTimeout(r, 5));

try {
  await check("a red the assistant can fix waits on its own list; the same red again adds nothing; a sign-in needs the owner; green closes it with evidence; red again reopens the same item", () => {
    const k = 'assistant:job:receipts';
    const id = sa.report({ check: 'job:receipts', title: 'Reading receipts failed', ok: false, detail: 'Timed out after 30 s', at: '2026-11-23T10:00:00.000Z' })!;
    let it = itemByKey(k)!;
    assert.equal(it.state, 'waiting'); assert.equal(it.owner, 'assistant'); assert.equal(it.kind, 'alert'); assert.equal(it.action_kind, null);
    sa.report({ check: 'job:receipts', title: 'Reading receipts failed', ok: false, detail: 'Timed out after 30 s', at: '2026-11-23T10:10:00.000Z' });
    sa.report({ check: 'job:receipts', title: 'Reading receipts failed', ok: false, detail: 'Timed out after 30 s', at: '2026-11-23T10:20:00.000Z' });
    assert.equal(events(id).filter((e) => e === 'evidence').length, 0, 'a repeat adds no update');
    sa.report({ check: 'job:receipts', title: 'Reading receipts failed', ok: false, detail: 'The store asked for a sign-in again.', at: '2026-11-23T11:00:00.000Z' });
    it = itemByKey(k)!;
    assert.equal(it.state, 'needs_you', 'a sign-in is the owner\'s to fix');
    assert.equal(it.action_kind, 'unblock');
    assert.equal(events(id).filter((e) => e === 'evidence').length, 1, 'a new wording is one update, in place');
    sa.report({ check: 'job:receipts', title: '', ok: true, detail: 'The next run worked.', at: '2026-11-23T12:00:00.000Z' });
    it = itemByKey(k)!;
    assert.equal(it.state, 'done');
    const closing = db.prepare("SELECT reason, by FROM item_events WHERE item_id = ? AND type = 'state' ORDER BY seq DESC LIMIT 1").get(id) as { reason: string; by: string };
    assert.match(closing.reason, /^the check turned green: The next run worked/); assert.equal(closing.by, 'assistant');
    assert.ok(db.prepare("SELECT 1 FROM item_evidence WHERE item_id = ? AND role = 'closure'").get(id), 'the green report is its evidence');
    sa.report({ check: 'job:receipts', title: 'Reading receipts failed', ok: false, detail: 'Timed out.', at: '2026-11-24T10:00:00.000Z' });
    it = itemByKey(k)!;
    assert.equal(it.id, id); assert.equal(it.state, 'waiting');
    assert.ok(events(id).includes('reopened'));
    assert.equal(alerts(), 1, 'one item per check');
  });

  await check("the owner's fixes: billing, credits, sign-ins, disk space on this Mac, a cable; not a timeout or a bug", () => {
    assert.equal(sa.ownerFix("The assistant's AI (Anthropic credits): out of credits"), true);
    assert.equal(sa.ownerFix('This Mac has 4.1 GB free. Free up space on this Mac'), true);
    assert.equal(sa.ownerFix('The store signed out; sign in again'), true);
    assert.equal(sa.ownerFix('The USB cable to the modem is loose'), true);
    assert.equal(sa.ownerFix('Timed out after 30 s'), false);
    assert.equal(sa.ownerFix('TypeError: cannot read properties of undefined'), false);
  });

  await check('the capability checks file through it; the owner\'s excuse keeps it off their list for 24 hours; green closes it', () => {
    cap.record('anthropic', false, 'Anthropic says the account is out of credits (add credits at console.anthropic.com, Plans & Billing)');
    let it = itemByKey('assistant:cap:anthropic')!;
    assert.equal(it.state, 'needs_you'); assert.match(it.title, /AI \(Anthropic credits\) isn't working$/);
    const row = db.prepare("SELECT id FROM capability_health WHERE \"check\" = 'anthropic' ORDER BY id DESC LIMIT 1").get() as { id: number };
    assert.equal(cap.excuse(row.id, 'the probe used the wrong key', 'owner'), true);
    it = itemByKey('assistant:cap:anthropic')!;
    assert.equal(it.state, 'waiting'); assert.equal(it.action_kind, null);
    cap.record('anthropic', false, 'Anthropic says the account is out of credits (add credits at console.anthropic.com, Plans & Billing)');
    assert.equal(itemByKey('assistant:cap:anthropic')!.state, 'waiting', 'the excuse holds the next red');
    cap.record('anthropic', true, '');
    assert.equal(itemByKey('assistant:cap:anthropic')!.state, 'done');
    cap.record('email_in', false, "the email watcher hasn't checked in for over two hours");
    assert.equal(itemByKey('assistant:cap:email_in')!.state, 'waiting', 'the assistant\'s own to fix');
    cap.record('signed_in_browse', false, 'shop.example.com: the site asked for a sign-in');
    assert.equal(itemByKey('assistant:cap:signed_in_browse')!.state, 'needs_you');
    assert.match(itemByKey('assistant:cap:signed_in_browse')!.title, /^Signed-in websites aren't working$/);
  });

  await check('the list line is one plain fix line; the owner\'s show first, the assistant\'s own are "keeping an eye on"', () => {
    const disk = sa.report({ check: 'disk', title: 'Disk needs attention', ok: false, detail: '4.1 GB free. Free up space on this Mac (Downloads, old backups); under 5 GB things start failing.' })!;
    const it = itemByKey('assistant:disk')!;
    assert.equal(it.id, disk); assert.equal(it.title, 'Free up space on this Mac: 4.1 GB free, needs 5'); assert.equal(it.state, 'needs_you');
    const list = jobs.describeOpenItems();
    const [wait, , eye] = [list.indexOf('Waiting on you'), list.indexOf('Working on'), list.indexOf('Keeping an eye on')];
    assert.ok(wait >= 0 && eye > wait, list);
    assert.match(list.slice(wait, eye), /- Free up space on this Mac: 4\.1 GB free, needs 5\n/);
    assert.match(list.slice(wait, eye), /- Signed-in websites aren't working: shop\.example\.com: the site asked for a sign-in/);
    assert.match(list.slice(eye), /- Email coming in isn't working/);
    assert.match(jobs.waitingBlock(), /Free up space on this Mac/);
  });

  await check("check-ins carry only the self-checks that need the owner, and the morning's red lines aren't said twice", () => {
    const evening = checkins.openErrandLines('evening').join('\n');
    assert.match(evening, /Free up space on this Mac/);
    assert.match(evening, /Signed-in websites aren't working/);
    assert.doesNotMatch(evening, /Email coming in/, "the assistant's own stays off");
    const morning = checkins.openErrandLines('morning').join('\n');
    assert.match(morning, /Free up space on this Mac/);
    assert.doesNotMatch(morning, /Signed-in websites/, 'the morning red line already says it');
  });

  await check('red for 24 hours goes to the owner on the same item, "<title> since <day>"; a later red keeps it; green closes; an excuse holds it, and it escalates again once that runs out', () => {
    const t0 = Date.parse('2026-11-22T15:00:00Z');
    const id = sa.report({ check: 'watchdog:phone-link', title: 'Phone link needs attention', ok: false, detail: 'public webhook returned 502', at: new Date(t0).toISOString() })!;
    assert.equal(itemByKey('assistant:watchdog:phone-link')!.state, 'waiting');
    assert.deepEqual(sa.escalateStale(t0 + 23 * 3_600_000), []);
    assert.deepEqual(sa.escalateStale(t0 + 25 * 3_600_000), [id]);
    let it = itemByKey('assistant:watchdog:phone-link')!;
    assert.equal(it.state, 'needs_you'); assert.equal(it.id, id); assert.equal(it.action_kind, 'unblock');
    assert.equal(it.title, 'Phone link needs attention since Nov 22');
    sa.report({ check: 'watchdog:phone-link', title: 'Phone link needs attention', ok: false, detail: 'public webhook unreachable', at: new Date(t0 + 26 * 3_600_000).toISOString() });
    it = itemByKey('assistant:watchdog:phone-link')!;
    assert.equal(it.state, 'needs_you'); assert.match(it.title, / since Nov 22$/);
    sa.report({ check: 'watchdog:phone-link', title: '', ok: true, detail: 'public webhook answers (401)', at: new Date(t0 + 27 * 3_600_000).toISOString() });
    assert.equal(itemByKey('assistant:watchdog:phone-link')!.state, 'done');
    // A new red run starts with its own title again.
    sa.report({ check: 'watchdog:phone-link', title: 'Phone link needs attention', ok: false, detail: 'public webhook returned 504', at: new Date(t0 + 40 * 3_600_000).toISOString() });
    assert.equal(itemByKey('assistant:watchdog:phone-link')!.title, 'Phone link needs attention');
    // An active excuse holds the escalation; once it runs out, the item escalates (again).
    const t1 = t0 + 50 * 3_600_000;
    const held = sa.report({ check: 'job:held', title: 'Backup is stuck', ok: false, detail: 'broke', at: new Date(t1).toISOString() })!;
    sa.excuseAlert('job:held', 'the check itself was wrong', 'owner', new Date(t1 + 20 * 3_600_000).toISOString());
    assert.ok(!sa.escalateStale(t1 + 25 * 3_600_000).includes(held), 'excused');
    assert.ok(sa.escalateStale(t1 + 45 * 3_600_000).includes(held), 'the excuse ran out');
    assert.equal(itemByKey('assistant:job:held')!.title, 'Backup stuck since Nov 24');
    sa.excuseAlert('job:held', 'still the check', 'owner', new Date(t1 + 46 * 3_600_000).toISOString());
    assert.equal(itemByKey('assistant:job:held')!.state, 'waiting');
    assert.ok(sa.escalateStale(t1 + 71 * 3_600_000).includes(held), 'a second excuse ran out: on the list again');
    assert.equal(itemByKey('assistant:job:held')!.state, 'needs_you');
  });

  await check("the owner's stop holds for that red run; after a green, a new red opens it again", async () => {
    const id = sa.report({ check: 'job:sync', title: 'Calendar sync failed', ok: false, detail: 'quota exceeded' })!;
    assert.match(await jobs.stopItem('calendar sync'), /^Stopped: Calendar sync failed/);
    assert.equal(itemByKey('assistant:job:sync')!.state, 'dropped');
    await tick();
    sa.report({ check: 'job:sync', title: 'Calendar sync failed', ok: false, detail: 'quota exceeded again' });
    assert.equal(itemByKey('assistant:job:sync')!.state, 'dropped', 'still dropped while red');
    sa.report({ check: 'job:sync', title: '', ok: true, detail: 'synced' });
    sa.report({ check: 'job:sync', title: '', ok: true, detail: 'synced' });
    assert.equal(itemByKey('assistant:job:sync')!.state, 'dropped');
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM item_events WHERE item_id = ? AND type = 'evidence' AND reason LIKE 'green:%'").get(id) as { n: number }).n, 1, 'one green note');
    sa.report({ check: 'job:sync', title: 'Calendar sync failed', ok: false, detail: 'quota exceeded' });
    assert.equal(itemByKey('assistant:job:sync')!.state, 'waiting', 'a new problem: open again');
    assert.equal(itemByKey('assistant:job:sync')!.id, id);
  });

  await check('answer_job on a self-check re-runs nothing and closes nothing: the next green check does', async () => {
    const said = await jobs.answerItem('free up space', 'I emptied the trash');
    assert.match(said, /closes by itself once its check passes again/);
    assert.equal(itemByKey('assistant:disk')!.state, 'needs_you');
  });

  await check('the watchdog texts exactly as before (once broken, once fixed) and its item opens and closes with it', async () => {
    const sent: string[] = [];
    const send = async (t: string) => { sent.push(t); };
    const t0 = Date.parse('2026-11-25T12:00:00Z');
    const red = [{ name: 'nightly backup', status: 'warn' as const, detail: 'last backup 3 days ago' }];
    assert.deepEqual(await wd.watchdogTick(send, t0, red), []);
    assert.equal(itemByKey('assistant:watchdog:nightly-backup'), undefined, 'nothing before 30 minutes');
    const out = await wd.watchdogTick(send, t0 + 31 * 60_000, red);
    assert.equal(out.length, 1); assert.match(out[0], /^🔧 nightly backup needs attention: last backup 3 days ago\. Nightly database backups stopped/);
    let it = itemByKey('assistant:watchdog:nightly-backup')!;
    assert.equal(it.state, 'waiting'); assert.equal(it.title, 'Nightly backup needs attention');
    assert.deepEqual(await wd.watchdogTick(send, t0 + 41 * 60_000, red), [], 'once a day');
    const fixed = await wd.watchdogTick(send, t0 + 51 * 60_000, [{ name: 'nightly backup', status: 'ok', detail: 'backed up 2 min ago' }]);
    assert.deepEqual(fixed, ['✅ Fixed: nightly backup is working again.']);
    it = itemByKey('assistant:watchdog:nightly-backup')!;
    assert.equal(it.state, 'done');
    assert.equal(sent.length, 2, 'two texts, as before');
    // The disk is the disk watch's item while that runs: the watchdog files none of its own.
    const n = alerts();
    await wd.watchdogTick(send, t0, [{ name: 'disk', status: 'warn', detail: '4.0 GB free' }]);
    await wd.watchdogTick(send, t0 + 31 * 60_000, [{ name: 'disk', status: 'warn', detail: '4.0 GB free' }]);
    assert.equal(alerts(), n);
    assert.match(itemByKey('assistant:disk')!.title, /4\.1 GB free/, 'untouched');
  });

  await check('alerts are not work that acts: closing one never stops a check or its text, and the actor guard never sees them', async () => {
    const it = itemByKey('assistant:watchdog:nightly-backup')!;
    assert.equal(stillWanted([`item:${it.id}`, 'job:999999'], 'test', 'nothing').go, true);
    const sent: string[] = [];
    const t0 = Date.parse('2026-11-27T12:00:00Z');
    const red = [{ name: 'nightly backup', status: 'warn' as const, detail: 'last backup 4 days ago' }];
    await wd.watchdogTick(async (t) => { sent.push(t); }, t0, red);
    await wd.watchdogTick(async (t) => { sent.push(t); }, t0 + 31 * 60_000, red);
    const back = itemByKey('assistant:watchdog:nightly-backup')!;
    close.dropItem(back.id, { by: 'owner', source: 'owner-text', reason: 'the owner said stop', ownWords: true });
    await wd.watchdogTick(async (t) => { sent.push(t); }, t0 + 32 * 60_000, [{ name: 'nightly backup', status: 'ok', detail: 'backed up' }]);
    assert.equal(sent.length, 2, 'the broken and fixed texts still go');
  });

  await check('the disk watch: one item at the first drop, updated as whole GB go, closed once space is back past the re-arm line; texts unchanged', async () => {
    db.prepare("DELETE FROM memory WHERE group_id = 'disk_watch'").run();
    db.prepare("UPDATE items SET idempotency_key = 'assistant:disk:old' WHERE idempotency_key = 'assistant:disk'").run();
    let free = 50;
    const sent: string[] = [];
    let now = Date.parse('2026-11-26T09:00:00Z');
    const deps = { freeGb: () => free, send: async (t: string) => { sent.push(t); }, packDirs: () => [] as string[], now: () => now };
    const step = async (gb: number) => { free = gb; now += 10 * 60_000; return dw.runDiskWatch(deps); };
    await step(50);
    assert.equal(itemByKey('assistant:disk'), undefined);
    await step(9.4);
    let it = itemByKey('assistant:disk')!;
    assert.equal(it.title, 'Free up space on this Mac: 9.4 GB free, needs 20'); assert.equal(it.state, 'needs_you'); assert.equal(it.action_kind, 'unblock');
    const ev = () => events(it.id).filter((e) => e === 'evidence').length;
    await step(9.2);
    assert.equal(ev(), 0, 'the same whole GB: no update');
    await step(8.7);
    it = itemByKey('assistant:disk')!;
    assert.equal(ev(), 1); assert.equal(it.title, 'Free up space on this Mac: 8.7 GB free, needs 20');
    await step(21);
    assert.equal(itemByKey('assistant:disk')!.state, 'needs_you', 'between the line and the re-arm: still open');
    await step(30);
    assert.equal(itemByKey('assistant:disk')!.state, 'done');
    assert.equal(sent.length, 1, 'one heads-up text, as before');
  });

  await check('SELF_ALERT_ITEMS=off (or ITEMS_ENABLED=false) files nothing; it is declared; the wake step is registered', () => {
    const n = alerts();
    process.env.SELF_ALERT_ITEMS = 'off';
    assert.equal(sa.report({ check: 'x', title: 'x', ok: false, detail: 'y' }), null);
    cap.record('openai', false, 'OpenAI says the account is out of credits');
    assert.equal(alerts(), n);
    delete process.env.SELF_ALERT_ITEMS;
    process.env.ITEMS_ENABLED = 'false';
    assert.equal(sa.report({ check: 'x', title: 'x', ok: false, detail: 'y' }), null);
    delete process.env.ITEMS_ENABLED;
    assert.match(readFileSync('src/modules.ts', 'utf8'), /key: 'SELF_ALERT_ITEMS'/);
    assert.match(readFileSync('src/items/self-alerts.ts', 'utf8'), /registerWakeStep\('self-alerts'/);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`\nSelf-alert tests passed: ${passed} checks.`);
process.exit(0);
