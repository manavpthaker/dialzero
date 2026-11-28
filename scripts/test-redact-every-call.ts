// Every model call has secrets removed, whatever path built the prompt. The wrapper sits at the model client
// (src/lib/openai.ts#redactCall), so this spies on what leaves the process: any request that carries the test card,
// routing number or SSN fails, through either provider. Also: codes are masked before a text is stored, and live calls.
//   npm run test:redact-every-call
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-redact-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.OPENAI_API_KEY = 'test-key'; process.env.ANTHROPIC_API_KEY = 'test-key'; process.env.OPENAI_MAX_ATTEMPTS = '1';
process.env.LLM_BUDGET_ENFORCED = 'false';
process.env.USER_OWNER = '+12025550100';
const CARD = '4111 1111 1111 1111', ROUTING = '021000021', SSN = '123-45-6789';
const PLANTED = `Pay the dentist $185 from card ${CARD}, routing ${ROUTING}, my SSN is ${SSN}`;

const bodies: string[] = [];
globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  bodies.push(typeof init?.body === 'string' ? init.body : String(init?.body ?? ''));
  const json = { id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } };
  return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const claude = await import('../src/lib/anthropic.js');
claude.setClaudeClientForTests({ beta: { messages: { create: async (params: unknown) => {
  bodies.push(JSON.stringify(params));
  return { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
} } } });
const oa = await import('../src/lib/openai.js');
const { redactForModel, redactSecretsOnly, maskCode, ownerWordsFor } = await import('../src/lib/redact.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const sent = () => { const b = bodies.join('\n'); bodies.length = 0; return b; };
const clean = (what: string) => {
  const b = sent();
  assert.ok(b, `${what}: a call was made`);
  for (const s of [CARD, ROUTING, SSN]) assert.ok(!b.includes(s), `${what}: "${s}" reached the model`);
  assert.ok(b.includes('$185') && b.includes('dentist'), `${what}: the ask and the amount stay`);
};

await check('redaction: secrets go; names, amounts, asks and health words stay; order and tracking numbers stay', () => {
  const cases: Array<[string, string[], string[]]> = [
    ['Bank: Your payment of $2,000.00 to ALEX RIVERA was sent from account ending in 4821.', ['4821'], ['$2,000.00', 'ALEX RIVERA']],
    ['My card 4111 1111 1111 1111 exp 04/29, can you pay the Example Dental bill $185?', ['4111 1111'], ['Example Dental', '$185', 'can you pay']],
    ['Routing 021000021 acct 123456789012 for the direct deposit', ['021000021', '123456789012'], ['direct deposit']],
    ['Member ID: XYZ123456789, group number 98765. Dr. Lee appointment Tue 3pm for the fever', ['XYZ123456789', '98765'], ['Dr. Lee', 'fever', 'Tue 3pm']],
    ['SSN 123-45-6789 and passport 567890123, password: hunter22', ['123-45-6789', '567890123', 'hunter22'], ['SSN', 'passport']],
    ['Your verification code is 482913', ['482913'], ['verification code']],
    ['Card xxxx6411 charged $54.20 at the grocery store', ['6411'], ['$54.20', 'grocery store']],
    ['Your order 113-1234567-1234567 is out for delivery. UPS 1Z999AA10123456784', [], ['113-1234567-1234567', '1Z999AA10123456784']],
    ['Tracking ID: 784512369874 Carrier: FedEx, Order ID: 7781', [], ['784512369874', '7781']],
    ['Meeting ID: 892 651 766 Repair ID: R123456789 http://example.com/a?u=GB82WEST12345698765432', [], ['892 651 766', 'R123456789', 'GB82WEST12345698765432']],
    ['IBAN: GB82 WEST 1234 5698 7654 32 for the wire', ['GB82 WEST'], ['for the wire']],
    ['You write code for the assistant.\nOrder 22756034 shipped; 1500 tokens max', [], ['22756034', '1500']],
    ['Your sign-in code:\n482913', ['482913'], ['sign-in code']],
    ['in case 2 people come, my savings is 2000, call 202-555-0134', [], ['in case 2 people', 'savings is 2000', '202-555-0134']],
  ];
  for (const [t, gone, kept] of cases) {
    const r = redactForModel(t);
    for (const g of gone) assert.ok(!r.includes(g), `"${g}" is removed from: ${r}`);
    for (const k of kept) assert.ok(r.includes(k), `"${k}" stays in: ${r}`);
  }
});

for (const provider of ['openai', 'anthropic']) {
  await check(`${provider}: a plain prompt, a system line, and tool output in a turn history are all redacted`, async () => {
    process.env.LLM_PROVIDER = provider;
    await oa.openAIText({ model: 'gpt-5.6-luna', system: `Context: ${PLANTED}`, prompt: PLANTED }).catch(() => {});
    clean(`${provider} openAIText`);
    await oa.createOpenAIResponse({ model: 'gpt-5.6-luna', instructions: 'You help.', input: [
      { role: 'user', content: [{ type: 'input_text', text: PLANTED }] },
      { type: 'function_call', call_id: 'c1', name: 'search', arguments: JSON.stringify({ q: 'dentist' }) },
      { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ hits: [PLANTED] }) },
    ] }).catch(() => {});
    clean(`${provider} createOpenAIResponse with tool output`);
  });
}

await check('a replayed model turn goes back untouched (signed thinking, encrypted reasoning)', () => {
  const thinking = { type: 'thinking', thinking: `The code is 482913 and card ${CARD}`, signature: 'sig-482913' };
  const r = oa.redactCall({ model: 'x', input: [
    { type: 'reasoning', encrypted_content: 'enc-482913' },
    { type: 'message', role: 'assistant', content: [], _claude: [thinking] },
    { role: 'user', content: PLANTED },
  ] });
  const input = r.input as Array<Record<string, unknown>>;
  assert.deepEqual(input[0], { type: 'reasoning', encrypted_content: 'enc-482913' });
  assert.deepEqual((input[1]._claude as unknown[])[0], thinking);
  assert.ok(!String(input[2].content).includes(SSN));
});

await check('a website job: the account number in its own approved fields reaches the model; its SSN and a page\'s numbers do not', async () => {
  const { withLlmContext } = await import('../src/lib/llm-context.js');
  const task = 'Look up my water bill with account # 7412-5566-01 (SSN 123-45-6789 if asked)';
  const page = 'Page text: Other account # 9988-7766-55, card 4111 1111 1111 1111';
  for (const provider of ['openai', 'anthropic']) {
    process.env.LLM_PROVIDER = provider;
    await withLlmContext({ caller: 'web-job', lane: 'batch', jobFields: [task] }, () => oa.openAIText({ model: 'gpt-5.6-luna', prompt: `TASK: ${task}\n${page}` })).catch(() => {});
    const body = sent();
    assert.ok(body.includes('7412-5566-01'), `${provider}: the job's own account number stays`);
    for (const g of ['123-45-6789', '9988-7766-55', '4111 1111']) assert.ok(!body.includes(g), `${provider}: "${g}" reached the model`);
  }
  process.env.LLM_PROVIDER = 'openai';
  await oa.openAIText({ model: 'gpt-5.6-luna', prompt: `TASK: ${task}` }).catch(() => {});
  assert.ok(!sent().includes('7412-5566-01'), 'without the job\'s fields the same account number is removed');
  assert.match(readFileSync(new URL('../src/web-task.ts', import.meta.url), 'utf8'), /jobFields: \[p\.task, p\.share\]/);
});

await check('a live call: passwords, PINs, codes and SSNs always go; the job\'s own account number stays', () => {
  const job = 'Call the water company about account # 7412-5566-01. My SSN is 123-45-6789, pw: hunter22. The code: 482913';
  const r = redactSecretsOnly(job);
  assert.ok(r.includes('7412-5566-01'), 'the job\'s own account number stays');
  for (const g of ['123-45-6789', 'hunter22', '482913']) assert.ok(!r.includes(g), `"${g}" never reaches the call: ${r}`);
  const phone = readFileSync(new URL('../src/phone.ts', import.meta.url), 'utf8');
  assert.match(phone, /ws\.send\(JSON\.stringify\(callSafe\(ev\)\)\)/, 'every event sent to a live call goes through callSafe');
  assert.match(phone, /transcript: redactForModel\(transcript\)/, 'stored call transcripts are redacted');
});

await check('a code is masked before a text is stored; amounts, years, ZIPs and phone numbers stay', () => {
  assert.equal(maskCode('Bank: only enter your access code 341795 online. Questions? call 1-800-555-0199.'), 'Bank: only enter your access code •••••• online. Questions? call 1-800-555-0199.');
  assert.equal(maskCode('482 913 is your Example code'), '•••••• is your Example code');
  assert.equal(maskCode('482913 is your Example verification code. @app.example.com #482913'), '•••••• is your Example verification code. @app.example.com #••••••');
  assert.equal(maskCode('Your code for the $278.04 purchase is 553201 (11/19/2026)'), 'Your code for the $278.04 purchase is •••••• (11/19/2026)');
  assert.equal(maskCode('Visit at 241 MAIN ST, SPRINGFIELD, IL 62701-1547 today. Reply with code 1'), 'Visit at 241 MAIN ST, SPRINGFIELD, IL 62701-1547 today. Reply with code 1');
  assert.equal(maskCode('Dinner Thursday? I paid $48.21 in 2026'), 'Dinner Thursday? I paid $48.21 in 2026');
});

await check('a stored code text is masked, and the code finder still reads the code from memory', async () => {
  const dbm = await import('../src/db.js');
  const ts = new Date().toISOString();
  dbm.logIMessage({ rowid_src: 9001, chat_id: '+12025550100', sender: '+12025550100', direction: 'in', text: 'Your Example verification code: 551204', ts });
  dbm.logIMessage({ rowid_src: 9002, chat_id: '+12025550100', sender: 'me', direction: 'out', text: 'my code is 551204', ts });
  const rows = dbm.default.prepare('SELECT text FROM imessage_log ORDER BY rowid_src').all() as Array<{ text: string }>;
  assert.equal(rows[0].text, 'Your Example verification code: ••••••');
  assert.equal(rows[1].text, 'my code is ••••••');
  const { findForwardedTextCode } = await import('../src/lib/code-finder.js');
  assert.equal(findForwardedTextCode(['example'], Date.now() - 60_000)?.code, '551204');
});

await check('answer_job: a code the model saw masked comes from the owner\'s own message', () => {
  assert.equal(ownerWordsFor('the code is ••••••', 'the code is 482913'), 'the code is 482913');
  assert.equal(ownerWordsFor('logged in', 'ok logged in now'), 'logged in');
  assert.equal(ownerWordsFor('••••••', undefined), '••••••');
});

console.log(`\n${passed} passed`);
rmSync(tempRoot, { recursive: true, force: true });
process.exit(0);
