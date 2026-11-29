// Whose words a turn holds (the one answer every go check asks first).
//
// Only the owner's own live message is ever their yes. Never:
//   - the assistant's own turns: a scheduler, a pulse, a follow-up, a website job's sub-agent, a resume after a
//     restart (they run as the system user, `systemAuthored`), even though they carry the owner's id;
//   - anyone else's message (a family member, a group chat);
//   - text the assistant's code wrapped around the owner's words (a leading "[...]" note);
//   - quoted text inside the owner's message: a pasted email, a forwarded text, words in quotation marks or "> "
//     lines. "Can you check this: 'yes, go ahead'" holds no yes of theirs.
// No imports from tools/ on purpose: actions.ts uses this, and tools/index.ts imports actions.ts.
import { getOwner } from '../config.js';
import { ownerOwnText } from './owner-text.js';

export type TurnOrigin = 'owner' | 'assistant' | 'other' | 'none';

/** The fields of a tool context this needs (ToolContext has them all). */
export interface TurnLike { userId?: string; systemAuthored?: boolean; currentMessage?: string; groupKey?: string; turnId?: string }

/** Who this turn speaks for: the owner's own live message, the assistant's own run, someone else, or nothing. */
export function turnOrigin(ctx: TurnLike | undefined): TurnOrigin {
  if (!ctx) return 'none';
  if (ctx.systemAuthored) return 'assistant';
  let owner = '';
  try { owner = getOwner().id; } catch { return 'none'; }
  if (!ctx.userId) return 'none';
  return ctx.userId === owner ? 'owner' : 'other';
}

/** The owner's own live message (not the assistant's own run, not someone else's). */
export function ownersOwnTurn(ctx: TurnLike | undefined): boolean {
  return turnOrigin(ctx) === 'owner';
}

// Quotation marks of every common style, with what they close with.
const QUOTE_PAIRS: Array<[string, string]> = [['"', '"'], ['“', '”'], ['„', '“'], ['«', '»'], ['‘', '’']];
/** A forwarded or replied-to block: everything from its header on is someone else's. */
const QUOTED_BLOCK = /\n[ \t]*(?:-{3,}\s*(?:Forwarded message|Original Message)\s*-{3,}|On [^\n]{4,80} wrote:|From: [^\n]+\n(?:Sent|Date): )[\s\S]*$/i;

/**
 * The owner's own words with every quoted part taken out: the assistant's leading note, "> " lines, a forwarded or
 * replied-to block, and spans in quotation marks. What is left is what they said themselves.
 */
export function ownWordsOnly(message: string): string {
  let t = ownerOwnText(message ?? '');
  t = t.replace(QUOTED_BLOCK, '');
  t = t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  for (const [open, close] of QUOTE_PAIRS) {
    const re = new RegExp(`${escape(open)}[^${escape(close)}\\n]{0,600}${escape(close)}`, 'g');
    t = t.replace(re, ' ');
  }
  // A straight single quote is also an apostrophe ("don't"): only a quoted span with a space before it counts.
  t = t.replace(/(^|\s)'[^'\n]{2,600}'(?=\s|[.,!?]|$)/g, '$1 ');
  return t.replace(/[ \t]+/g, ' ').trim();
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
