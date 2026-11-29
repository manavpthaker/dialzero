// send_now: text or email someone RIGHT NOW because the owner asked for it
// themselves ("tell Priya I'm running 10 late"). Their message is the approval, so
// there's no "go #action:N". Same idea as call_now (tools/errands.ts).
//
// Everything past the owner check reuses the gated path: the same preparers
// resolve the recipient (so "which Priya?" comes back as a question), the send
// is recorded as an auto-confirmed `actions` row for audit, and the same
// executors do the sending. Messages that are the bot's own idea still go
// through propose_action.

import type { ToolDef, ToolContext } from './index.js';
import {
  proposeAction, confirmAction, markActionExecuting, markActionDone, markActionFailed,
  getAction, getPersonById, listRecentActions,
} from '../db.js';
import db from '../db.js';
import { checkActionsEnabled } from '../lib/spend-cap.js';
import { ownerAsked } from '../lib/owner-request.js';
import { prepareSendEmail, prepareSendIMessage, runSendEmail, runSendIMessage } from './outbound-send.js';
import { decideGo } from '../lib/go-policy.js';
import { proposalText } from '../lib/proposal-text.js';
import { heldDuplicate, heldLine, holdThenRun } from '../held-sends.js';

export const SEND_WORDS = /\b(te?xt|tex|texting|tell|message|msg|e-?mail|reply|respond|send|ask|shoot)\b|\blet\b[^.?!]{1,40}\bknow\b/i;

/** A voice note: the transcript rides on the message (src/channels/imessage.ts). */
export function isVoiceTurn(context?: ToolContext): boolean {
  return Boolean(context?.voiceTurn) || /\[Voice message\]:/.test(context?.currentMessage ?? '');
}

/** The owner's own words, but spoken without a send verb (only good for someone they've written to before). */
export function spokenSendOnly(quote: string, context?: ToolContext): boolean {
  return !ownerAsked(quote, context, SEND_WORDS) && isVoiceTurn(context) && ownerAsked(quote, context, /\S/);
}

/**
 * True when `quote` is the owner's own words asking to text/email/tell someone. Spoken, the verb is often lost or
 * misheard ("Text Alex that…" comes through as "Tex and Lex that…"), so on a voice turn their own words are enough;
 * a first message to someone new still waits for a go (the handler checks `sentBefore`).
 */
export function ownerAskedToSend(quote: string, context?: ToolContext): boolean {
  return ownerAsked(quote, context, SEND_WORDS) || spokenSendOnly(quote, context);
}

/** True when the assistant has already sent this recipient a text or email, or the owner has texted them from this Mac. */
export function sentBefore(to: string | string[]): boolean {
  const all = (Array.isArray(to) ? to : [to]).map((t) => t.trim()).filter(Boolean);
  if (!all.length) return false;
  return all.every((t) => {
    const tail = t.includes('@') ? t.toLowerCase() : t.replace(/\D/g, '').slice(-10);
    if (!tail) return false;
    const done = db.prepare(`SELECT 1 FROM actions WHERE status = 'done' AND tool_name IN ('send_imessage', 'send_email') AND lower(payload_json) LIKE ? LIMIT 1`).get(`%${tail}%`);
    if (done) return true;
    return !!db.prepare(`SELECT 1 FROM imessage_log WHERE direction = 'out' AND chat_id LIKE ? LIMIT 1`).get(`%${tail}%`);
  });
}

type Executor = typeof runSendIMessage;
let senders: { imessage: Executor; email: Executor } = { imessage: runSendIMessage, email: runSendEmail };

/** Tests only: swap the real senders for stubs so nothing goes out. */
export function setSendNowSenders(s: { imessage: Executor; email: Executor }): void {
  senders = s;
}

const DUP_WINDOW_MS = 10 * 60_000;

// A model that retries a tool call must not send the same message twice.
function recentDuplicate(toolName: string, payloadJson: string): boolean {
  const cutoff = Date.now() - DUP_WINDOW_MS;
  return listRecentActions(20).some((a) =>
    a.tool_name === toolName && a.status === 'done' && a.payload_json === payloadJson
    && a.executed_at != null && new Date(`${a.executed_at.replace(' ', 'T')}Z`).getTime() >= cutoff);
}

function short(text: string, max = 160): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export const sendNowTools: ToolDef[] = [
  {
    definition: {
      name: 'send_now',
      description: `Text or email someone RIGHT NOW because the owner asked for it themselves ("tell Priya I'm running 10 late", "email the landlord about the leak", "reply to Sam that Thursday works"). No "go" needed: their message is the approval. It waits a short undo window first (SEND_HOLD_SECONDS, default 60): tell them "Sending to Sam in 60s: '…'. Reply undo to stop it." A first message to someone who has never written to them comes back as a proposal for their go instead. Write the message as the owner, in their voice, not as an assistant. Reply with the one line this returns.
Requirements, or it refuses:
- owner_request: their exact words asking for the message, copied from their message (this message or one in the last 30 minutes).
- A recipient: "person" (a name in people), "person_id", or "to" (a phone/email for imessage; email addresses for email). If it comes back asking which person or which number, ask them that one question.
Use propose_action with send_imessage / send_email instead when the message is YOUR idea, not their request.`,
      input_schema: {
        type: 'object' as const,
        properties: {
          owner_request: { type: 'string', description: "The owner's exact words asking for the message." },
          channel: { type: 'string', enum: ['imessage', 'email'], description: 'imessage for a text, email for an email.' },
          person: { type: 'string', description: 'Recipient name as it appears in people.' },
          person_id: { type: 'number', description: 'Recipient person id (use after an ambiguity question).' },
          to: { type: 'string', description: 'Phone number or email (imessage), or comma-separated email addresses (email).' },
          name: { type: 'string', description: 'With "to": the recipient\'s name when they are not in people yet (they are saved as a person once it is sent).' },
          text: { type: 'string', description: 'imessage: the exact text to send.' },
          subject: { type: 'string', description: 'email: subject line.' },
          body: { type: 'string', description: 'email: plain-text body.' },
          cc: { type: 'string', description: 'email: optional comma-separated cc addresses.' },
          in_reply_to: { type: 'string', description: 'email: the RFC Message-ID header when replying.' },
        },
        required: ['owner_request', 'channel'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const i = input as Record<string, unknown> & { owner_request?: string; channel?: string };
      const enabled = checkActionsEnabled();
      if (!enabled.ok) return enabled.reason!;
      const channel = i.channel === 'email' ? 'email' : i.channel === 'imessage' ? 'imessage' : null;
      if (!channel) return 'Not sent: channel must be "imessage" or "email".';
      if (!ownerAskedToSend(String(i.owner_request ?? ''), context)) {
        return `Not sent: I can only skip the "go" step when owner_request is the owner's exact words asking to text or email someone. Use propose_action with ${channel === 'email' ? 'send_email' : 'send_imessage'} instead.`;
      }

      const { owner_request: _q, channel: _c, ...fields } = i;
      const toolName = channel === 'email' ? 'send_email' : 'send_imessage';
      const prepared = channel === 'email' ? prepareSendEmail(fields) : prepareSendIMessage(fields);
      if ('error' in prepared) return `Not sent: ${prepared.error}`;

      // A spoken ask without a send verb only goes to someone they've written to before.
      if (spokenSendOnly(String(i.owner_request ?? ''), context) && !sentBefore(prepared.payload.to as string | string[])) {
        return `Not sent: a first message to someone new needs a go. Use propose_action with ${toolName}.`;
      }

      const payloadJson = JSON.stringify(prepared.payload);
      if (recentDuplicate(toolName, payloadJson)) return 'Already sent that exact message in the last 10 minutes; not sending it again.';
      if (heldDuplicate(toolName, payloadJson)) return 'That exact message is already waiting to send; not holding a second copy.';

      // The one go policy (lib/go-policy.ts): the owner's own ask, but a first message to someone who never wrote to
      // them waits for their go, and anything else goes after its undo window.
      const p0 = prepared.payload;
      const to = (Array.isArray(p0.to) ? p0.to : [p0.to]).filter((t): t is string => typeof t === 'string' && !!t.trim());
      const decision = decideGo({ tool: toolName, context, asked: true, to, personId: Number(p0.person_id) || null });
      if (decision.run === 'go') {
        const pid = proposeAction({
          kind: 'message', tool_name: toolName, summary: prepared.summary, payload_json: payloadJson,
          estimated_cost_cents: null, reversible: false, category: 'owner_request', created_by_group: context?.groupKey || 'admin',
        });
        return `Not sent yet: ${decision.line}.\n${proposalText(pid, prepared.summary)}`;
      }

      const id = proposeAction({
        kind: 'message',
        tool_name: toolName,
        summary: prepared.summary,
        payload_json: payloadJson,
        estimated_cost_cents: null,
        reversible: false,
        category: 'owner_request',
        created_by_group: context?.groupKey || 'admin',
      });
      const p = prepared.payload;
      const who = String(p.name ?? '') || (p.person_id ? getPersonById(Number(p.person_id))?.name : '') || (Array.isArray(p.to) ? p.to.join(', ') : String(p.to ?? ''));
      if (decision.run === 'hold') {
        const label = `Sending to ${who}`;
        holdThenRun(id, label, decision.ms, (a) => senders[channel](a), Date.now(), decision.kind);
        const preview = channel === 'email' ? `email "${short(String(p.subject ?? ''), 60)}"` : `"${short(String(p.text ?? ''), 80)}"`;
        return heldLine(id, label, preview, decision.ms);
      }
      confirmAction(id);
      markActionExecuting(id);
      try {
        const result = await senders[channel](getAction(id)!);
        markActionDone(id, result);
        return channel === 'email'
          ? `Emailed ${who}, subject "${short(String(p.subject ?? ''), 80)}". [action #${id}]`
          : `Sent to ${who}: "${short(String(p.text ?? ''))}" [action #${id}]`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        markActionFailed(id, msg);
        return `Couldn't send to ${who}: ${msg}`;
      }
    },
  },
];
