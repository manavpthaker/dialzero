// search_items: find a thing on the owner's list, open or closed, by any words in its history (the to-do, the job's ask
// and answers, the proposal, the call's goal, the email subject) or by who it's with. Registered under `actions`
// (admin/DM only); owner only. No model calls (src/items/search.ts).
import type { ToolDef, ToolContext } from './index.js';
import { getOwner } from '../config.js';
import { foundIn, searchItemsHybrid } from '../items/search.js';

const isOwner = (c?: ToolContext) => !!c?.userId && c.userId === getOwner().id;
const STATE_WORD: Record<string, string> = {
  needs_you: 'waiting on you', waiting: 'waiting on someone', working: 'in progress', scheduled: 'scheduled', snoozed: 'snoozed',
  proposed: 'noted, not on your list', done: 'done', dropped: 'stopped', dismissed: 'cleared',
};

export const itemSearchTools: ToolDef[] = [
  {
    definition: {
      name: 'search_items',
      description: `Find things on the owner's list, open or finished: to-dos, website jobs, calls, proposals, email threads, replies owed, by any words in their history or by who they're with ("the gutter quote", "anything with Sam", "what happened with the refund"). Open ones come first. USE WHEN the owner asks whether something is on the list, what happened with an older thing, or to find one by a detail. For the plain list of what's going on now, use whats_going_on. Reply in plain words, one short line per thing, no ids.`,
      input_schema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'The owner\'s words for it: a detail, a company, a person ("mom", "Sam").' },
          limit: { type: 'number', description: 'Most results (default 8).' },
        },
        required: ['query'],
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can search their list.';
      const q = String((input as { query?: string }).query ?? '').trim();
      if (!q) return 'Say what to look for.';
      const limit = Math.max(1, Math.min(20, Number((input as { limit?: number }).limit) || 8));
      const hits = await searchItemsHybrid(q, { limit });
      if (!hits.length) return `Nothing on the list matches "${q}".`;
      return hits.map((h) => {
        const where = foundIn(h, q, 1)[0];
        return `- ${h.title} (${STATE_WORD[h.state] ?? h.state})${where ? ` — ${where.where}: ${where.quote}` : ''}`;
      }).join('\n');
    },
  },
];
