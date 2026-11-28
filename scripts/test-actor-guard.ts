// The actor guard (src/items/actor-guard.ts): an item the owner closed, with its old row still open, stops the actor
// at the moment it would act (no side effect, one actor_stop event, one log line); an open item or no item lets it
// act. Isolated DB; every side effect is faked: the phone is unconfigured (no dial can ring), the email sender and the
// notifier are stubs, the web task stops before any browser. Nothing sends, no model calls.
//   npm run test:actor-guard
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-actor-guard-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'no-profile.json');
for (const k of ['PHONE_PUBLIC_URL', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_NUMBER', 'OPENAI_WEBHOOK_SECRET', 'OPENAI_PROJECT_ID', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) process.env[k] = '';
process.env.ACTIONS_ENABLED = 'true';
process.env.USER_OWNER = '+12025550100';
delete process.env.ACTOR_GUARD;
delete process.env.ITEMS_ENABLED;

const { default: db, ...d } = await import('../src/db.js');
const phone = await import('../src/phone.js');
const errands = await import('../src/errands.js');
const fu = await import('../src/followups.js');
const wt = await import('../src/web-task.js');
const jobs = await import('../src/jobs.js');
const { actionTools } = await import('../src/tools/actions.js');
const { applyCommand } = await import('../src/items/apply.js');
const { stillWanted, withTasks, CLOSED_NOTE } = await import('../src/items/actor-guard.js');

assert.equal(phone.isPhoneConfigured(), false, 'phone must be unconfigured in tests');
errands.setErrandNotifier(async () => {});

// The guard's one log line, caught.
const logs: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => { const s = a.map(String).join(' '); if (s.startsWith('[actor-guard]')) logs.push(s); else if (!/^\[(errands|items|jobs)\]/.test(s)) realLog(...a); };

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) { logs.length = 0; await fn(); passed++; realLog(`PASS  ${name}`); }
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

let n = 0;
/**
 * An item for `ref`, closed by the owner to `state` without its row following (the row stays open: the case the guard
 * is for), unless it stays open. evidenceOnly: the ref is evidence of another item, not its own row.
 */
function item(ref: string, state: 'done' | 'dropped' | 'dismissed' | 'open', o: { evidenceOnly?: boolean } = {}): string {
  n++;
  const r = applyCommand({ type: 'create', key: `test:${n}`, kind: 'task', title: `item ${n}`, state: 'needs_you', owner: 'owner', legacyRef: o.evidenceOnly ? `task:99${n}` : ref, origin: ref, by: 'owner', reason: 'test', source: 'test', sourceKey: `c${n}` });
  assert.ok(r.item, r.why);
  if (state !== 'open') assert.ok(applyCommand({ type: 'set_state', item: r.item!, to: state, by: 'owner', reason: 'the owner closed it', source: 'test', sourceKey: `s${n}`, viaClose: true }).changed);
  return r.item!;
}
const stops = (id: string) => db.prepare("SELECT * FROM item_events WHERE item_id = ? AND type = 'actor_stop'").all(id) as Array<{ by: string; source: string; data: string }>;
function stoppedOnce(id: string, actor: string) {
  const ev = stops(id);
  assert.equal(ev.length, 1, 'one actor_stop event');
  assert.equal(ev[0].by, 'rule');
  assert.equal(ev[0].source, 'actor-guard');
  assert.equal(JSON.parse(ev[0].data).actor, actor);
  assert.equal(logs.length, 1, 'one log line');
  assert.match(logs[0], new RegExp(`^\\[actor-guard\\] stopped ${actor}: .+ \\(item ${id} is (done|dropped|dismissed)\\)$`));
}
function noStop(id?: string) {
  if (id) assert.equal(stops(id).length, 0);
  assert.equal(logs.length, 0);
}

try {
  // ── 1. Errand call ─────────────────────────────────────────────────────────
  let shop = 0; // a new number each time: two dials a day to one business is the cap
  const errand = () => {
    const p = errands.prepareErrand({ goal: 'Book an oil change', targets: [{ name: 'Example Lube', phone: `(202) 555-21${String(10 + (++shop)).slice(-2)}` }], share: 'Name: Alex Rivera', reply_mode: true });
    if ('error' in p) throw new Error(p.error);
    return d.createErrand({ action_id: null, goal: 'Book an oil change', deadline: null, envelope_json: JSON.stringify({ ...p.payload, reply_mode: true }) });
  };
  const dialed = (id: number) => d.getErrandEvents(id, 50).some((e) => e.type === 'dialing');
  await check('errand call: an item the owner dropped stops the dial; the errand is cancelled with a note', async () => {
    const id = errand();
    const it = item(`errand:${id}`, 'dropped');
    await errands.processErrand(id);
    assert.equal(dialed(id), false, 'no dial');
    const row = d.getErrand(id)!;
    assert.equal(row.status, 'cancelled');
    assert.equal(row.outcome, CLOSED_NOTE);
    stoppedOnce(it, 'errand');
  });
  await check('errand call: the item it is evidence of, closed, stops it too', async () => {
    const id = errand();
    const it = item(`errand:${id}`, 'done', { evidenceOnly: true });
    await errands.processErrand(id);
    assert.equal(dialed(id), false);
    stoppedOnce(it, 'errand');
  });
  await check('errand call: an open item, or none, dials (the fake phone fails it, nothing rings)', async () => {
    const a = errand(); const it = item(`errand:${a}`, 'open');
    await errands.processErrand(a);
    assert.equal(dialed(a), true);
    const b = errand();
    await errands.processErrand(b);
    assert.equal(dialed(b), true);
    noStop(it);
  });

  // ── 2. Follow-up email ─────────────────────────────────────────────────────
  const sent: string[] = [];
  let checks: string[] = [];
  let ran = 0;
  let now = Date.parse('2026-11-23T15:00:00Z');
  fu.setFollowupDeps({
    runCheck: async () => { ran++; return checks.shift() ?? '{"status":"none"}'; },
    sendEmail: async (e) => { sent.push(e.to); },
    notify: async () => {}, ambient: () => {}, now: () => now,
  });
  const thread = async (to: string) => { const id = await fu.startEmailThread({ goal: 'get a refund', to, subject: 'Refund', body: 'Hi', share: '' }); d.patchJob(id, { next_check_at: new Date(now - 60_000).toISOString() }); return id; };
  await check('follow-up: an item the owner dismissed stops the check and the reply; the job is stopped', async () => {
    const id = await thread('a@shop.test'); sent.length = 0; ran = 0;
    const it = item(`job:${id}`, 'dismissed');
    checks = ['{"status":"reply","summary":"they asked for the order","reply_body":"It is 123."}'];
    await fu.followupTick();
    assert.deepEqual(sent, [], 'no email');
    assert.equal(ran, 0, 'no check (no model call)');
    assert.equal(d.getJob(id)!.status, 'stopped');
    assert.equal(d.getJob(id)!.outcome, CLOSED_NOTE);
    stoppedOnce(it, 'followup');
  });
  await check('follow-up: the 3-day follow-up stops too (item found through evidence)', async () => {
    const id = await thread('b@shop.test'); sent.length = 0;
    const it = item(`job:${id}`, 'done', { evidenceOnly: true });
    now += 5 * 86_400_000;
    d.patchJob(id, { next_check_at: new Date(now - 60_000).toISOString() });
    checks = ['{"status":"none","followup_body":"Any news?"}'];
    await fu.followupTick();
    assert.deepEqual(sent, []);
    stoppedOnce(it, 'followup');
  });
  await check('follow-up: an open item sends', async () => {
    const id = await thread('c@shop.test'); sent.length = 0;
    const it = item(`job:${id}`, 'open');
    checks = ['{"status":"reply","summary":"asked","reply_body":"It is 123."}'];
    await fu.followupTick();
    assert.deepEqual(sent, ['c@shop.test']);
    noStop(it);
  });

  // ── 3. Website job ─────────────────────────────────────────────────────────
  await check('web task: an item the owner dropped stops it before the browser; its action is cancelled with the note', async () => {
    const id = d.proposeAction({ kind: 'web_task', tool_name: 'web_task', summary: 'Cancel the Streamly trial', payload_json: JSON.stringify({ task: 'Cancel the Streamly trial', site: 'https://streamly.test/' }), created_by_group: 'admin' } as never);
    d.confirmAction(id); d.markActionExecuting(id);
    const it = item(`action:${id}`, 'dropped');
    const out = await wt.runWebTask(id, { task: 'Cancel the Streamly trial', site: 'https://streamly.test/' } as never);
    assert.equal(out.status, 'failed');
    assert.equal(out.summary, CLOSED_NOTE);
    assert.equal(d.getAction(id)!.status, 'cancelled');
    assert.equal(d.getAction(id)!.error, CLOSED_NOTE);
    stoppedOnce(it, 'web-task');
  });

  // ── 4. Job resumes ─────────────────────────────────────────────────────────
  const resumed: number[] = [];
  jobs.registerJobKind('test_kind', { resume: (j) => { resumed.push(j.id); } });
  await check('job resume: the take-over Done on a job whose item the owner closed does not resume it; the job stops', async () => {
    const id = jobs.openJob('test_kind', 'Renew the parking permit', undefined, { status: 'waiting_on_you' });
    const it = item(`job:${id}`, 'dropped');
    assert.equal(jobs.resumeJobById(id, 'done'), true);
    await settle(300);
    assert.deepEqual(resumed, []);
    assert.equal(d.getJob(id)!.status, 'stopped');
    assert.equal(d.getJob(id)!.outcome, CLOSED_NOTE);
    stoppedOnce(it, 'job');
  });
  await check('job resume: an open item resumes (an undo of a stop too)', async () => {
    const id = jobs.openJob('test_kind', 'Order printer paper', undefined, { status: 'waiting_on_you' });
    item(`job:${id}`, 'open');
    jobs.resumeJobById(id, 'done');
    jobs.resumeJobKind(id);
    await settle(300);
    assert.deepEqual(resumed, [id, id]);
    noStop();
  });

  // ── 5. A confirmed proposal ────────────────────────────────────────────────
  await check('confirm_action: a proposal whose item the owner closed does not run on a late "go"', async () => {
    const id = d.proposeAction({ kind: 'message', tool_name: 'send_email', summary: 'Email the landlord about the leak', payload_json: JSON.stringify({ to: 'landlord@example.test', subject: 'Leak', body: 'Hi' }), created_by_group: 'admin' } as never);
    const it = item(`action:${id}`, 'dismissed');
    const confirm = actionTools.find((t) => t.definition.name === 'confirm_action')!;
    const said = String(await confirm.handler({ id }, undefined as never));
    assert.match(said, /was closed on the owner's list/);
    assert.equal(d.getAction(id)!.status, 'cancelled');
    stoppedOnce(it, 'action');
  });

  // ── The switches and the failure mode ──────────────────────────────────────
  await check('ACTOR_GUARD=off: a closed item no longer stops anything', async () => {
    process.env.ACTOR_GUARD = 'off';
    try {
      const id = errand(); const it = item(`errand:${id}`, 'dropped');
      await errands.processErrand(id);
      assert.equal(dialed(id), true);
      assert.equal(stillWanted([`errand:${id}`], 'test', 'x').go, true);
      noStop(it);
    } finally { delete process.env.ACTOR_GUARD; }
  });
  await check('ITEMS_ENABLED=false: the guard is off with the list', () => {
    process.env.ITEMS_ENABLED = 'false';
    try {
      const it = item('job:55400', 'dropped');
      assert.deepEqual(stillWanted(['job:55400'], 'test', 'x'), { go: true, why: 'guard off' });
      noStop(it);
    } finally { delete process.env.ITEMS_ENABLED; }
  });
  await check('an error inside the guard lets it act (never breaks sending), and it says why', async () => {
    const id = errand(); const it = item(`errand:${id}`, 'dropped');
    const errs: string[] = [];
    const realErr = console.error;
    console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')); };
    db.exec('ALTER TABLE items RENAME TO items_broken');
    try {
      assert.deepEqual(stillWanted([`errand:${id}`], 'test', 'x'), { go: true, why: 'guard error' });
    } finally { db.exec('ALTER TABLE items_broken RENAME TO items'); console.error = realErr; }
    assert.ok(errs.some((e) => e.startsWith('[actor-guard] check failed')));
    noStop(it);
  });
  await check('the guard alone: first ref with an item decides; each stop is its own event; only the owner\'s close stops; a job\'s task counts', () => {
    const it = item('job:55501', 'dismissed');
    assert.equal(stillWanted(['job:55500', 'job:55501'], 'test', 'one').go, false);
    assert.equal(stillWanted(['job:55501'], 'test', 'two').go, false);
    assert.equal(stops(it).length, 2);
    const open = item('job:55502', 'open');
    assert.deepEqual(stillWanted(['job:55502', 'job:55501'], 'test', 'three'), { go: true, item: open });
    assert.deepEqual(stillWanted([], 'test', 'none'), { go: true });
    // Closed only because its own row finished (a proposal marked done when its runner took over): not a stop.
    const r = applyCommand({ type: 'create', key: 'test:own-row', kind: 'errand', title: 'Run the export', state: 'working', owner: 'assistant', legacyRef: 'action:55503', origin: 'action:55503', by: 'assistant', reason: 'test', source: 'test', sourceKey: 'own-row' });
    applyCommand({ type: 'set_state', item: r.item!, to: 'done', by: 'rule', reason: 'its action is done', source: 'action-row', sourceKey: 'own-row-done', follows: true, viaClose: true });
    assert.deepEqual(stillWanted(['action:55503'], 'test', 'four'), { go: true, item: r.item, why: 'closed by its own work' });
    assert.equal(stops(r.item!).length, 0);
    const task = d.createTask({ title: 'Get a quote for the gutters', group_id: 'admin', assignee: 'owner' });
    const job = d.insertJob({ title: 'Find two gutter companies', kind: 'watch', ref: `task:${task}`, status: 'watching' });
    assert.deepEqual(withTasks([`job:${job}`]), [`job:${job}`, `task:${task}`]);
  });

  realLog(`\n${passed} passed`);
} finally {
  console.log = realLog;
  rmSync(tempRoot, { recursive: true, force: true });
}
process.exit(0);
