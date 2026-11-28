// Live Amtrak status and walk/drive times (src/travel.ts). Registered under the core `web` key:
// owner admin/DM only.
import type { ToolDef } from './index.js';
import { trainStatus, travelTime } from '../travel.js';

export const travelTools: ToolDef[] = [
  {
    definition: {
      name: 'train_status',
      description: 'Live Amtrak status: real departure and arrival times, minutes late, track, where the train is now. USE WHEN: "is my train late", "what time is my train leaving now", "when does 171 get to New York". Take the train number from the calendar or earlier chat. Amtrak only; for commuter rail or others use web_search. Answer from this, never "I don\'t have a live time" without calling it.',
      input_schema: {
        type: 'object' as const,
        properties: {
          train: { type: 'string', description: 'Amtrak train number, e.g. "171".' },
          station: { type: 'string', description: 'The stop the owner cares about, name or code: "Philadelphia", "PHL", "New York".' },
        },
        required: ['train'],
      },
    },
    handler: async (input) => trainStatus(input as { train: string; station?: string }),
  },
  {
    definition: {
      name: 'travel_time',
      description: 'Walking, driving or biking time and distance between two places (OpenStreetMap routing; driving is without traffic; no transit). USE WHEN: "can I walk from the station to the office", "how far is X from Y", "how long to drive to…". from/to: "home" or "work" (the owner\'s saved addresses), an address, or a landmark ("South Station, Boston"). Call this before saying anything is a short walk or N minutes away.',
      input_schema: {
        type: 'object' as const,
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          mode: { type: 'string', enum: ['walk', 'drive', 'bike'], description: 'Leave out for walk and drive both.' },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (input) => travelTime(input as { from: string; to: string; mode?: string }),
  },
];
