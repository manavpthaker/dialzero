// book_online (registered under `actions`, admin/DM only) and the
// booking-scoped browser tools the booking sub-agent gets (registry key
// `booking-browser`, never given to a chat group). Logic: src/web-booking.ts.

import { proposalText } from '../lib/proposal-text.js';
import type { ToolDef, ToolContext } from './index.js';
import { proposeAction, getAction } from '../db.js';
import { activeWebTaskRun, closedGate, ACCOUNT_FINAL_CLICK, ACCOUNT_GATE_REFUSAL } from '../web-task.js';
import { clipUntrusted } from '../lib/untrusted.js';
import { afterStep, beforeStep, clickRefusal, pinSite, type Flags } from '../browse-guard.js';
import { checkActionsEnabled } from '../lib/spend-cap.js';
import { ownerAskedForBooking } from '../lib/owner-request.js';
import { decideGo } from '../lib/go-policy.js';
import { ownersOwnTurn } from '../lib/turn-origin.js';
import { spendNote } from '../lib/spend-confirm.js';
import { linkFamilyRequest } from '../family-requests.js';
import { browserTools, quietCommandInGroupTab, releaseGroupTab } from './browser.js';
import {
  prepareWebBooking, startWebBooking, bookingDeps, bookingWindowOpen, paymentRefusal, currentRunInfo, endBrowserWindow, runWasStopped, noteStep,
  NOT_CONNECTED, PAYMENT_CLICK, PAYMENT_FIELD, type BookingPayload,
} from '../web-booking.js';

function dmFormat(id: number, summary: string): string {
  return proposalText(id, summary);
}

export const webBookingTools: ToolDef[] = [
  {
    definition: {
      name: 'book_online',
      description: `Book a table or appointment ONLINE (Resy, OpenTable, or the business's own booking page) through the owner's Chrome, where they're logged in. USE WHEN they want a reservation or appointment made ("book a table for 4 at a good Italian place downtown Saturday 7pm", "book an oil change at the quick-lube shop on Main St Thursday afternoon").
- owner_request: their exact words asking for the booking, copied from their message (this one or one in the last 30 minutes). With it, the booking runs now, no "go". Omit it when the booking is YOUR idea; then it's staged as #action:N for their "go".
- where: a URL, or the business + town. For a vague ask ("a good Italian place"), you may pass the description; the booker picks one with online availability.
- share: only what the booking needs, with values (e.g. "Name: Alex Rivera; cell 212-555-2368; email alex@example.com"). Never card, bank, ID, or passwords.
It never pays: if the site wants a card or deposit it stops and asks. The result comes back by text and a booking goes on the calendar. If Chrome isn't connected or the site won't cooperate, offer to call instead (call_now).
After calling this, tell the owner the returned line (for a proposal, DM the exact text returned).`,
      input_schema: {
        type: 'object' as const,
        properties: {
          owner_request: { type: 'string', description: "The owner's exact words asking for the booking. Omit if it's your idea." },
          what: { type: 'string', description: 'What to book, e.g. "dinner for 4" or "oil change for the 2019 Honda Civic".' },
          where: { type: 'string', description: 'Booking URL, or business name + town, e.g. "Main Street Auto, Springfield".' },
          when: { type: 'string', description: 'The acceptable window with a real date, e.g. "Sat Oct 3, 7-8pm".' },
          party_size: { type: 'number', description: 'Number of people, for a table.' },
          share: { type: 'string', description: 'Exactly what the booking may use, with values.' },
          notes: { type: 'string', description: 'Anything else for the booking, e.g. "outdoor if possible". Optional.' },
        },
        required: ['what', 'where', 'when', 'share'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const enabled = checkActionsEnabled();
      if (!enabled.ok) return enabled.reason!;
      const prepared = prepareWebBooking(input);
      if ('error' in prepared) return `Not booked: ${prepared.error}`;
      if (!bookingDeps().isConnected()) return `Not booked: ${NOT_CONNECTED} (Tell the owner that in one line; if they say yes, use call_now.)`;
      const group = context?.groupKey || 'admin';
      const quote = String(input.owner_request ?? '').trim();
      const payload = prepared.payload as unknown as BookingPayload;
      // The one go policy: the owner's own ask starts it, unless it spends money (a deposit: then only their code does).
      const staged = { tool_name: 'web_booking', summary: prepared.summary, payload_json: JSON.stringify(prepared.payload) };
      if (quote && ownerAskedForBooking(quote, context) && decideGo({ tool: 'web_booking', context, asked: true, staged }).run !== 'go') {
        const { id, done } = startWebBooking(payload, prepared.summary, group);
        void done;
        linkFamilyRequest(quote, { type: 'action', id });
        return `Booking now [action #${id}]. Tell the owner in one short line, e.g. "${prepared.summary.split(' ')[0]} On it, booking ${payload.what} at ${payload.where}. I'll text you when it's done."`;
      }
      const id = proposeAction({
        kind: 'booking', tool_name: 'web_booking', summary: prepared.summary,
        payload_json: JSON.stringify(prepared.payload), estimated_cost_cents: null,
        reversible: false, category: 'booking', created_by_group: group,
      });
      const row = getAction(id)!;
      const spend = await spendNote(row, ownersOwnTurn(context));
      const note = spend ? '' : quote ? '(owner_request didn\'t match their recent messages, so this needs their "go".)\n' : '';
      return note + dmFormat(id, row.summary) + (spend ? `\n${spend}` : '');
    },
  },
];

// The booking sub-agent's only tools: the normal browser tools, but usable only
// while a booking run holds the browser, pinned to their own tab, on the job's
// own site, and unable to touch a payment field.
const BOOKING_BROWSER_NAMES = new Set(['browser_action', 'browser_navigate']);

/** Files the owner listed for the website job that's running (payload.files). */
function jobFiles(): string[] {
  const run = activeWebTaskRun();
  if (!run) return [];
  try { return ((JSON.parse(getAction(run.actionId)?.payload_json ?? '{}') as { files?: string[] }).files ?? []).map(String); } catch { return []; }
}
/** Chrome's guard says "pays or adds a card" for any refused label; the final cancel button isn't that. */
export function gateMessage<T>(out: T): T | string {
  if (typeof out !== 'string') return out;
  const label = out.match(/Refused: "([^"]*)" pays or adds a card/)?.[1];
  if (label == null || PAYMENT_CLICK.test(label)) return out;
  return ACCOUNT_FINAL_CLICK.test(label) && closedGate() === 'account' ? ACCOUNT_GATE_REFUSAL : out;
}

export const bookingBrowserTools: ToolDef[] = browserTools
  .filter((t) => BOOKING_BROWSER_NAMES.has(t.definition.name))
  .map((t) => ({
    definition: t.definition,
    handler: async (input: Record<string, unknown>, context?: ToolContext) => {
      if (!bookingWindowOpen()) return 'Refused: the booking window is closed. Stop and return your JSON result now.';
      // Only the job's own site, checked before the step (src/browse-guard.ts).
      const step = t.definition.name === 'browser_navigate' ? { ...input, action: 'navigate' } : input;
      const guardInfo = currentRunInfo();
      if (step.action === 'navigate' && typeof step.url === 'string') pinSite(guardInfo, step.url);
      const off = beforeStep(step, guardInfo);
      if (off) return off;
      if (input.action === 'set_files') {
        const allowed = jobFiles();
        const asked = Array.isArray(input.paths) ? input.paths.map(String) : [];
        if (!asked.length || asked.some((p) => !allowed.includes(p))) {
          return `Refused: only the files the owner gave for this job can be uploaded${allowed.length ? ` (${allowed.join(', ')})` : ' (none were given)'}. If the site needs a file, return needs_owner info asking which file.`;
        }
      }
      // No unnamed clicks: the control's role and name come from the real element, in the job's own tab, before
      // anything runs. Every rule below then checks what the click will really hit.
      if (CLICKS.has(String(input.action ?? ''))) {
        let named: { role?: string | null; name?: string; count?: number } = {};
        try { named = (await describeTarget(input)) as typeof named; } catch { named = {}; }
        const name = String(named.name ?? '').trim();
        if (!name) return 'Refused: that control has no name the assistant can read, so it won\'t click it. Take a snapshot and click a control with a visible name.';
        if (typeof input.text === 'string' && input.text.trim() && (named.count ?? 1) > 1) return `Refused: more than one visible "${input.text.trim().slice(0, 40)}" on this page, so the assistant won't guess. Click it by its snapshot index.`;
        input = { ...input, text: name, role: named.role ?? undefined };
        const notAsked = clickRefusal(name, guardInfo, ADD_TO_CART);
        if (notAsked) return notAsked;
      }
      const refusal = paymentRefusal(input);
      if (refusal) return refusal;
      // A job that cancels, closes or deletes: the final button is refused until the owner says "Cancel it".
      const gate = closedGate();
      const click = CLICKS.has(String(input.action ?? ''));
      if (gate && click && ACCOUNT_FINAL_CLICK.test(String(input.text ?? ''))) return ACCOUNT_GATE_REFUSAL;
      // Clicks carry the pay-button rule (and a closed gate's button) into Chrome, where the real element's
      // label is checked again.
      const guard = gate ? `(?:${PAYMENT_CLICK.source})|(?:${ACCOUNT_FINAL_CLICK.source})` : PAYMENT_CLICK.source;
      const guarded = input.action === 'click' || input.action === 'click_at' || input.action === 'real_click'
        ? { ...input, guard }
        : input.action === 'real_type' ? { ...input, fieldGuard: PAYMENT_FIELD.source } : input;
      noteStep(true);
      let out: Awaited<ReturnType<typeof t.handler>>;
      try { out = await t.handler(guarded, { ...(context ?? { groupKey: 'booking' }), groupKey: 'booking' }); } finally { noteStep(false); }
      if (!bookingWindowOpen()) {
        // A step that was still loading when Stop landed can open the job's tab after the run closed it: close it again.
        if (runWasStopped()) {
          await (bookingDeps().closeTab ?? (async () => releaseGroupTab('booking')))().catch(() => {});
          return 'Stopped by the owner. Do nothing else.';
        }
        return 'The browser run is over. Do nothing else: return your JSON result now.';
      }
      // After the step: a bot check, checkout, or a page off the job's site hands over.
      let flags: Flags = {};
      try { flags = (await pageFlags()) as Flags; } catch { flags = {}; }
      const after = afterStep(flags, guardInfo);
      const said = gate ? gateMessage(out) : out;
      if (!after) return said;
      if (after.end) endBrowserWindow(after.say);
      return `${typeof said === 'string' ? clipUntrusted(said, 1500) : JSON.stringify(said).slice(0, 1500)}\n\n${after.say}`;
    },
  }));

/** The clicks that are named first. */
const CLICKS = new Set(['click', 'click_at', 'real_click', 'submit_form']);
/** The real element a click would hit: role, name, visible matches (extension describe_target), in the job's own tab
 * only, never the tab in front (that one is the owner's). No job tab: no name, so the click is refused. */
const ownDescribe = async (input: Record<string, unknown>) => quietCommandInGroupTab('booking', 'describe_target', { selector: input.selector, text: input.text, index: input.index, x: input.x, y: input.y });
let describeTarget: (input: Record<string, unknown>) => Promise<unknown> = ownDescribe;
/** Tests: what the page says a click would hit (null puts the real one back). */
export function setDescribeTarget(f: ((input: Record<string, unknown>) => Promise<unknown>) | null): void { describeTarget = f ?? ownDescribe; }

/** The store's own Add to cart (or bag, basket) button. */
export const ADD_TO_CART = /\badd(?:\s+(?:it|item|this))?\s+to\s+(?:cart|bag|basket|trolley)\b/i;

/** Where the job's page is now (extension page_flags: address, title, and bot-check yes/no only), from its own tab. */
const ownFlags = async () => quietCommandInGroupTab('booking', 'page_flags', {});
let pageFlags: () => Promise<unknown> = ownFlags;
/** Tests: what the page says it is (null puts the real one back). */
export function setPageFlags(f: (() => Promise<unknown>) | null): void { pageFlags = f ?? ownFlags; }
