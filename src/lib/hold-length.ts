// How long a text or email waits before it goes, by kind, so the owner can still stop it ("undo").
// One table, in plain code; everything that holds a send asks holdFor (src/held-sends.ts).
//
//   Kind                                                        Hold                      Stop it with
//   The owner's own ask ("tell Sam I'm late")                    SEND_HOLD_SECONDS (60 s)   reply "undo"
//   A proposal the owner said go to                             SEND_HOLD_SECONDS          reply "undo"
//   A first message to someone new, after the owner's go        SEND_HOLD_SECONDS          reply "undo"
//   Sent under one of the owner's "always" rules (act-rules)    SEND_HOLD_SECONDS, and the assistant texts the owner first
//   Money                                                       never held: it never sends without its code
//
// A first message is one to someone who has never written to the owner and was never messaged through the
// approval gate before (lib/go-policy.ts priorContact). A reply to someone who wrote in is never one.
// SEND_HOLD_SECONDS=0 turns the window off (sends at once, as before this existed).
import { parseNumEnv } from './env.js';

export type HoldKind = 'own' | 'after_go' | 'first_message' | 'rule' | 'money';

export interface Hold {
  kind: HoldKind;
  /** How long it waits before it goes. */
  ms: number;
  /** Whether the assistant's code texts the owner the "Sending … reply undo" line itself (not only the model's reply). */
  notify: boolean;
  /** Money never sends from a hold. */
  sends: boolean;
}

/** The first-message rule, in one place: not a reply, and the person never wrote to the owner. */
export function isFirstMessageTo(o: { isReply: boolean; recipientHasWritten: boolean }): boolean {
  return !o.isReply && !o.recipientHasWritten;
}

/** The undo window in ms (SEND_HOLD_SECONDS, default 60; 0 = none). */
export function sendHoldMs(): number {
  return Math.max(0, Math.round(parseNumEnv('SEND_HOLD_SECONDS', 60) * 1000));
}

/** The hold for a send of this kind. */
export function holdFor(kind: HoldKind): Hold {
  if (kind === 'money') return { kind, ms: 0, notify: false, sends: false };
  return { kind, ms: sendHoldMs(), notify: kind === 'rule', sends: true };
}
