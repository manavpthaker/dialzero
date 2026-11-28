// The owner's view of the job tracker (src/jobs.ts): what's going on, stop one,
// answer one that's waiting on them. Registered under `actions` (admin/DM only).

import type { ToolDef, ToolContext } from './index.js';
import { getOwner } from '../config.js';
import { describeOpenItems, describeItem, stopItem, answerItem, changeItem, doneItem, undoItem } from '../jobs.js';
import { ownerWordsFor } from '../lib/redact.js';

const isOwner = (c?: ToolContext) => !!c?.userId && c.userId === getOwner().id;

export const jobTools: ToolDef[] = [
  {
    definition: {
      name: 'whats_going_on',
      description: `Everything you're doing or keeping an eye on for the owner, across website jobs, calls, emails and follow-ups, grouped: waiting on them, working on, keeping an eye on, finished lately. USE WHEN they asks "what are you working on", "how's X going", "anything waiting on me", "status". Reply in plain words, one short line per item, no numbers or ids, waiting-on-them first.`,
      input_schema: {
        type: 'object' as const,
        properties: { which: { type: 'string', description: 'Optional: the owner\'s words for ONE job ("the halloween thing"). Returns that job step by step (its journal / call log), including ones finished this week. Blank = the whole list.' } },
      },
    },
    handler: async (input) => {
      const w = String((input as { which?: string }).which ?? '').trim();
      return w ? describeItem(w) : describeOpenItems();
    },
  },
  {
    definition: {
      name: 'stop_job',
      description: 'Stop something you are doing for the owner, right now (a website job mid-run, a call errand, a follow-up). It closes on their list and everything working on it stops. USE WHEN they say stop / cancel / never mind / forget it about something in progress. "which" = their words for it (e.g. "the gutter calls"); blank if only one thing is going. Reply with the one line it returns.',
      input_schema: {
        type: 'object' as const,
        properties: { which: { type: 'string', description: 'Their words for the job, e.g. "the plaud thing".' } },
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can stop jobs.';
      return stopItem(String(input.which ?? ''));
    },
  },
  {
    definition: {
      name: 'answer_job',
      description: 'Pass the owner\'s answer to a job that is waiting on them (a code a site texted them, "done, I logged in", a choice). USE WHEN their message answers something listed under "Waiting on the owner". "answer" = their message as written; "which" = their words for the job, blank if only one is waiting. The job picks back up right away.',
      input_schema: {
        type: 'object' as const,
        properties: {
          answer: { type: 'string', description: "Their message, as written (e.g. '482913' or 'logged in')." },
          which: { type: 'string', description: 'Which job, in their words. Blank if only one is waiting.' },
        },
        required: ['answer'],
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can answer for a job.';
      // The model saw the owner's code masked (src/lib/redact.ts); their own message carries it.
      return answerItem(String(input.which ?? ''), ownerWordsFor(String(input.answer ?? ''), context?.currentMessage));
    },
  },
  {
    definition: {
      name: 'change_job',
      description: 'Change something already in progress for the owner (a website job, a call errand) without starting over. USE WHEN they add to or change a running job: "actually make it 7:30", "skip the export, just cancel", "also ask about Saturday", "use my work email for that". "which" = their words for the job (blank if only one is going); "change" = what to do differently, in their words. Not for answering a question the job asked them (that is answer_job), and not for a brand-new request.',
      input_schema: {
        type: 'object' as const,
        properties: {
          which: { type: 'string', description: 'Their words for the job, e.g. "the roofer calls". Blank if only one thing is going.' },
          change: { type: 'string', description: 'What should change, in their words.' },
        },
        required: ['change'],
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can change jobs.';
      return changeItem(String(input.which ?? ''), String(input.change ?? ''));
    },
  },
  {
    definition: {
      name: 'mark_done',
      description: 'The owner says something on their list is finished ("the roof quote is done", "X done", "that\'s handled"). It closes on their list and anything still working on it stops. For a task (a to-do) use complete_task instead. "which" = their words for it; blank if only one thing is open. Reply with the one line it returns.',
      input_schema: {
        type: 'object' as const,
        properties: { which: { type: 'string', description: 'Their words for it, e.g. "the gutter calls".' } },
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can mark things done.';
      return doneItem(String(input.which ?? ''));
    },
  },
  {
    definition: {
      name: 'undo_done',
      description: 'Undo the owner\'s latest close on their list (a done, a stop or a clear) from the last 7 days: it comes back exactly as it was, with the work under it. USE WHEN they say "undo that", "bring it back", "I didn\'t mean to stop that". "which" = their words for it; blank = the latest one.',
      input_schema: {
        type: 'object' as const,
        properties: { which: { type: 'string', description: 'Their words for it; blank for the latest close.' } },
      },
    },
    handler: async (input, context) => {
      if (!isOwner(context)) return 'Only the owner can undo.';
      return undoItem(String(input.which ?? ''));
    },
  },
];
