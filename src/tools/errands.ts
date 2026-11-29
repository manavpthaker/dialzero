// Agent-facing errand tools (docs/ERRANDS.md). Registered under the `actions`
// key, so they're admin/DM only, like the rest of the go-gate. The errand
// itself only starts from confirm_action ("go #action:N") via the `errand`
// executor in actions.ts; start_errand just stages the proposal.

import { proposalText } from '../lib/proposal-text.js';
import { linkFamilyRequest } from '../family-requests.js';
import type { ToolDef, ToolContext } from './index.js';
import { proposeAction, getAction, getErrand, listErrands } from '../db.js';
import { ownerAskedForCall } from '../lib/owner-request.js';
import { decideGo } from '../lib/go-policy.js';
import { toDialable, isFictionalNumber, isPhoneConfigured } from '../phone.js';
import { checkActionsEnabled } from '../lib/spend-cap.js';
import { prepareErrand, addErrandNote, extendErrand, cancelErrand, describeErrand, errandsEnabled, startCallNow, isOpenAt, nextOpenTime } from '../errands.js';
import { fmtWhen } from '../lib/job-updates.js';
import { getBotName } from '../config.js';

// Mirrors errands.ts MAX_TARGETS. Not imported: tool descriptions are built at
// module load, and errands.ts -> phone.ts -> ... -> tools/index.ts is a cycle,
// so the imported binding can still be uninitialized here.
const MAX_TARGETS = 3;

function dmFormat(id: number, summary: string): string {
  return proposalText(id, summary);
}

// The check lives in lib/owner-request.ts (shared with book_online); kept
// exported here for existing callers and tests.
export { ownerAskedForCall };

const HOURS_SCHEMA = {
  type: 'array',
  description: 'Their opening hours (look them up with web_search, e.g. Google/Yelp/their site). The assistant only calls while they are open. Example: [{"days":"Tue-Sun","open":"5pm","close":"9:30pm"}]. Omit only if you truly cannot find them.',
  items: {
    type: 'object',
    properties: { days: { type: 'string', description: '"Mon-Fri", "Sat,Sun", "daily".' }, open: { type: 'string', description: '"9am", "17:00".' }, close: { type: 'string' } },
    required: ['days', 'open', 'close'],
  },
};

export const errandTools: ToolDef[] = [
  {
    definition: {
      name: 'start_errand',
      description: `Stage an errand: a goal the bot works on by itself over hours or days, calling businesses on the owner's behalf until it's done. The owner approves the whole plan ONCE ("go #action:N"); after that the bot calls ONLY the listed targets, shares ONLY what "share" lists, retries and falls back to backups, and reports in the check-in. USE WHEN the owner wants something done that takes calling around or following up ("get the car's oil changed this week", "find out if the pharmacy has my refill"). For a single call the owner asked for themselves, use call_now. For a reservation or appointment that can be made online, use book_online first.
BEFORE calling this, research: use web_search / fetch_url to find 1-${MAX_TARGETS} real businesses with their phone numbers (first choice, then backups), check their hours, and check the owner's calendar for a workable time. Never invent a number. Only call businesses; a person's number needs their OK to get a call from the assistant (pass personal_ok only if the owner confirms that).
"share" must list the actual details the caller may give out, with values (e.g. "Name: Alex Rivera; cell 212-555-2368; car: 2019 Honda Civic"). Allowed by default: name, cell, email, home address, car details — include only what this errand needs. Never card, bank, SSN, passwords.
After calling this, DM the owner the exact text returned.`,
      input_schema: {
        type: 'object' as const,
        properties: {
          goal: { type: 'string', description: 'What must get done, in plain words, e.g. "Book an oil change for the 2019 Honda Civic".' },
          targets: {
            type: 'array',
            description: `1-${MAX_TARGETS} businesses to call, in order (first choice, then backups).`,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                phone: { type: 'string', description: 'US phone number as found (any format).' },
                hours: HOURS_SCHEMA,
              },
              required: ['name', 'phone'],
            },
          },
          share: { type: 'string', description: 'Exactly what the caller may tell them, with values.' },
          window: { type: 'string', description: 'What to aim for, e.g. "Wed or Thu after 3pm" or "Saturday 7-8pm". Optional.' },
          deadline: { type: 'string', description: 'YYYY-MM-DD (local) by which it must be done. Optional.' },
          max_calls: { type: 'number', description: 'Max calls in total (default 4, max 8).' },
          keep_transcript: { type: 'boolean', description: 'True only if the owner asked to keep word-for-word call records. Default false (outcome only).' },
          personal_ok: { type: 'boolean', description: 'True only when a target is a person (not a business) and the owner confirmed they are OK getting a call from the assistant.' },
        },
        required: ['goal', 'targets', 'share'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const enabled = checkActionsEnabled();
      if (!enabled.ok) return enabled.reason!;
      if (!errandsEnabled()) return 'Errands are switched off (ERRANDS_ENABLED=false).';
      if (!isPhoneConfigured()) return 'Phone calling is not set up on this machine, so errands cannot run.';
      const prepared = prepareErrand(input);
      if ('error' in prepared) return `Not proposed: ${prepared.error}`;
      const id = proposeAction({
        kind: 'errand', tool_name: 'errand',
        summary: prepared.summary,
        payload_json: JSON.stringify(prepared.payload),
        estimated_cost_cents: null, reversible: false, category: 'errand',
        created_by_group: context?.groupKey || 'admin',
      });
      return dmFormat(id, getAction(id)!.summary);
    },
  },
  {
    definition: {
      name: 'call_now',
      description: `Place a phone call RIGHT NOW because the owner asked for it themselves ("call the town public works office and leave a message", "call the dentist and move my cleaning"). No "go" needed: their message is the approval. Say in one short line that you're calling; the result comes back to them by text when the call ends (or if no one picks up).
Requirements, or it refuses:
- owner_request: their exact words asking for the call, copied from their message (this message or one in the last 30 minutes).
- A REAL number. Get it from what they said or their contacts (find_person); otherwise LOOK IT UP YOURSELF with web_search (try 2-3 phrasings, prefer the official site, fetch_url it if needed) and pass the page in number_source. Pick the department that handles their issue, not a main switchboard, when the site lists one. Never guess or invent a number, and only ask them after your searches come up empty.
- Businesses only. Calling a person in the owner's contacts needs the owner's OK that they're fine getting a call from the assistant: ask once, and when the owner says yes, call again with personal_ok: true.
- share: only what the call needs, with values (e.g. "Address 12 Oak St; cell 212-555-2368").
Use start_errand instead when it will take calling around or several tries over days, and propose_action with place_call when the call is YOUR idea, not their request.`,
      input_schema: {
        type: 'object' as const,
        properties: {
          owner_request: { type: 'string', description: "The owner's exact words asking for the call." },
          name: { type: 'string', description: 'Who is being called, e.g. "Springfield Public Works".' },
          phone: { type: 'string', description: 'Their real phone number.' },
          number_source: { type: 'string', description: 'Where the number came from: "owner", "contacts", or the URL you found it on.' },
          goal: { type: 'string', description: 'What the call must get done, in one sentence.' },
          share: { type: 'string', description: 'Exactly what the caller may tell them, with values.' },
          keep_transcript: { type: 'boolean', description: 'True only if the owner asked to keep a word-for-word record.' },
          personal_ok: { type: 'boolean', description: 'True only when the number is a person in the owner\'s contacts and the owner said in this conversation they are OK getting a call from the assistant.' },
          hours: HOURS_SCHEMA,
        },
        required: ['owner_request', 'name', 'phone', 'number_source', 'goal'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const i = input as { owner_request: string; name: string; phone: string; number_source: string; goal: string; share?: string; keep_transcript?: boolean; personal_ok?: boolean; hours?: unknown };
      const enabled = checkActionsEnabled();
      if (!enabled.ok) return enabled.reason!;
      if (!errandsEnabled() || !isPhoneConfigured()) return 'Phone calling is not set up on this machine.';
      if (!ownerAskedForCall(String(i.owner_request ?? ''), context)) {
        return 'Not calling: I can only skip the "go" step when owner_request is the owner\'s exact words asking for a call. Use propose_action with place_call instead.';
      }
      // A call that pays for something waits for the owner's confirm code (lib/spend-confirm.ts), never just their ask.
      if (decideGo({ tool: 'place_call', context, asked: true, staged: { tool_name: 'place_call', summary: `Call ${i.name}: ${i.goal}`, payload_json: JSON.stringify({ goal: i.goal, share: i.share ?? '' }) } }).run === 'go') {
        return 'Not calling yet: this call pays for something, so it needs the owner\'s confirm code. Use propose_action with place_call (with estimated_cost_cents); a code is texted to them and only that code starts it.';
      }
      const src = String(i.number_source ?? '').trim();
      if (!src) return 'Not calling: say where the number came from (number_source).';
      const dial = toDialable(String(i.phone ?? ''));
      if (!dial) return `Not calling: "${i.phone}" is not a US number the bot can call.`;
      if (isFictionalNumber(dial)) return `Not calling: ${i.phone} is a made-up 555-01xx number. Look up the real number or ask the owner for it.`;
      // Already calling them? A second request ("call them again", "leave a
      // voicemail") goes to that errand instead of dialing the same number twice.
      // Same place by number, or by name (a hotel's reservations line vs its front desk).
      const placeWords = (n: string) => new Set(n.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !/^(the|hotel|front|desk|reservations?|office|main|line|inc|llc|and|restaurant|store)$/.test(w)));
      const want = placeWords(String(i.name ?? ''));
      const same = listErrands({ open: true, limit: 20 }).find((r) => {
        try {
          return (JSON.parse(r.envelope_json) as { targets: Array<{ phone: string; name?: string }> }).targets.some((t) => {
            if (t.phone.slice(-10) === dial.slice(-10)) return true;
            const have = placeWords(t.name ?? '');
            return [...want].filter((w) => have.has(w)).length >= Math.min(2, want.size) && want.size > 0;
          });
        } catch { return false; }
      });
      if (same) {
        const note = String(i.owner_request).trim();
        if (same.status === 'waiting') extendErrand(same.id, 2, true);
        addErrandNote(same.id, note);
        return `There's already a call set up to ${i.name} for: "${same.goal.slice(0, 300)}". ${same.status === 'waiting' ? `Added the owner's words ("${note}") and it's calling again now.` : `Added the owner's words ("${note}") to it; don't start another.`} Tell the owner in one line what it's for, in those words. Don't invent another purpose.`;
      }
      const prepared = prepareErrand({
        goal: i.goal, targets: [{ name: i.name, phone: dial, hours: i.hours }], share: i.share ?? '', max_calls: 2,
        keep_transcript: i.keep_transcript === true, personal_ok: i.personal_ok === true,
      });
      if ('error' in prepared) return `Not calling: ${prepared.error}`;
      const id = startCallNow(prepared.payload as unknown as Parameters<typeof startCallNow>[0], null);
      linkFamilyRequest(String(i.owner_request), { type: 'errand', id });
      const d = dial.slice(-10);
      const hrs = (prepared.payload as { targets: Array<{ hours?: Parameters<typeof isOpenAt>[0] }> }).targets[0]?.hours;
      if (hrs && !isOpenAt(hrs)) {
        return `${i.name} is closed right now; ${getBotName()} will call when they open (${fmtWhen(nextOpenTime(hrs, new Date(), false))}) [errand #${id}]. Tell the owner that in one short line.`;
      }
      return `Calling ${i.name} (${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}) now [errand #${id}]. Tell the owner in one short line, e.g. "📞 Calling ${i.name} now, I'll text you what they say."${i.keep_transcript ? '' : ' Not keeping a transcript.'}`;
    },
  },
  {
    definition: {
      name: 'list_errands',
      description: 'Show errands and where each one stands. USE WHEN the owner asks about errands ("how\'s the oil change going", "errands", "errand 7"). Pass id for one errand with its recent log.',
      input_schema: {
        type: 'object' as const,
        properties: {
          id: { type: 'number', description: 'One errand, with its log.' },
          include_finished: { type: 'boolean', description: 'Also show recently finished/cancelled errands.' },
        },
        required: [],
      },
    },
    handler: async (input) => {
      const { id, include_finished } = input as { id?: number; include_finished?: boolean };
      if (id) {
        const row = getErrand(id);
        return row ? describeErrand(row, true) : `Errand #${id} not found.`;
      }
      // Practice and test calls (silent) are tests, not the owner's errands.
      const silent = (r: { envelope_json: string }) => { try { return JSON.parse(r.envelope_json).silent === true; } catch { return false; } };
      const rows = listErrands({ open: !include_finished, limit: 30 }).filter((r) => !silent(r)).slice(0, 10);
      return rows.length ? rows.map((r) => describeErrand(r)).join('\n') : 'No open errands.';
    },
  },
  {
    definition: {
      name: 'update_errand',
      description: 'Give a running or stuck errand new instructions from the owner, or allow more calls. USE WHEN the owner answers an errand question or changes it ("errand 7: Thursday works too", "tell them the car is a 2019", "try 3 more times"). A note that answers a blocked errand restarts it. This can NOT add a new number to call or new details to share beyond what was approved — for that, cancel and start a new errand.',
      input_schema: {
        type: 'object' as const,
        properties: {
          id: { type: 'number', description: 'Errand id.' },
          note: { type: 'string', description: 'The owner\'s instruction, in their words.' },
          more_calls: { type: 'number', description: 'Allow this many more calls.' },
          start_over: { type: 'boolean', description: 'With more_calls: go back to the first number on the list.' },
        },
        required: ['id'],
      },
    },
    handler: async (input) => {
      const { id, note, more_calls, start_over } = input as { id: number; note?: string; more_calls?: number; start_over?: boolean };
      const out: string[] = [];
      if (note?.trim()) out.push(addErrandNote(id, note));
      if (more_calls && more_calls > 0) out.push(extendErrand(id, more_calls, !!start_over));
      return out.length ? out.join('\n') : 'Nothing to change: pass a note or more_calls.';
    },
  },
  {
    definition: {
      name: 'cancel_errand',
      description: 'Stop an errand. USE WHEN the owner says to drop or cancel it ("cancel errand 7", "forget the oil change"). For an errand still awaiting approval, use cancel_action on its #action:N instead.',
      input_schema: {
        type: 'object' as const,
        properties: { id: { type: 'number', description: 'Errand id.' } },
        required: ['id'],
      },
    },
    handler: async (input) => cancelErrand(Number((input as { id: number }).id)),
  },
];
