// Proof before promises (src/lib/heartbeat.ts): "on it", "back on it", "I'm booking" only while that job's work is
// running with a heartbeat under 60 s.   npm run test:proof-before-promises
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'assistant-proof-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(root, 'no-profile.json');
const db = await import('../src/db.js');
const hb = await import('../src/lib/heartbeat.js');
const { updateOwner } = await import('../src/lib/job-updates.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const sent: string[] = [];
const send = async (_key: string, t: string) => { sent.push(t); };

try {
  await check('no live work: the claim goes and the line says what is true', () => {
    assert.equal(hb.provenLine('Back on it. The job picked up your login and is opening the site. The storage limit already reads 50 MB.', 'web-task:41'),
      'Nothing is running for this right now. The storage limit already reads 50 MB.');
  });
  await check('its run is going (a beat in the last minute): the claim stays; once it ends, it goes', () => {
    hb.beat('action:42');
    assert.equal(hb.provenLine("I'm booking the 4 PM slot at Example Clinic.", 'web-task:42'), "I'm booking the 4 PM slot at Example Clinic.");
    hb.stopBeat('action:42');
    assert.equal(hb.provenLine("I'm booking the 4 PM slot now.", 'web-task:42'), 'Nothing is running for this right now.');
  });
  await check("a job's beat counts for its action, and the other way round", () => {
    const id = db.insertJob({ title: 'Cancel the trial', kind: 'web_task', ref: 'action:43', status: 'working' });
    hb.beat(`job:${id}`);
    assert.ok(hb.workRefs('web-task:43').includes(`job:${id}`));
    assert.equal(hb.provenLine('Still on it.', 'web-task:43'), 'Still on it.');
    hb.stopBeat(`job:${id}`);
  });
  await check('a beat goes stale after a minute', () => {
    hb.beat('job:77');
    assert.ok(hb.isLive('job:77'));
    assert.ok(!hb.isLive('job:77', Date.now() + 61_000));
  });
  await check('lines with no claim pass untouched', () => {
    assert.equal(hb.provenLine('Drafted and waiting for you to send.', 'web-task:1'), 'Drafted and waiting for you to send.');
  });
  await check('job updates: a website job\'s in-between claim is checked and keeps its label; milestones and errands pass', async () => {
    await updateOwner('web-task:50', '🌐 Cancel the trial: The job is opening the billing page.', { send });
    assert.equal(sent.at(-1), '🌐 Cancel the trial: Nothing is running for this right now.');
    await updateOwner('web-task:51', '🌐 Cancel the trial: Done, it\'s cancelled. I\'m checking the email for the confirmation.', { send, milestone: true });
    assert.match(sent.at(-1)!, /I'm checking the email/);
    await updateOwner('errand:9', '📞 Book a cleaning: still on it. Next call at 3 PM.', { send });
    assert.equal(sent.at(-1), '📞 Book a cleaning: still on it. Next call at 3 PM.');
  });
  await check('wired: browser runs beat; "Still on it" needs a beat; the owner\'s answer that restarts a job beats', () => {
    const wb = readFileSync('src/web-booking.ts', 'utf8');
    assert.match(wb, /const pulse = setInterval\(\(\) => beat\(\.\.\.refs\), 5_000\);/);
    assert.match(wb, /stopBeat\(\.\.\.refs\);/);
    assert.match(wb, /refs: \[`action:\$\{actionId\}`\]/);
    assert.match(readFileSync('src/web-task.ts', 'utf8'), /refs: \[`action:\$\{actionId\}`, `job:\$\{jobId\}`\]/);
    const jobs = readFileSync('src/jobs.ts', 'utf8');
    assert.match(jobs, /if \(!workRefs\(`job:\$\{j\.id\}`\)\.some\(\(r\) => isLive\(r, now\)\)\) continue;/);
    assert.match(jobs, /if \(resume\) beat\(`job:\$\{id\}`, job\.ref\);/);
  });
  console.log(`\nProof before promises tests passed: ${passed} checks.`);
} finally { rmSync(root, { recursive: true, force: true }); }
process.exit(0);
