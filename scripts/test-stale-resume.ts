// No stale resume (src/lib/stale-resume.ts): after a restart, nothing older than 24 hours resumes on its own. Old and
// still wanted → ONE job waiting on the owner ("Resume this? …, from <day>. Reply resume or stop."), no restart; old
// with a closed item → cancelled; fresh → it goes. Stop is the default after 24 hours. Nothing here sends, calls or
// opens a browser; no model calls.
//   npm run test:stale-resume
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-stale-resume-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 't.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
process.env.ASSISTANT_TIMEZONE = 'America/New_York';
for (const k of ['PHONE_PUBLIC_URL', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_NUMBER', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) process.env[k] = '';
process.env.ERRANDS_ENABLED = 'false';
process.env.USER_OWNER = '+12025550100';
delete process.env.ITEMS_ENABLED;
delete process.env.STALE_RESUME_HOURS;

const { default: db } = await import('../src/db.js');
const { applyCommand } = await import('../src/items/apply.js');
const { ensureItems } = await import('../src/items/store.js');
const sr = await import('../src/lib/stale-resume.js');
const wt = await import('../src/web-task.js');
const errands = await import('../src/errands.js');
const fu = await import('../src/followups.js');
const jobs = await import('../src/jobs.js');
const { CLOSED_NOTE } = await import('../src/items/actor-guard.js');
ensureItems();
errands.setErrandNotifier(async () => { /* nothing is texted */ });

const logs: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => { const s = a.map(String).join(' '); if (s.startsWith('[stale-resume]')) logs.push(s); else if (!/^\[(actor-guard|items|errands)\]/.test(s)) realLog(...a); };

let passed = 0;
const ok = async (name: string, f: () => Promise<void> | void) => { logs.length = 0; await f(); passed++; realLog(`PASS  ${name}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.parse('2026-11-26T15:00:00Z');
const sqlAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
const ask = (path: string, id: number) => db.prepare("SELECT * FROM jobs WHERE kind = 'stale_resume' AND ref = ? ORDER BY id DESC LIMIT 1").get(`stale:${path}:${id}`) as { id: number; status: string; title: string; ask: string; outcome: string | null } | undefined;
const asks = () => (db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'stale_resume'").get() as { n: number }).n;
const actionRow = (id: number) => (db.prepare('SELECT status, error FROM actions WHERE id = ?').get(id) as { status: string; error: string | null });
let n = 0;
/** An item the owner closed, with its row left open (what the guard is for). */
const closeItem = (ref: string) => {
  const r = applyCommand({ type: 'create', key: `sr:${++n}`, kind: 'task', title: `Item ${n}`, state: 'needs_you', owner: 'owner', legacyRef: ref, origin: ref, by: 'owner', reason: 'test', source: 'test', sourceKey: `c${n}` });
  applyCommand({ type: 'set_state', item: r.item!, to: 'dropped', by: 'owner', reason: 'dropped', source: 'test', sourceKey: `s${n}`, viaClose: true });
};

try {
  // ── Website jobs (resumeWebTasks) ──────────────────────────────────────────
  const started: number[] = [];
  wt.setWebTaskResumeRunner(async (id) => { started.push(id); });
  const webAction = (task: string, hoursAgo: number) => Number(db.prepare(`INSERT INTO actions (kind, tool_name, summary, payload_json, status, created_by_group, proposed_at, confirmed_at)
    VALUES ('web_task', 'web_task', ?, ?, 'executing', 'admin', ?, ?)`).run(task, JSON.stringify({ task, site: 'https://streamly.test/' }), sqlAgo(hoursAgo), sqlAgo(hoursAgo)).lastInsertRowid);
  const clearWeb = () => { db.prepare("UPDATE actions SET status = 'done' WHERE kind = 'web_task' AND status = 'executing'").run(); started.length = 0; };

  await ok('web task: old and still wanted → one ask, no restart; a second boot raises no second ask', () => {
    const id = webAction('Cancel the second phone line', 9 * 24);
    assert.equal(wt.resumeWebTasks(NOW), 0);
    assert.deepEqual(started, []);
    const a = ask('web_task', id)!;
    assert.equal(a.status, 'waiting_on_you');
    assert.equal(a.title, 'Resume this? Cancel the second phone line');
    assert.equal(a.ask, 'Resume this? Cancel the second phone line, from Nov 17. Reply resume or stop.');
    assert.equal(actionRow(id).status, 'executing', 'parked, not cancelled');
    assert.equal(logs.filter((l) => l.startsWith('[stale-resume] parked')).length, 1, 'one log line');
    assert.equal(wt.resumeWebTasks(NOW + 60_000), 0);
    assert.equal(asks(), 1);
    db.prepare("UPDATE jobs SET status = 'stopped' WHERE id = ?").run(a.id);
    clearWeb();
  });

  await ok('the ask is text: it shows waiting on the owner in "what are you working on?" and the waiting block', () => {
    const id = webAction('Export the photo library', 3 * 24);
    wt.resumeWebTasks(NOW);
    const a = ask('web_task', id)!;
    db.prepare("UPDATE jobs SET updated_at = datetime('now') WHERE id = ?").run(a.id);
    const listed = jobs.openItems().find((i) => i.key === `job:${a.id}`)!;
    assert.equal(listed.status, 'waiting_on_you');
    assert.match(jobs.describeOpenItems(), /Waiting on you\n- Resume this\? Export the photo library .*Reply resume or stop\./);
    assert.match(jobs.waitingBlock(), /Resume this\? Export the photo library/);
    db.prepare("UPDATE jobs SET status = 'stopped' WHERE id = ?").run(a.id);
    clearWeb();
  });

  await ok('ask copy: sentence case, no em dashes, no exclamation marks, the day in the owner\'s zone', () => {
    const w = sr.askWords({ what: 'call the dentist — again!', startedAt: Date.parse('2026-11-23T03:00:00Z'), lastAt: NOW - 2 * 86_400_000 });
    assert.equal(w.title, 'Resume this? Call the dentist, again');
    assert.equal(w.ask, 'Resume this? Call the dentist, again, from Nov 22. Reply resume or stop.');
    for (const t of [w.title, w.ask]) assert.ok(!/[—–!]/.test(t), t);
  });

  await ok('web task: old with a closed item → cancelled with the guard note, no ask', () => {
    const id = webAction('Raise the storage limit', 8 * 24);
    closeItem(`action:${id}`);
    const before = asks();
    assert.equal(wt.resumeWebTasks(NOW), 0);
    assert.deepEqual(started, []);
    assert.equal(actionRow(id).status, 'cancelled');
    assert.equal(actionRow(id).error, CLOSED_NOTE);
    assert.equal(asks(), before);
    assert.equal(logs.filter((l) => l.startsWith('[stale-resume] cancelled')).length, 1);
    clearWeb();
  });

  await ok('web task: fresh → it resumes as before', () => {
    const id = webAction('Check the order status', 3);
    assert.equal(wt.resumeWebTasks(NOW), 1);
    assert.deepEqual(started, [id]);
    assert.equal(ask('web_task', id), undefined);
    clearWeb();
  });

  await ok('web task: fresh with a closed item → still stopped by the actor guard', () => {
    const id = webAction('Renew the parking permit', 2);
    closeItem(`action:${id}`);
    assert.equal(wt.resumeWebTasks(NOW), 0);
    assert.equal(actionRow(id).status, 'cancelled');
    clearWeb();
  });

  await ok('web task: "resume" through answer_job restarts it through the same path, and the next boot leaves it be', async () => {
    const id = webAction('Find the cheaper phone plan', 5 * 24);
    wt.resumeWebTasks(NOW);
    const said = await jobs.answerItem('cheaper phone plan', 'resume');
    assert.match(said, /^Resuming: Find the cheaper phone plan/);
    await sleep(300);
    assert.deepEqual(started, [id]);
    assert.equal(ask('web_task', id)!.status, 'done');
    assert.equal(actionRow(id).status, 'executing');
    started.length = 0;
    assert.equal(wt.resumeWebTasks(Date.now() + 60_000), 1, "the owner's resume counts as progress");
    clearWeb();
  });

  await ok('web task: "stop" cancels it; an unclear answer asks again', async () => {
    const id = webAction('Book the car service', 4 * 24);
    wt.resumeWebTasks(NOW);
    assert.match(await jobs.answerItem('car service', 'hmm maybe'), /resume .* or stop it\?/);
    assert.equal(ask('web_task', id)!.status, 'waiting_on_you');
    await jobs.answerItem('car service', 'stop');
    await sleep(300);
    assert.deepEqual(started, []);
    assert.equal(actionRow(id).status, 'cancelled');
    assert.equal(actionRow(id).error, sr.STOPPED_NOTE);
    assert.equal(ask('web_task', id)!.status, 'stopped');
    clearWeb();
  });

  await ok('stop_job on the ask is a stop too, and the next boot cancels instead of asking again', async () => {
    const id = webAction('Change the billing address', 4 * 24);
    wt.resumeWebTasks(NOW);
    const a = ask('web_task', id)!;
    // Closed some other way (a clear on the list): no answer, so the work is not resumed.
    db.prepare("UPDATE jobs SET status = 'stopped' WHERE id = ?").run(a.id);
    const before = asks();
    assert.equal(wt.resumeWebTasks(NOW + 60_000), 0);
    assert.equal(asks(), before, 'no second ask');
    assert.equal(ask('web_task', id)!.id, a.id);
    assert.equal(actionRow(id).status, 'cancelled');
    const id2 = webAction('Update the delivery notes', 4 * 24);
    wt.resumeWebTasks(NOW);
    assert.match(await jobs.stopItem('delivery notes'), /^Stopped: Update the delivery notes\. Nothing more will happen there\./);
    assert.equal(actionRow(id2).status, 'cancelled');
    clearWeb();
  });

  await ok('Stop is the default: no answer in 24 hours stops the work and closes the ask', async () => {
    const id = webAction('Update the autopay', 6 * 24);
    wt.resumeWebTasks(NOW);
    const a = ask('web_task', id)!;
    assert.deepEqual(await sr.expireStaleAsks(NOW + 23 * 3_600_000), [], 'not before a day');
    assert.equal(ask('web_task', id)!.status, 'waiting_on_you');
    logs.length = 0;
    assert.deepEqual(await sr.expireStaleAsks(NOW + 24 * 3_600_000 + 1), [a.id]);
    assert.equal(ask('web_task', id)!.status, 'stopped');
    assert.equal(actionRow(id).status, 'cancelled');
    assert.equal(actionRow(id).error, sr.NO_ANSWER_NOTE);
    assert.equal(logs.filter((l) => l.startsWith('[stale-resume] expired')).length, 1, 'one log line');
    clearWeb();
  });

  // ── Errands (the runner's due calls) ───────────────────────────────────────
  const errand = (goal: string, hoursAgo: number) => {
    const env = { goal, deadline: null, targets: [{ name: 'Example Dental', phone: '+12025552101' }], share: '', window: '', max_calls: 2, notes: [] };
    return Number(db.prepare('INSERT INTO errands (goal, status, envelope_json, next_check_at, created_at, updated_at) VALUES (?, \'active\', ?, ?, ?, ?)')
      .run(goal, JSON.stringify(env), sqlAgo(hoursAgo), sqlAgo(hoursAgo), sqlAgo(hoursAgo)).lastInsertRowid);
  };
  const errandRow = (id: number) => db.prepare('SELECT * FROM errands WHERE id = ?').get(id) as import('../src/db.js').ErrandRow;

  await ok('errand: old and still wanted → the ask, no call; its line says so', () => {
    const id = errand('book a cleaning', 7 * 24);
    assert.equal(sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW), 'parked');
    const a = ask('errand', id)!;
    assert.equal(a.title, 'Resume this? Book a cleaning');
    assert.equal(errandRow(id).status, 'active');
    assert.equal(errandRow(id).calls_made, 0);
    assert.match(errands.errandStatusLine(errandRow(id)), /stopped after a restart/);
  });

  await ok('errand: old with a closed item → cancelled with the note', () => {
    const id = errand('ask about the refund', 5 * 24);
    closeItem(`errand:${id}`);
    assert.equal(sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW), 'cancelled');
    assert.equal(errandRow(id).status, 'cancelled');
    assert.equal(errandRow(id).outcome, CLOSED_NOTE);
  });

  await ok('errand: a call planned for now on an old errand is on schedule (fresh)', () => {
    const id = errand('confirm the delivery window', 3 * 24);
    db.prepare('UPDATE errands SET next_check_at = ? WHERE id = ?').run(sqlAgo(0.1), id);
    assert.equal(sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW), 'go');
  });

  await ok('errand: resume puts the call back on now; stop cancels', async () => {
    const id = errand('reschedule the plumber', 4 * 24);
    sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW);
    await sr.resumeAsk(ask('errand', id)!.id);
    assert.equal(ask('errand', id)!.status, 'done');
    assert.ok(Date.parse(`${errandRow(id).next_check_at!.replace(' ', 'T')}Z`) > Date.now() - 60_000);
    const id2 = errand('call the landlord', 4 * 24);
    sr.gateResume(errands.staleErrandWork(errandRow(id2)), NOW);
    await sr.stopAsk(ask('errand', id2)!.id);
    assert.equal(errandRow(id2).status, 'cancelled');
    assert.equal(errandRow(id2).outcome, sr.STOPPED_NOTE);
  });

  // ── Email threads (followupTick) ───────────────────────────────────────────
  await ok('email thread: one due after days away asks instead of checking and emailing', async () => {
    let ran = 0;
    fu.setFollowupDeps({ runCheck: async () => { ran++; return '{"status":"none"}'; }, sendEmail: async () => {}, notify: async () => {}, ambient: () => {}, now: () => NOW });
    const id = await fu.startEmailThread({ goal: 'get a refund', to: 'help@shop.test', subject: 'Refund', body: 'Hi', share: '' });
    db.prepare('UPDATE jobs SET next_check_at = ?, updated_at = ?, created_at = ? WHERE id = ?').run(new Date(NOW - 3 * 86_400_000).toISOString(), sqlAgo(3 * 24), sqlAgo(4 * 24), id);
    await fu.followupTick();
    assert.equal(ran, 0, 'no check, no model call');
    assert.equal(ask('email_thread', id)!.title, 'Resume this? Get a refund');
    await sr.stopAsk(ask('email_thread', id)!.id);
    assert.equal(db.prepare('SELECT status FROM jobs WHERE id = ?').pluck().get(id), 'stopped');
    fu.setFollowupDeps(null);
  });

  // ── The switches ───────────────────────────────────────────────────────────
  await ok('STALE_RESUME_HOURS=0 and ITEMS_ENABLED=false: everything goes, as before', () => {
    const id = errand('order the printer ink', 9 * 24);
    process.env.STALE_RESUME_HOURS = '0';
    try { assert.equal(sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW), 'go'); } finally { delete process.env.STALE_RESUME_HOURS; }
    process.env.ITEMS_ENABLED = 'false';
    try { assert.equal(sr.gateResume(errands.staleErrandWork(errandRow(id)), NOW), 'go'); } finally { delete process.env.ITEMS_ENABLED; }
    assert.equal(ask('errand', id), undefined);
  });

  await ok('every path names the shared rule', async () => {
    const fs = await import('node:fs');
    for (const f of ['src/web-task.ts', 'src/errands.ts', 'src/followups.ts']) assert.match(fs.readFileSync(f, 'utf8'), /gateResume\(/, f);
  });

  realLog(`\n${passed} passed`);
} finally {
  console.log = realLog;
  rmSync(tempRoot, { recursive: true, force: true });
}
process.exit(0);
