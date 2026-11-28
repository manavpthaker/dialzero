// A failed AI top-up (src/lib/llm-credits.ts) is the early warning before the account runs dry.
//   npm run test:llm-credits
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ASSISTANT_PROFILE_PATH = join(mkdtempSync(join(tmpdir(), 'assistant-credits-')), 'no-profile.json');
const c = await import('../src/lib/llm-credits.js');
const { getBotName } = await import('../src/config.js');
let passed = 0;
const check = (name: string, fn: () => void) => { fn(); passed++; console.log(`PASS  ${name}`); };

check("a failed Anthropic top-up is the early warning, in plain words; other payments aren't", () => {
  const w = c.reloadFailedNotice({ service: 'Anthropic, PBC', amount: '$50.00', reason: 'card declined (card ending 0000) https://pay.example.com/x' }, '2026-11-22')!;
  assert.equal(w.subject, 'llm-credits:reload-failed:anthropic:2026-11-22');
  assert.equal(w.text, `Anthropic's $50.00 auto-reload didn't go through (card declined (card ending 0000)). ${getBotName()} stops when the balance runs out. Fix the card at console.anthropic.com → Settings → Billing, or add credits there.`);
  assert.doesNotMatch(w.text, /https?:/);
  assert.equal(c.reloadFailedNotice({ service: 'Example Streaming', amount: '$20.00', reason: 'insufficient card balance' }, '2026-11-22'), null);
});
check('an OpenAI top-up counts too, with its own billing page', () => {
  const w = c.reloadFailedNotice({ service: 'OpenAI', amount: null, reason: null }, '2026-11-22')!;
  assert.equal(w.subject, 'llm-credits:reload-failed:openai:2026-11-22');
  assert.match(w.text, /^OpenAI's auto-reload didn't go through\. .*platform\.openai\.com → Settings → Billing/);
});
check('wired: the email watcher sends it once a day, time-critical', () => {
  const d = readFileSync('scripts/inbox-signal-daemon.ts', 'utf8');
  assert.match(d, /const warn = reloadFailedNotice\(p, today\(\)\);/);
  assert.match(d, /!getMemory\('inbox-alerts', warn\.subject\)/);
  assert.match(d, /kind: 'time-critical', text: warn\.text/);
});
console.log(`\nLLM credit tests passed: ${passed} checks.`);
process.exit(0);
