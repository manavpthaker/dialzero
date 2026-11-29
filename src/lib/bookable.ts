// Is this task an appointment the owner would normally call or book online for? Rules only, no model: a kind
// (haircut, dentist, flu shot, oil change...) found in the words, and nothing that says it's some other job about
// that place ("ask the contractor whether they can lower the quote", "send the vaccine record to the school") or
// that it's booked already ("attend the scheduled flu shot").
// Kept free of heavy imports: src/offer-to-book.ts and its tests read it.

/** Minutes after local midnight. */
const H = (h: number, m = 0) => h * 60 + m;
const WEEKEND = [0, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];

/** When this kind of place sees people and the owner is likely free: days of the week, then spans. Earlier groups are preferred. */
export interface SlotGroup { days: number[]; spans: Array<[number, number]> }

export interface BookKind {
  kind: string;
  /** "a haircut": how it reads in a sentence. */
  what: string;
  /** How long the visit takes, and the drive each way. */
  minutes: number;
  travel: number;
  /** Words in a contact's name or company that mean this kind of place ("Example Barber Shop"). */
  provider: RegExp;
  /** The person at the place, as the call asks for them ("another barber there"). */
  staff: string;
  slots: SlotGroup[];
}

/**
 * The owner's weekday work hours (DAY_PLAN_WORK_HOURS, the same setting the day plan uses: "9:00-17:00" by default,
 * "none" for no work hours): appointments go before or after them on weekdays, and in two weekend blocks. Read each
 * time so a change needs no restart.
 */
export function workHours(env: NodeJS.ProcessEnv = process.env): { start: number; end: number } | null {
  const raw = (env.DAY_PLAN_WORK_HOURS ?? '9-17').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'off') return null;
  const m = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return { start: H(9), end: H(17) };
  const start = H(Number(m[1]), Number(m[2] ?? 0));
  const end = H(Number(m[3]), Number(m[4] ?? 0));
  return end > start ? { start, end } : { start: H(9), end: H(17) };
}

type Group = 'after' | 'before' | 'satMorning' | 'weekend' | 'daytime';
function group(g: Group): SlotGroup {
  const w = workHours();
  if (g === 'satMorning') return { days: [6], spans: [[H(8, 30), H(12)]] };
  if (g === 'weekend') return { days: WEEKEND, spans: [[H(9, 30), H(12)], [H(13), H(17)]] };
  // No work hours set: weekdays are open in the daytime.
  if (!w) return g === 'before' ? { days: WEEKDAYS, spans: [[H(8, 30), H(11, 30)]] } : { days: WEEKDAYS, spans: [[H(13), H(17)]] };
  if (g === 'after') return { days: WEEKDAYS, spans: [[w.end + 30, Math.min(w.end + 150, H(20))]] };
  if (g === 'before') return { days: WEEKDAYS, spans: [[Math.max(w.start - 90, H(7)), w.start - 15]] };
  return { days: WEEKDAYS, spans: [[H(13), H(17)]] };
}

interface Rule extends Omit<BookKind, 'slots'> { re: RegExp; needs?: RegExp; groups: Group[] }

const RULES: Rule[] = [
  {
    kind: 'haircut', what: 'a haircut', minutes: 45, travel: 15, staff: 'barber',
    re: /\b(hair ?cuts?|barber(shop)?s?|barber shop|beard trim|trim (my|his|her|their|the kids?['’]?s?) hair|get (my |his |her |their )?hair cut)\b/i,
    provider: /\b(barbers?|barbershop|barber shop|haircuts?|hair|salon|cuts)\b/i,
    groups: ['weekend', 'after'],
  },
  {
    kind: 'salon', what: 'a salon appointment', minutes: 60, travel: 15, staff: 'stylist',
    re: /\b(salon|manicure|pedicure|mani-?pedi|nails done|blowout|hair colou?r|highlights|waxing|eyebrows|threading|facial)\b/i,
    provider: /\b(salon|spa|nails?|beauty|brows?|threading|wax\w*)\b/i,
    groups: ['weekend', 'after'],
  },
  {
    kind: 'dentist', what: 'a dentist appointment', minutes: 60, travel: 15, staff: 'dentist',
    re: /\b(dentist|dental|teeth cleaning|orthodontist)\b/i,
    provider: /\b(dental|dentists?|dentistry|orthodont\w*|smiles?)\b/i,
    groups: ['satMorning', 'before', 'after'],
  },
  {
    kind: 'vaccine', what: 'a flu shot', minutes: 20, travel: 10, staff: 'pharmacist',
    re: /\b(flu shots?|flu vaccines?|vaccin\w*|booster|covid shot|immuniz\w*|shingles shot|tdap)\b/i,
    provider: /\b(pharmacy|pharmacies|drug ?store|apothecary|clinic|medical|pediatrics?|physicians|urgent care)\b/i,
    groups: ['after', 'weekend'],
  },
  {
    kind: 'doctor', what: 'a doctor appointment', minutes: 60, travel: 15, staff: 'doctor',
    re: /\b(doctor|dr\.? [a-z]+|physician|check-?up|annual physical|physical exam|pediatrician|dermatologist|eye exam|optometrist|ophthalmologist|primary care|ob-?gyn|urgent care)\b/i,
    provider: /\b(medical|doctors?|dr|md|clinic|physicians|pediatrics?|family medicine|health|dermatology|optometry|eye care|vision)\b/i,
    groups: ['satMorning', 'before', 'after'],
  },
  {
    kind: 'car', what: 'a car service', minutes: 60, travel: 15, staff: 'service advisor',
    re: /\b(oil change|car service|service the car|get the car serviced|car (inspection|maintenance)|state inspection|tire rotation|rotate (the )?tires|brake (job|check|pads)|wheel alignment)\b/i,
    provider: /\b(auto|automotive|motors|garage|tires?|lube|service center|dealership|car care)\b/i,
    groups: ['satMorning', 'before'],
  },
  {
    kind: 'vet', what: 'a vet appointment', minutes: 45, travel: 15, staff: 'vet',
    re: /\b(vet|veterinarian|veterinary)\b/i,
    provider: /\b(vet|veterinary|animal hospital|animal clinic)\b/i,
    groups: ['satMorning', 'after'],
  },
  {
    kind: 'restaurant', what: 'a dinner reservation', minutes: 90, travel: 20, staff: 'host',
    re: /\b(dinner reservation|reserve a table|book (a )?table|book dinner|table for \d+|restaurant reservation)\b/i,
    provider: /\b(restaurant|cafe|diner|bistro|grill|kitchen|trattoria|tavern|steakhouse|sushi)\b/i,
    groups: [],
  },
  {
    kind: 'massage', what: 'a massage', minutes: 60, travel: 15, staff: 'therapist',
    re: /\b(massage|physical therapy|physio|chiropractor|acupunctur\w*)\b/i,
    provider: /\b(massage|spa|physical therapy|physio\w*|chiropract\w*|acupunct\w*|wellness)\b/i,
    groups: ['weekend', 'after'],
  },
  {
    // A trade coming to the house: only when it's a visit or a quote to set up, not a question about one.
    kind: 'contractor', what: 'a quote visit', minutes: 60, travel: 0, staff: 'tech',
    re: /\b(contractor|plumber|electrician|roofer|hvac|handyman|painter|landscaper|exterminator|pest control|chimney sweep)\b/i,
    needs: /\b(quotes?|estimates?|visit|come (out|by|over)|inspect\w*|look at|appointment|schedule|book|set up)\b/i,
    provider: /\b(contractors?|construction|plumbing|plumbers?|electric\w*|roofing|roofers?|hvac|heating|cooling|handyman|painting|landscaping|pest|exterminat\w*|chimney|home services?)\b/i,
    groups: ['after', 'satMorning'],
  },
];

/** Dinner: Friday and Saturday evenings, then Sunday. */
const DINNER: SlotGroup[] = [{ days: [5, 6], spans: [[H(18), H(20, 30)]] }, { days: [0], spans: [[H(17, 30), H(19, 30)]] }];

/** Another job about the place, not making the appointment. */
const NOT_BOOKING = /\b(ask|whether|reduce|refund|invoice|bill|receipt|records?|forms?|claim|reimburs\w*|insurance|cancel\w*|reschedul\w*|review|pay|paid|submit|upload|forward|reply|email|text|message|pick up|drop off the|return)\b/i;
/** It's already booked: the owner just has to go. */
const ALREADY = /\b(attend|scheduled|booked|confirmed|appointment (is )?(at|on)|go to (the |my )?(appointment|dentist|doctor|barber))\b/i;
/** Work meetings with colleagues are booked on the work calendar, never by phone. */
const WORK = /^\s*work\s*:|\b(jira|confluence|okrs?|qbr|standup|1:1|one-on-one|sprint)\b/i;
/** "Call the dentist" is a call about something; it's a booking only when it says so. */
const CALL_ONLY = /^\s*(call|phone|ring|dial)\b/i;
const SAYS_BOOK = /\b(book|schedule|appointment|appt|make|set up|cleaning|check-?up|reservation|haircut)\b/i;
/** Travel bookings go online, not through a call to a person. */
const TRAVEL = /\b(hotel|flight|airbnb|rental car|campsite|train)\b/i;

export interface Bookable extends BookKind {
  /** Booked already ("attend the scheduled flu shot"): nothing to offer. */
  alreadyBooked: boolean;
}

function toKind(rule: Rule): BookKind {
  const { re: _re, needs: _needs, groups, ...kind } = rule;
  return { ...kind, slots: rule.kind === 'restaurant' ? DINNER : groups.map(group) };
}

/** The appointment a task is about, or null when it isn't one the owner would call or book for. */
export function detectBookable(title: string | null | undefined, description?: string | null): Bookable | null {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  if (!t || WORK.test(t) || TRAVEL.test(t) || NOT_BOOKING.test(t) || (CALL_ONLY.test(t) && !SAYS_BOOK.test(t))) return null;
  const rule = RULES.find((r) => r.re.test(t) && (!r.needs || r.needs.test(t)))
    // The title alone says "Book an appointment": the notes may say with whom.
    ?? (/\b(appointment|book|schedule|make an? appt)\b/i.test(t) ? RULES.find((r) => r.re.test(description ?? '') && (!r.needs || r.needs.test(description ?? ''))) : undefined);
  if (!rule) return null;
  return { ...toKind(rule), alreadyBooked: ALREADY.test(t) };
}

/** A kind by its name ("haircut"), for an offer kept from before. */
export function bookKind(kind: string): Bookable | null {
  const rule = RULES.find((r) => r.kind === kind);
  return rule ? { ...toKind(rule), alreadyBooked: false } : null;
}

/** A task worth offering to book (bookable and not booked yet). */
export function isBookableTask(title: string | null | undefined, description?: string | null): boolean {
  const b = detectBookable(title, description);
  return !!b && !b.alreadyBooked;
}
