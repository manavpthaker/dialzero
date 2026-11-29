// Booking confirmations and reminders, read for who the owner books with. A booking platform's text like
// "You have an appointment with Sam Lee on Tue, 10/13/26 at 3:00 PM ... book.thecut.co/SamLee" carries the
// provider, the booking link, the kind and the date in one line.
// Rules only, no model. Kept light (no db): the scanner (src/provider-evidence.ts) stores what this finds.

import { localDayStartUtc, localYmd } from './time.js';

export interface Platform {
  name: string;
  /** The text is from (or about) this platform. */
  re: RegExp;
  /** A page the owner can book on again (not a one-time "view your appointment" link). */
  link: RegExp | null;
  /** The kind when the platform only does one thing (theCut is barbers). */
  kind?: string;
  /** Its mail domain: a booking email comes from here (Square sends as the business, from squareup.com). */
  domain: string;
}

export const PLATFORMS: Platform[] = [
  { name: 'theCut', domain: 'thecut.co', re: /\bthecut\b|thecut\.co\b/i, link: /\b(?:https?:\/\/)?book\.thecut\.co\/[A-Za-z0-9_.-]+/i, kind: 'haircut' },
  { name: 'Booksy', domain: 'booksy.com', re: /\bbooksy\b/i, link: /\b(?:https?:\/\/)?(?:[a-z]+\.)?booksy\.com\/[a-z]{2}-[a-z]{2}\/\d+[^\s<>")\]]*/i },
  { name: 'Square', domain: 'squareup.com', re: /\bsquare ?appointments\b|squareup\.com\/appointments|book\.squareup\.com|\.square\.site\b/i, link: /\b(?:https?:\/\/)?(?:book\.squareup\.com\/appointments\/[^\s<>")\]]+|squareup\.com\/appointments\/book\/[^\s<>")\]]+|[a-z0-9-]+\.square\.site[^\s<>")\]]*)/i },
  { name: 'Vagaro', domain: 'vagaro.com', re: /\bvagaro\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?vagaro\.com\/(?!.*(?:cancel|confirm))[a-z0-9]+(?:\/[^\s<>")\]]*)?/i },
  { name: 'Fresha', domain: 'fresha.com', re: /\bfresha\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?fresha\.com\/(?:a|book-now)\/[^\s<>")\]]+/i },
  { name: 'StyleSeat', domain: 'styleseat.com', re: /\bstyleseat\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?styleseat\.com\/m\/v\/[^\s<>")\]]+/i },
  { name: 'Zocdoc', domain: 'zocdoc.com', re: /\bzocdoc\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?zocdoc\.com\/(?:doctor|dentist)\/[^\s<>")\]]+/i },
  { name: 'OpenTable', domain: 'opentable.com', re: /\bopentable\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?opentable\.com\/(?:r\/[^\s<>")\]]+|restaurant\/profile\/\d+)/i, kind: 'restaurant' },
  { name: 'Resy', domain: 'resy.com', re: /\bresy\b/i, link: /\b(?:https?:\/\/)?(?:www\.)?resy\.com\/cities\/[^\s<>")\]]+/i, kind: 'restaurant' },
];

export const PLATFORM_NAMES = PLATFORMS.map((p) => p.name);
/** Words that put a text on a platform, for a cheap first filter over the texts (src/provider-evidence.ts). */
export const PLATFORM_WORDS = ['thecut', 'booksy', 'squareup', 'square appointments', 'square.site', 'vagaro', 'fresha', 'styleseat', 'zocdoc', 'opentable', 'resy'];

export interface Visit {
  platform: string;
  /** Who it's with, as the message names them: "Sam Lee", "Dr. Patel", "Example Bistro". */
  provider: string;
  /** The business, when it's a person at a place ("with Sam at Example Cuts"). */
  place?: string;
  link?: string;
  kind: string;
  /** When the appointment starts (ms), or null when the message gave no date. */
  atMs: number | null;
  cancelled: boolean;
}

/** Not a booking: codes, marketing, sign-ins. */
const NOT_A_BOOKING = /\b(verification code|not a booking confirmation|sign[- ]?in code|one-time (pass)?code|reset your password|% off|promo|newsletter|gift card|leave a review|rate your)\b/i;
const IS_A_BOOKING = /\b(appointment|appt|reservation|booking|booked|confirmed|reminder|see you)\b/i;
const CANCELLED = /\b(cancel+ed|has been cancel+ed|no longer scheduled)\b/i;

const NAME = `[A-Z][\\w'’.&-]*(?: (?:[A-Z][\\w'’.&-]*|&|of|the|de|la))*`;
const STOP = `(?= on\\b| is\\b| for\\b| has\\b| at \\d| tomorrow\\b| today\\b| this\\b| next\\b|,|\\.(?:\\s|$)|!|$|\\n)`;
const WITH_AT = new RegExp(`\\b(?:appointment|appt|booking|session|visit)s? with (${NAME}?)(?: at (${NAME}?))?${STOP}`);
const AT_PLACE = new RegExp(`\\b(?:appointment|appt|reservation|booking|table)s? (?:at|for you at|with) (${NAME}?)${STOP}`);
const PRO_IS = new RegExp(`\\b(?:with|from) (${NAME}?)${STOP}`);

/** Which kind of appointment the words say, when the platform doesn't (Booksy, Vagaro, Square, Zocdoc). */
function kindFromWords(text: string, platform: Platform): string | null {
  if (platform.kind) return platform.kind;
  if (/\b(barber|haircut|fade|line ?up|beard|men'?s cut|cut & style)\b/i.test(text)) return 'haircut';
  if (/\b(dentist|dental|teeth|orthodont|hygien)\w*/i.test(text)) return 'dentist';
  if (/\b(massage|chiropract|physio|physical therapy|acupunct)\w*/i.test(text)) return 'massage';
  if (/\b(vet|veterinar|animal hospital|grooming)\w*/i.test(text)) return 'vet';
  if (/\b(salon|nails?|manicure|pedicure|brows?|lashes|wax|facial|color|blowout|stylist|hair)\b/i.test(text)) return 'salon';
  if (platform.name === 'Zocdoc' || /\b(dr\.?|doctor|md|clinic|medical|lcsw|therap)\b/i.test(text)) return 'doctor';
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** The local calendar day and minute an appointment is at, from the message's words and when it came. */
export function parseWhen(text: string, refMs: number): number | null {
  const t = text.replace(/\s+/g, ' ');
  let y: number | null = null, mo: number | null = null, d: number | null = null;
  const num = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/);
  const named = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?\b(?:,? (\d{4}))?/i);
  const dayFirst = t.match(/\b(\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b(?:,? (\d{4}))?/i);
  const refYmd = localYmd(new Date(refMs));
  if (num) { mo = Number(num[1]); d = Number(num[2]); y = num[3] ? (num[3].length === 2 ? 2000 + Number(num[3]) : Number(num[3])) : null; }
  else if (named) { mo = MONTHS.indexOf(named[1].slice(0, 3).toLowerCase()) + 1; d = Number(named[2]); y = named[3] ? Number(named[3]) : null; }
  else if (dayFirst) { mo = MONTHS.indexOf(dayFirst[2].slice(0, 3).toLowerCase()) + 1; d = Number(dayFirst[1]); y = dayFirst[3] ? Number(dayFirst[3]) : null; }
  else if (/\btomorrow\b/i.test(t)) { const n = new Date(Date.parse(`${refYmd}T12:00:00Z`) + DAY); y = n.getUTCFullYear(); mo = n.getUTCMonth() + 1; d = n.getUTCDate(); }
  else if (/\btoday\b/i.test(t)) { [y, mo, d] = refYmd.split('-').map(Number); }
  if (!mo || !d || mo > 12 || d > 31) return null;
  if (!y) {
    // No year: the one that puts it nearest the message (a reminder comes before, a receipt after).
    y = Number(refYmd.slice(0, 4));
    const ms = Date.parse(`${y}-${pad(mo)}-${pad(d)}T12:00:00Z`);
    if (ms < refMs - 90 * DAY) y++;
    else if (ms > refMs + 270 * DAY) y--;
  }
  const time = t.match(/\b(\d{1,2})(?::(\d{2}))? ?([ap])\.?m\.?(?![a-z])/i) ?? t.match(/\bat (\d{1,2}):(\d{2})\b/);
  let min = 12 * 60;
  if (time) {
    let h = Number(time[1]) % 12;
    if (time[3]) { if (time[3].toLowerCase() === 'p') h += 12; } else h = Number(time[1]);
    min = h * 60 + Number(time[2] ?? 0);
  }
  return localDayStartUtc(`${y}-${pad(mo)}-${pad(d)}`).getTime() + min * 60_000;
}

const clean = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').replace(/[.,;:!]+$/, '').trim();
const linkOf = (m: RegExpMatchArray | null) => (m ? (m[0].startsWith('http') ? m[0] : `https://${m[0]}`).replace(/[.,;:!]+$/, '') : undefined);

/**
 * One booking message, read: the platform, who it's with, the booking link, the kind and the date.
 * Null when it isn't a booking from one of the platforms (a code, an ad, a friend's text).
 */
export function parseBookingMessage(text: string | null | undefined, refMs: number, from = ''): Visit | null {
  const t = (text ?? '').replace(/\r/g, '');
  if (!t.trim()) return null;
  const platform = PLATFORMS.find((p) => p.re.test(t) || p.re.test(from));
  if (!platform || NOT_A_BOOKING.test(t) || !IS_A_BOOKING.test(t)) return null;
  const flat = t.replace(/\s+/g, ' ');
  const w = flat.match(WITH_AT);
  const a = w ? null : flat.match(AT_PLACE);
  const p = w || a ? null : flat.match(PRO_IS);
  let provider = clean(w?.[1] ?? a?.[1] ?? p?.[1]);
  const place = clean(w?.[2]) || undefined;
  // "with theCut", "at Booksy": the platform, not who it's with.
  if (!provider || platform.re.test(provider) || /^(you|your|us|our|the)$/i.test(provider)) return null;
  provider = provider.replace(/^(?:the) /i, '');
  const kind = kindFromWords(`${flat} ${from}`, platform);
  if (!kind) return null;
  return {
    platform: platform.name, provider, ...(place ? { place } : {}),
    ...(platform.link ? (() => { const l = linkOf(flat.match(platform.link)); return l ? { link: l } : {}; })() : {}),
    kind, atMs: parseWhen(flat, refMs), cancelled: CANCELLED.test(flat),
  };
}

/** Median of the gaps between visits (days apart, one per day), or null with fewer than `min` visits. */
export function medianGapDays(atMs: number[], min = 3): number | null {
  const days = [...new Set(atMs.map((ms) => Math.floor(ms / DAY)))].sort((a, b) => a - b);
  if (days.length < min) return null;
  const gaps = days.slice(1).map((d, i) => d - days[i]).sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
}

/** "3½ weeks", "10 days", "2 months": how long ago, in plain words. */
export function sinceWords(days: number): string {
  if (days < 14) return `${Math.round(days)} days`;
  if (days < 60) {
    const halves = Math.round(days / 3.5) / 2;
    const whole = Math.floor(halves);
    return `${whole || ''}${halves % 1 ? '½' : ''} week${halves > 1 ? 's' : ''}`;
  }
  return `${Math.round(days / 30)} months`;
}
