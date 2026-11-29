// The day plan by text (`day-plan` key, calendar module, the owner's admin/DM chat): the fitted day
// (src/day-fit.ts), moves on a task in it, "not for me" on an event (src/agenda-moves.ts), and breaking a task into
// steps or merging two (src/loop-moves.ts). Done, not mine and drop stay with complete_task / clear_item / mark_done.
// Nothing here messages anyone or changes the calendar: moving a meeting is a drafted note the owner approves.

import type { ToolDef, ToolContext } from './index.js';
import { ownersOwnTurn } from '../lib/turn-origin.js';
import { getTaskById, snoozeTask } from '../db.js';
import { addDays, clock, localAt, whenLine, ymdOf } from '../lib/day-clock.js';

const NOT_OWNER = 'Only the owner can change their day plan, on their own message.';
const taskKey = (id: unknown) => `task:${Math.floor(Number(id))}`;
const bad = (err: unknown) => {
  const m = err instanceof Error ? err.message : String(err);
  return m === 'not_open' ? "That task isn't open (or isn't dated or flagged, so it isn't in the plan)." : m === 'bad_start' ? 'That time didn\'t read as a time. Pass an ISO time with the local offset.' : `Couldn't do that: ${m.slice(0, 120)}`;
};

export const dayPlanTools: ToolDef[] = [
  {
    definition: {
      name: 'plan_my_day',
      description: 'The owner\'s day, fitted: calendar events fixed, their open dated or urgent tasks placed into free windows (work tasks in work hours, calls in business hours, errands and home jobs in daytime on days off), what won\'t fit, and what\'s kept off on purpose (watch items, events, waiting on someone). Placements are kept so the plan holds still. USE WHEN they ask "plan my day", "make it fit", "what does today look like with my tasks", "when can I do X", "do I have time for…". Reply with the few lines that matter, not the whole list. replan=true starts over (everything not locked placed again).',
      input_schema: {
        type: 'object' as const,
        properties: {
          days: { type: 'number', description: 'How many days to show, from today (1-7, default 3). The plan always looks a week ahead.' },
          replan: { type: 'boolean', description: 'Start over: unlocked placements are placed again, most urgent first.' },
        },
      },
    },
    handler: async (input, context?: ToolContext) => {
      const { days, replan } = input as { days?: number; replan?: boolean };
      const f = await import('../day-fit.js');
      const nowMs = Date.now();
      let s;
      let head = '';
      if (replan) {
        if (!ownersOwnTurn(context)) return NOT_OWNER;
        const r = await f.replan(nowMs);
        s = r.schedule;
        head = 'Replanned.\n';
      } else s = await f.schedule(7, nowMs);
      return head + f.planText(s, Math.min(Math.max(Math.round(days ?? 3) || 3, 1), 7), nowMs);
    },
  },
  {
    definition: {
      name: 'move_task',
      description: 'Move one task in the owner\'s fitted day. action: fit_next (next open window, ahead of the rest), tomorrow (not before tomorrow), at (lock it at a time; pass at), off (keep it off the schedule; it stays a task), lock / unlock (keep it where it is, or let it move), focus (a focus block, default 25 min; pass minutes), later (put it off: pass later = tonight | tomorrow | weekend | nextweek | YYYY-MM-DD; reminders wait until then, the due date doesn\'t move). USE WHEN they say "fit X in today", "do X at 3", "push X to tomorrow", "later on X", "not now", "give me 25 minutes on X". For done / not mine / drop use complete_task or clear_item instead.',
      input_schema: {
        type: 'object' as const,
        properties: {
          task_id: { type: 'number', description: 'The task id (the N in [task #N] from plan_my_day or list_tasks).' },
          action: { type: 'string', enum: ['fit_next', 'tomorrow', 'at', 'off', 'lock', 'unlock', 'focus', 'later'] },
          at: { type: 'string', description: 'For action=at: ISO time with the local offset.' },
          later: { type: 'string', description: 'For action=later: tonight | tomorrow | weekend | nextweek | YYYY-MM-DD.' },
          minutes: { type: 'number', description: 'For action=focus: how long (default 25).' },
        },
        required: ['task_id', 'action'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      if (!ownersOwnTurn(context)) return NOT_OWNER;
      const { task_id, action, at, later, minutes } = input as { task_id: number; action: string; at?: string; later?: string; minutes?: number };
      const key = taskKey(task_id);
      const f = await import('../day-fit.js');
      const nowMs = Date.now();
      try {
        switch (action) {
          case 'fit_next': return (await f.fitTask(key, nowMs)).line;
          case 'tomorrow': return (await f.moveTask(key, 'tomorrow', nowMs)).line;
          case 'off': return (await f.moveTask(key, 'none', nowMs)).line;
          case 'at': if (!at) return 'Pass at (an ISO time).'; return (await f.moveTask(key, at, nowMs)).line;
          case 'lock': return (await f.lockTask(key, true, nowMs)).line;
          case 'unlock': return (await f.lockTask(key, false, nowMs)).line;
          case 'focus': return (await f.focusBlock(key, Math.min(Math.max(Math.round(minutes ?? 25) || 25, 10), 180), nowMs)).line;
          case 'later': {
            const m = await import('../agenda-moves.js');
            const t = getTaskById(Math.floor(Number(task_id)));
            if (!t || !['open', 'in_progress', 'waiting'].includes(t.status)) return "That task isn't open.";
            const until = m.laterUntil(later ?? '', nowMs);
            if (until == null) return 'Later when? tonight, tomorrow, weekend, nextweek or a day (YYYY-MM-DD).';
            snoozeTask(t.id, new Date(until).toISOString(), { by: 'owner', source: 'chat', reason: `later: ${later}`, ownWords: true });
            const n = m.noteLater(t.id);
            return `${t.title}: later, ${whenLine(until, nowMs)}.${n >= 3 ? ` ${m.STILL_WANT}` : ''}`;
          }
          default: return `Unknown action "${action}".`;
        }
      } catch (err) { return bad(err); }
    },
  },
  {
    definition: {
      name: 'not_for_me',
      description: 'Hide a calendar event from the owner\'s day plan and clash lines ("that\'s not for me", "ignore the all-hands", "hide every standup"). It never declines the invite or changes the calendar; to decline or tell the organizer, draft a message and propose it. mode: one_date (default; that date only), every_date (the whole series), show_again (undo), duplicate (the event is a copy of another at the same time: hide the copy), keep_both (two events at the same time really are two: stop asking).',
      input_schema: {
        type: 'object' as const,
        properties: {
          title: { type: 'string', description: 'A few words of the event\'s title.' },
          date: { type: 'string', description: 'YYYY-MM-DD of the date meant. Default: the next one.' },
          mode: { type: 'string', enum: ['one_date', 'every_date', 'show_again', 'duplicate', 'keep_both'] },
        },
        required: ['title'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      if (!ownersOwnTurn(context)) return NOT_OWNER;
      const { title, date, mode = 'one_date' } = input as { title: string; date?: string; mode?: string };
      const nowMs = Date.now();
      const today = ymdOf(nowMs);
      const from = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : today;
      const { dayEvents } = await import('../day-events.js');
      const r = await dayEvents(new Date(localAt(from, 0)), new Date(localAt(addDays(from, date ? 1 : 14), 0)));
      if (!r.ok) return "The calendar didn't load, so I can't tell which event that is.";
      const m = await import('../agenda-moves.js');
      const e = m.findEvent(r.events.filter((x) => !date || (x.allDay ? x.start.slice(0, 10) : ymdOf(Date.parse(x.start))) === date), title);
      if (!e) return `No event like "${title}" on the calendar${date ? ` on ${date}` : ' in the next two weeks'}.`;
      const when = e.allDay ? e.start.slice(0, 10) : `${ymdOf(Date.parse(e.start))} ${clock(Date.parse(e.start))}`;
      const c = await import('../clash-fix.js');
      switch (mode) {
        case 'every_date': m.hideEvent(e, true, nowMs); return `Hidden: every "${e.title}". It stays on your calendar; it's just off your plan.`;
        case 'show_again': { const n = m.unhideEvent(e, false) + m.unhideEvent(e, true); c.showCopy(e.title, e.start); return n ? `"${e.title}" is back on your plan.` : `"${e.title}" wasn't hidden.`; }
        case 'duplicate': c.hideCopy(e.title, e.start); return `Treating "${e.title}" (${when}) as a copy: it's off your plan and clash lines. Your calendar is unchanged.`;
        case 'keep_both': {
          const fixes = (await c.upcomingFixes(nowMs)).filter((f) => f.dup && (f.move.title === e.title || f.keep.title === e.title));
          for (const f of fixes) c.keepBoth(f.key);
          return fixes.length ? 'Got it: two separate things. I won\'t ask again.' : 'No doubled appointment to keep.';
        }
        default: m.hideEvent(e, false, nowMs); return `Hidden: "${e.title}" (${when}). It stays on your calendar; it's just off your plan.`;
      }
    },
  },
  {
    definition: {
      name: 'break_into_steps',
      description: 'Break one of the owner\'s open tasks into 3 to 5 steps. Without steps: drafts them and adds NOTHING; show the draft and ask which to keep. With steps (only the ones the owner kept, in their words or as drafted): each becomes its own task pointing back at this one. USE WHEN they say "break X into steps", "what are the steps for X", then "keep 1, 2 and 4" / "yes, add them".',
      input_schema: {
        type: 'object' as const,
        properties: {
          task_id: { type: 'number', description: 'The task id.' },
          steps: { type: 'array', items: { type: 'string' }, description: 'Only after the owner said which to keep: the kept steps.' },
        },
        required: ['task_id'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const { task_id, steps } = input as { task_id: number; steps?: string[] };
      const lm = await import('../loop-moves.js');
      const id = Math.floor(Number(task_id));
      if (Array.isArray(steps) && steps.length) {
        if (!ownersOwnTurn(context)) return NOT_OWNER;
        return lm.addSteps(id, steps).line;
      }
      const d = await lm.draftSteps(id);
      if (!d.ok) return d.line ?? "Couldn't draft steps.";
      return `Draft steps (nothing added yet; ask which to keep):\n${d.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
    },
  },
  {
    definition: {
      name: 'merge_tasks',
      description: 'Fold one open task into another ("these are the same thing", "merge X into Y"): the first closes as merged, the second keeps a note of it. Without into_task_id, lists open tasks that look like the same thing so you can ask which.',
      input_schema: {
        type: 'object' as const,
        properties: {
          from_task_id: { type: 'number', description: 'The task that goes away.' },
          into_task_id: { type: 'number', description: 'The task that stays.' },
        },
        required: ['from_task_id'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      const { from_task_id, into_task_id } = input as { from_task_id: number; into_task_id?: number };
      const lm = await import('../loop-moves.js');
      const from = Math.floor(Number(from_task_id));
      if (!into_task_id) {
        const g = lm.similarOpen(from);
        return g.length ? `Looks like: ${g.map((t) => `#${t.id} ${t.title}`).join('; ')}. Ask which to merge into.` : 'No open task looks like the same thing.';
      }
      if (!ownersOwnTurn(context)) return NOT_OWNER;
      try { return lm.mergeLoop(from, Math.floor(Number(into_task_id))); } catch (err) { return err instanceof Error && err.message === 'bad_merge' ? "Can't merge into that one (it isn't open, or it's the same task)." : bad(err); }
    },
  },
];
