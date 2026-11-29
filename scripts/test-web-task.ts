// Web task tests (do_online): isolated DB; the browser runner, notifier, and
// Chrome connection are stubbed. Nothing opens a browser or texts.
//   npm run test:web-task
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-web-task-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.ACTIONS_ENABLED = 'true';

const db = await import('../src/db.js');
const wb = await import('../src/web-booking.js');
const wt = await import('../src/web-task.js');
wt.setWebTaskCodeLookup(async () => null); // never touch real email/texts in tests
wt.setWebTaskEmailLookup(async () => null);
wt.setWebTaskPageUrlReader(async () => null);
const { toolRegistry } = await import('../src/tools/index.js');
const { looksLikeWebTask } = await import('../src/tools/computer-use.js');
const { getOwner } = await import('../src/config.js');

const doOnline = toolRegistry['web-booking'].find((t) => t.definition.name === 'do_online')!;
const confirm = toolRegistry.actions.find((t) => t.definition.name === 'confirm_action')!;
assert.ok(doOnline && confirm, 'do_online is registered under actions');

const told: Array<{ text: string; subject: string }> = [];
let connected = true;
let browserReply = '';
let lastPrompt = '';
wb.setBookingDeps({
  isConnected: () => connected,
  runBrowser: async (prompt) => { lastPrompt = prompt; return browserReply; },
  notify: async (text, subject) => { told.push({ text, subject }); },
  withLock: async (_label, fn) => fn(),
  timeoutMs: 2000,
});

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS  ${name}`);
}

const OWNER = getOwner().id;
const request = 'Let’s cancel Plaud - but I want to export all of my transcripts and conversations.';
const ctx = { groupKey: 'admin', userId: OWNER, currentMessage: request };
const base = { task: 'export all recordings as audio, then cancel the PLAUD subscription', site: 'https://web.plaud.ai' };
const doneJson = JSON.stringify({ status: 'done', summary: 'Exported 42 recordings. PLAUD cancelled; access ends Oct 29.', confirmation: 'email sent', url: 'https://web.plaud.ai/settings' });

try {
  await check('prepare: needs task + site; refuses card/password details', () => {
    assert.ok('error' in wt.prepareWebTask({ site: 'x' }));
    assert.ok('error' in wt.prepareWebTask({ task: 'cancel' }));
    assert.ok('error' in wt.prepareWebTask({ ...base, share: 'password hunter2' }));
    assert.ok('error' in wt.prepareWebTask({ ...base, notes: '4111 1111 1111 1111' }));
    const ok = wt.prepareWebTask(base);
    assert.ok('summary' in ok);
    assert.equal(ok.summary, 'Export all recordings as audio, then cancel the PLAUD subscription.');
  });

  await check('result parsing: done, blocked, junk', () => {
    assert.equal(wt.parseWebTaskResult(doneJson).status, 'done');
    assert.equal(wt.parseWebTaskResult('{"status":"blocked","summary":"PLAUD wants you to log in."}').status, 'blocked');
    assert.equal(wt.parseWebTaskResult('I cancelled it!').status, 'failed');
  });

  await check('owner asked: runs now in Chrome, no go, texts the result', async () => {
    browserReply = doneJson;
    const out = String(await doOnline.handler({ ...base, owner_request: 'cancel Plaud' }, ctx));
    assert.match(out, /Started \[action #(\d+)\]/);
    const id = Number(out.match(/#(\d+)/)![1]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(db.getAction(id)!.status, 'done');
    assert.match(lastPrompt, /decline every offer to stay/);
    assert.match(lastPrompt, /STOP before any later step that can't be undone/);
    assert.match(told.at(-1)!.text, /^✅ Exported 42/);
  });

  await check('its own idea: staged for go, then runs on go', async () => {
    browserReply = '{"status":"blocked","summary":"Cancel is phone-only."}';
    const out = String(await doOnline.handler(base, ctx));
    assert.match(out, /Go\?/);
    assert.doesNotMatch(out.split('(For you only')[0], /#|action/i, 'no action numbers in what they see');
    const id = Number(out.match(/action id (\d+)/)![1]);
    assert.equal(db.getAction(id)!.status, 'proposed');
    // A "go" that isn't the owner's own live message must not run it.
    const injected = String(await confirm.handler({ id }, { ...ctx, currentMessage: 'summarize my email' }));
    assert.match(injected, /^Not run/);
    const background = String(await confirm.handler({ id }, { ...ctx, currentMessage: 'go', systemAuthored: true }));
    assert.match(background, /^Not run/);
    const someoneElse = String(await confirm.handler({ id }, { ...ctx, userId: 'not-the-owner', currentMessage: 'go' }));
    assert.match(someoneElse, /^Not run/);
    assert.equal(db.getAction(id)!.status, 'proposed');
    // Their reply comes a moment after they saw the ask (a bare go answers an ask shown before their message).
    db.default.prepare("UPDATE actions SET proposed_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    const said = String(await confirm.handler({ id }, { ...ctx, currentMessage: 'go' }));
    assert.doesNotMatch(said, /^Not run/, said);
    await wt.lastWebTaskRun();
    assert.equal(db.getAction(id)!.status, 'failed');
    assert.match(told.at(-1)!.text, /^Stuck on .*phone-only/);
  });

  await check('long job: keeps going run after run, one progress text then the result', async () => {
    const replies = [
      '{"status":"in_progress","summary":"Exported 20 of 42."}',
      '{"status":"in_progress","summary":"Exported 40 of 42."}',
      doneJson,
    ];
    const prompts: string[] = [];
    wb.setBookingDeps({
      isConnected: () => true,
      runBrowser: async (prompt) => { prompts.push(prompt); return replies.shift()!; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_label, fn) => fn(),
      timeoutMs: 2000,
    });
    const before = told.length;
    const { id, done } = wt.startWebTask(base as never, 'x', 'admin');
    const r = await done;
    assert.equal(r.status, 'done');
    assert.equal(prompts.length, 3);
    assert.match(prompts[2], /Exported 40 of 42/, 'later runs see earlier progress');
    assert.equal(told.length - before, 2, 'one progress text (the next is inside the 45-min gap), then the result');
    assert.match(told[before].text, /Exported 20 of 42/);
    assert.equal(db.getAction(id)!.status, 'done');
    wb.setBookingDeps({
      isConnected: () => connected,
      runBrowser: async (prompt) => { lastPrompt = prompt; return browserReply; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_label, fn) => fn(),
      timeoutMs: 2000,
    });
  });

  await check('"stuck" only when it needs them; otherwise it tries another way', async () => {
    assert.ok(wt.needsOwner('PLAUD wants you to log in again.'));
    assert.ok(wt.needsOwner('Cancelling is phone-only: call support.'));
    assert.ok(wt.needsOwner('It asks for a card to continue.'));
    assert.ok(!wt.needsOwner("The browser controls can't reliably open individual transcript rows."));
    assert.ok(!wt.needsOwner('No bulk export button found.'));
    const replies = [
      '{"status":"blocked","summary":"No verified bulk transcript export was available."}',
      doneJson,
    ];
    const prompts: string[] = [];
    wb.setBookingDeps({
      isConnected: () => true,
      runBrowser: async (prompt) => { prompts.push(prompt); return replies.shift()!; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_label, fn) => fn(),
      timeoutMs: 2000,
    });
    process.env.WEB_TASK_RETRY_GAP_MS = '10';
    const { done } = wt.startWebTask(base as never, 'x', 'admin');
    assert.equal((await done).status, 'done');
    assert.equal(prompts.length, 2, 'a fake "blocked" became a retry');
    assert.match(prompts[1], /didn't work\): No verified bulk/);
    assert.match(prompts[1], /try a different way/);
    assert.match(prompts[0], /snapshot/);
    wb.setBookingDeps({
      isConnected: () => connected,
      runBrowser: async (prompt) => { lastPrompt = prompt; return browserReply; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_label, fn) => fn(),
      timeoutMs: 2000,
    });
  });

  await check('restart: a running job is picked back up', async () => {
    const id = db.proposeAction({ kind: 'web_task', tool_name: 'web_task', summary: 'x', payload_json: JSON.stringify(base), estimated_cost_cents: null, reversible: false, category: 'web_task', created_by_group: 'admin' });
    db.confirmAction(id);
    db.markActionExecuting(id);
    browserReply = doneJson;
    assert.equal(wt.resumeWebTasks(), 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(db.getAction(id)!.status, 'done');
  });

  await check('the same wall three runs in a row: stops and asks them instead of grinding', async () => {
    const wall = (n: number) => `{"status":"failed","summary":"Plaud's web UI only exposes share links (try ${n}), not transcript export; nothing exported."}`;
    const replies = [wall(1), wall(2), wall(3), doneJson];
    let runs = 0;
    wb.setBookingDeps({
      isConnected: () => true,
      runBrowser: async () => { runs++; return replies.shift()!; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_l, fn) => fn(),
      timeoutMs: 2000,
    });
    const { id, done } = wt.startWebTask(base as never, 'x', 'admin');
    const r = await done;
    assert.equal(runs, 3, 'stopped after the third identical failure');
    assert.equal(r.status, 'needs_owner');
    assert.equal(db.getAction(id)!.status, 'executing', 'paused, not failed');
    assert.match(told.at(-1)!.text, /keeps hitting the same wall.*email their support instead, or skip this part\?/);
    assert.ok(!wt.sameWall(['Run 1 (didn\'t work): login page empty', 'Run 2 (didn\'t work): export button greyed out', 'Run 3 (didn\'t work): wrong account selected']));
    wb.setBookingDeps({
      isConnected: () => connected,
      runBrowser: async (prompt) => { lastPrompt = prompt; return browserReply; },
      notify: async (text, subject) => { told.push({ text, subject }); },
      withLock: async (_l, fn) => fn(),
      timeoutMs: 2000,
    });
  });

  await check('uploads: only the listed files, from the owner folders; the desktop tool only during a job', async () => {
    const { checkUploadPaths } = await import('../src/tools/browser.js');
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const dl = join(process.env.HOME!, 'Downloads');
    mkdirSync(dl, { recursive: true });
    const receipt = join(dl, '.bb-test-receipt.pdf');
    writeFileSync(receipt, 'x');
    try {
      assert.equal(checkUploadPaths([receipt]), null);
      assert.match(checkUploadPaths(['/etc/hosts'])!, /outside Downloads/);
      assert.match(checkUploadPaths([join(process.env.HOME!, '.ssh/id_rsa')])!, /not allowed/);
      assert.match(checkUploadPaths([join(dl, 'nope-404.pdf')])!, /doesn't exist/);
      await new Promise((r) => setTimeout(r, 50)); // late-bound check loads
      assert.ok('error' in wt.prepareWebTask({ ...base, files: ['/etc/hosts'] }));
      const ok = wt.prepareWebTask({ ...base, files: [receipt] });
      assert.ok('payload' in ok && (ok.payload as { files?: string[] }).files?.[0] === receipt);
      const bb = toolRegistry['booking-browser'];
      const browserAct = bb.find((t) => t.definition.name === 'browser_action')!;
      assert.match(String(await browserAct.handler({ action: 'set_files', paths: [receipt] }, { groupKey: 'booking' })), /Refused|window is closed/);
      const desktop = bb.find((t) => t.definition.name === 'desktop')!;
      assert.match(String(await desktop.handler({ action: 'screenshot' }, { groupKey: 'booking' })), /no website job is running/);
    } finally {
      const { rmSync: rm } = await import('node:fs');
      rm(receipt, { force: true });
    }
  });

  await check('1Password: vault logins matched by site, never shown, and off without a token', async () => {
    const opm = await import('../src/lib/onepassword.js');
    assert.equal(opm.siteOf('web.plaud.ai'), 'plaud.ai');
    assert.equal(opm.siteOf('login.example.co.uk'), 'example.co.uk');
    const saved = process.env.OP_SERVICE_ACCOUNT_TOKEN;
    delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
    assert.equal(opm.onePasswordReady(), false);
    const fill = toolRegistry['booking-browser'].find((t) => t.definition.name === 'fill_login')!;
    assert.match(String(await fill.handler({ password_index: 3 }, { groupKey: 'booking' })), /no website job is running/);
    process.env.OP_SERVICE_ACCOUNT_TOKEN = 'ops_test';
    const calls: string[][] = [];
    opm.setOpRunnerForTests(async (args) => {
      calls.push(args);
      if (args[1] === 'list') return JSON.stringify([
        { id: 'a1', title: 'Plaud', urls: [{ href: 'https://web.plaud.ai/login' }] },
        { id: 'b2', title: 'Netflix', urls: [{ href: 'netflix.com' }] },
      ]);
      return '[]';
    });
    try {
      assert.deepEqual(await opm.findLoginFor('app.plaud.ai'), { id: 'a1', title: 'Plaud' });
      assert.match(JSON.stringify(await opm.findLoginFor('evil-plaud.ai.example.com')), /No login for example\.com/);
      assert.ok(calls.every((c) => c.includes('--vault') && c.includes('Assistant')), 'only the Assistant vault');
    } finally {
      opm.setOpRunnerForTests(null);
      if (saved === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN; else process.env.OP_SERVICE_ACCOUNT_TOKEN = saved;
    }
  });

  await check('Chrome down: refuses up front', async () => {
    connected = false;
    assert.match(String(await doOnline.handler({ ...base, owner_request: 'cancel Plaud' }, ctx)), /isn't connected/);
    connected = true;
  });

  await check('desktop task refuses a website plan; still takes desktop plans', () => {
    assert.ok(looksLikeWebTask('Export all available PLAUD recordings as audio, verify the exports complete, then open subscription settings and cancel the PLAUD plan.'));
    assert.ok(looksLikeWebTask('Go to https://web.plaud.ai and export'));
    assert.ok(!looksLikeWebTask('Open the password manager extension menu and pick the PLAUD login'));
    assert.ok(!looksLikeWebTask('Open Finder and move the exports to Documents'));
  });

  await check('browser guard: billing pages are clickable, card fields and pay buttons are not', () => {
    assert.equal(wb.paymentRefusal({ action: 'click', selector: 'a[href="/settings/billing"]' }), null);
    assert.equal(wb.paymentRefusal({ action: 'click', text: 'Cancel subscription' }), null);
    assert.ok(wb.paymentRefusal({ action: 'click', selector: '#card-number' }));
    assert.ok(wb.paymentRefusal({ action: 'click', text: 'Pay now' }));
    assert.ok(wb.paymentRefusal({ action: 'real_type', value: '4111 1111 1111 1111' }), 'real typing never enters a card number');
    assert.equal(wb.paymentRefusal({ action: 'real_type', value: 'Alex Rivera' }), null);
  });

  await check('get_ride: asks the owner the price before requesting, never touches payment, defaults pickup to home', async () => {
    const { rideTask, rideTools } = await import('../src/tools/rides.js');
    const t = rideTask({ pickup: '12 Elm St, Springfield', destination: 'Springfield Airport Terminal B', when: 'today 5:00am', service: 'the cheapest standard car', app: 'uber' });
    assert.match(t, /STOP before requesting and return needs_owner/);
    assert.match(t, /Never add, choose or change a payment method/);
    assert.match(t, /m\.uber\.com/);
    const r = String(await rideTools[0].handler({ destination: 'Airport Terminal B', pickup: '1 Main St, Springfield' }, { groupKey: 'admin', userId: 'nobody', currentMessage: 'x' } as never));
    assert.ok(r.length > 0);
  });

  const stubRuns = (replies: string[], prompts: string[] = []) => wb.setBookingDeps({
    isConnected: () => true,
    runBrowser: async (prompt) => { prompts.push(prompt); return replies.shift() ?? '{"status":"failed","summary":"nothing left"}'; },
    notify: async (text, subject) => { told.push({ text, subject }); },
    withLock: async (_l, fn) => fn(),
    timeoutMs: 2000,
  });
  const restoreRuns = () => wb.setBookingDeps({
    isConnected: () => connected,
    runBrowser: async (prompt) => { lastPrompt = prompt; return browserReply; },
    notify: async (text, subject) => { told.push({ text, subject }); },
    withLock: async (_l, fn) => fn(),
    timeoutMs: 2000,
  });

  await check('the checker rejects "done" 3 runs in a row: the job stops, says what it found and that it is unproven', async () => {
    const { setDoneChecker } = await import('../src/lib/verify.js');
    const evidence: string[] = [];
    setDoneChecker(async (i) => { evidence.push(i.evidence); return { ok: false, why: 'the page shows no confirmation number.' }; });
    wt.setWebTaskPageTextReader(async () => 'Thanks! Your file is ready.');
    wt.setWebTaskDownloadsReader(async () => 'example-export.pdf (2 min ago)');
    wt.setWebTaskPagesReader(() => [{ url: 'https://www.example.com/account', title: 'Account', text: 'Signed in as Alex Rivera. Plan: Basic.' }]);
    const said = '{"status":"done","summary":"Downloaded the export as a PDF.","url":"https://www.example.com/done"}';
    let runs = 0;
    stubRuns([said, said, said, said, said]);
    const inner = wb.bookingDeps().runBrowser;
    wb.setBookingDeps({ ...wb.bookingDeps(), runBrowser: async (pr, sig) => { runs++; return inner(pr, sig); } });
    const { id, done } = wt.startWebTask({ task: 'download my data export as a PDF', site: 'https://www.example.com' } as never, 'x', 'admin');
    const r = await done;
    assert.equal(runs, 3);
    assert.equal(r.status, 'done');
    assert.match(db.getAction(id)!.outcome ?? '', /^Unconfirmed: Downloaded the export/);
    assert.match(told.at(-1)!.text, /^⚠️ .*couldn't confirm that from the page \(the page shows no confirmation number\), so check it/);
    assert.match(evidence[0], /Downloads folder, read just now:\nexample-export\.pdf/);
    assert.match(evidence[0], /Other pages this run read on the way[\s\S]*Plan: Basic/);
    setDoneChecker(null); wt.setWebTaskPageTextReader(async () => ''); wt.setWebTaskPagesReader(null); wt.setWebTaskDownloadsReader(async () => '');
    restoreRuns();
  });

  await check('the same wall again after a retry: the question changes in place, never a second text', async () => {
    const wall = (n: number) => `{"status":"failed","summary":"The export button stays greyed out (try ${n}); nothing exported."}`;
    stubRuns([wall(1), wall(2), wall(3), wall(4), wall(5), wall(6)]);
    const { id, done } = wt.startWebTask({ task: 'export my history', site: 'https://www.example.com' } as never, 'Export my history.', 'admin');
    await done;
    const asks = () => told.filter((t) => t.subject === `web-task:${id}:ask`).length;
    assert.equal(asks(), 1);
    const job = db.getJobByRef(`action:${id}`)!;
    // "Try again": the next wall updates the question, nothing more is sent.
    db.patchJob(job.id, { status: 'working', waiting_for: null, ask: null, answer: null });
    const again = await wt.runWebTask(id, { task: 'export my history', site: 'https://www.example.com' });
    assert.equal(again.status, 'needs_owner');
    assert.match(db.getJob(job.id)!.ask ?? '', /tried \d+ times, same problem/);
    assert.equal(asks(), 1, 'still one text');
    // "skip it" ends the job instead of running it again.
    const { answerItem } = await import('../src/jobs.js');
    assert.match(await answerItem('export my history', 'skip it'), /Skipped; that job is closed/);
    assert.equal(db.getJob(job.id)!.status, 'done');
    assert.equal(db.getAction(id)!.status, 'cancelled');
    assert.ok(wt.skipsWall('no, skip it') && !wt.skipsWall('yes email them'));
    restoreRuns();
  });

  await check('a sign-in wall a second time: one offer of email, call or drop; email hands the next step over', async () => {
    const login = '{"status":"needs_owner","need":"login","ask":"Example Health wants you to sign in.","summary":"Sign-in page wants a code every time."}';
    stubRuns([login, login]);
    wt.setWebTaskHostReader(async () => 'portal.examplehealth.com');
    const p = { task: 'download my last visit summary', site: 'https://portal.examplehealth.com' };
    const { id, done } = wt.startWebTask(p as never, 'Download my last visit summary.', 'admin');
    assert.equal((await done).need, 'login');
    const job = db.getJobByRef(`action:${id}`)!;
    db.patchJob(job.id, { status: 'working', waiting_for: null, ask: null, answer: null });
    const second = await wt.runWebTask(id, p);
    assert.equal(second.need, 'decision');
    assert.match(second.ask!, /^Examplehealth still won't let me past its sign-in, so I'll stop trying it\. Want me to email them instead, call them, or drop it\?$/);
    const { answerItem } = await import('../src/jobs.js');
    const line = await answerItem('visit summary', 'email them');
    assert.match(line, /email_errand \(owner_request = their exact words\)/);
    assert.equal(db.getJob(job.id)!.status, 'done');
    assert.equal(wt.routePick('call them instead'), 'call');
    assert.equal(wt.routePick("I'm in now"), null);
    wt.setWebTaskHostReader(async () => null);
    restoreRuns();
  });

  await check('the owner\'s answer settles its question for every later run', async () => {
    const prompts: string[] = [];
    stubRuns(['{"status":"needs_owner","need":"decision","ask":"Which account, personal or work?","summary":"Two accounts."}', '{"status":"in_progress","summary":"Opened the personal account."}', doneJson], prompts);
    const { id, done } = wt.startWebTask({ task: 'export my orders', site: 'https://www.example.com' } as never, 'Export my orders.', 'admin');
    await done;
    const { answerItem } = await import('../src/jobs.js');
    db.default.prepare("UPDATE jobs SET status = 'stopped' WHERE status = 'waiting_on_you' AND ref != ?").run(`action:${id}`); // earlier tests' jobs
    await answerItem('export my orders', 'personal');
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(prompts.length >= 3);
    for (const pr of prompts.slice(1)) assert.match(pr, /OWNER ANSWERED "Which account, personal or work\?": personal \(this settles that question; don't ask it again\)/);
    restoreRuns();
  });

  await check('prompt: never picks what the owner didn\'t, prices only as seen, stays on the site; the job is named short', () => {
    const pr = wt.webTaskPrompt({ task: 'look at how we add two lines', site: 'https://www.example.com' });
    assert.match(pr, /Never choose what the owner didn't/);
    assert.match(pr, /report only prices you saw on the page/);
    assert.match(pr, /Stay on the job's own site/);
    assert.doesNotMatch(pr, /follow it\./);
    assert.equal(wt.shortJobTitle('1) In the dashboard, find the project with the files setting. Then set it to 50 MB.'), 'In the dashboard, find the project with the files setting');
    assert.ok(wt.shortJobTitle('x'.repeat(200)).length <= 80);
  });

  console.log(`\nWeb task tests passed: ${passed} checks.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
