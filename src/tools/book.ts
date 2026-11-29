// book_appointment (registered under `actions`, admin/DM only): "book my haircut", "get me a dentist cleaning".
// Picks who (the owner's own history: earlier calls, their booking texts and emails, their regular place, their
// contacts) and when (open windows on their calendar), then stages one proposal (a call errand, or the provider's
// booking site) that runs only on the owner's own "go". Nothing is called or booked here. src/offer-to-book.ts.
import type { ToolDef, ToolContext } from './index.js';
import { bookOnAsk } from '../offer-to-book.js';

export const bookTools: ToolDef[] = [
  {
    definition: {
      name: 'book_appointment',
      description: 'Book an appointment the owner asked for (haircut, salon, dentist, doctor, flu shot, car service, vet, massage, dinner table, a contractor\'s quote visit). It finds who they usually go to and open times on their calendar, then stages ONE proposal (a call, or the booking site) and returns the exact text to show them: it runs only when they reply go. USE WHEN they say "book my haircut", "get me in at the dentist", "make a vet appointment". who = a name or number only if they said one. when = their words for a time only if they gave one. personal_ok = true only if they said the person is OK getting a call. Never call it for an appointment they only mentioned in passing.',
      input_schema: {
        type: 'object' as const,
        properties: {
          what: { type: 'string', description: 'What to book, in their words, e.g. "haircut", "teeth cleaning".' },
          task_id: { type: 'number', description: 'The open task it is for, if one was named.' },
          who: { type: 'string', description: 'Who or where, only if they said ("Example Barber Shop", "Sam", a phone number).' },
          when: { type: 'string', description: 'When, only if they said ("Saturday morning", "after 5 Tuesday").' },
          personal_ok: { type: 'boolean', description: 'True only when they said the person whose own phone it is is OK getting a call.' },
        },
        required: ['what'],
      },
    },
    handler: async (input, context?: ToolContext) => {
      if (context?.groupKey === 'family') return 'Bookings for the family go through ask_owner.';
      const { what, task_id, who, when, personal_ok } = input as { what?: string; task_id?: number; who?: string; when?: string; personal_ok?: boolean };
      if (!what?.trim()) return 'needs "what" to book.';
      return bookOnAsk({ what, ...(task_id ? { task_id } : {}), ...(who ? { who } : {}), ...(when ? { when } : {}), personal_ok: personal_ok === true });
    },
  },
];
