// Start a staged action without asking "Go?", only when the one policy (lib/go-policy.ts decideGo) says it needs no
// go: the owner's own live message asked for it, or one of their own "always" rules covers exactly this kind at this
// place. Never money, never a first message to someone new, never the assistant's own background runs. A text or
// email still waits out its undo window first (src/held-sends.ts). executeAction re-checks ACTIONS_ENABLED, the
// spend caps and the spend guard before anything runs.
import { decideGo, type GoAsk, type GoDecision } from './go-policy.js';

/** Whether this staged action may start now (or after its undo window) without the owner's go. */
export function mayAutoRun(a: GoAsk): GoDecision | null {
  const d = decideGo(a);
  return d.run === 'go' ? null : d;
}

/**
 * Start a staged action now. A refusal or a quick finish comes back as is; a long run (a call, a website job) keeps
 * going and reports when it's done.
 */
export async function runNow(id: number, d: GoDecision): Promise<string> {
  const { executeAction } = await import('../tools/actions.js');
  const run = executeAction(id, { decision: d }).catch((e) => `❌ Action #${id} failed: ${e instanceof Error ? e.message : String(e)}`);
  const quick = await Promise.race([run, new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  if (quick) return quick;
  return `Started [action #${id}] without asking: it's covered, so it runs. Tell the owner in one short line what you started and that they can say stop; the result comes back when it's done.`;
}
