// Before the AI account runs out. The provider keys can't read the balance, and the assistant's calls are only part
// of what an account spends, so a guess from them would be wrong. What comes first is the top-up: auto-reload
// charges the card when the balance drops to its floor. A declined charge means the balance is at the floor and won't
// refill, hours before calls start failing. That email is the warning: one time-sensitive text a day, in plain words,
// with where to fix it. (The email watcher reads the payment-failed email; scripts/inbox-signal-daemon.ts.)
import { getBotName } from '../config.js';

const PROVIDERS: Array<{ re: RegExp; name: string; fix: string }> = [
  { re: /\banthropic\b|\bclaude\b/i, name: 'Anthropic', fix: 'console.anthropic.com → Settings → Billing' },
  { re: /\bopenai\b|\bchatgpt\b/i, name: 'OpenAI', fix: 'platform.openai.com → Settings → Billing' },
];

/** The warning for a failed AI top-up (Anthropic or OpenAI), or null for any other payment. */
export function reloadFailedNotice(p: { service?: string | null; amount?: string | null; reason?: string | null }, day: string): { subject: string; text: string } | null {
  const who = p.service ? PROVIDERS.find((x) => x.re.test(p.service!)) : undefined;
  if (!who) return null;
  const amount = p.amount ? ` ${p.amount}` : '';
  const why = (p.reason ?? '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return {
    subject: `llm-credits:reload-failed:${who.name.toLowerCase()}:${day}`,
    text: `${who.name}'s${amount} auto-reload didn't go through${why ? ` (${why})` : ''}. ${getBotName()} stops when the balance runs out. Fix the card at ${who.fix}, or add credits there.`,
  };
}
