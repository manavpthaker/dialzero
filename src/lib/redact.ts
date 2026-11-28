// What a model may see. Every model call (src/lib/openai.ts#redactCall, both providers) and every live phone call
// (src/phone.ts) sends its text through here first. Only secrets go: one-time codes, passwords, card, account and
// routing numbers, SSNs and ID numbers. Names, amounts, dates, asks and health words stay, so a request still reads
// the same. Order, tracking, booking and meeting numbers stay too (they're how a package or a trip is found).
// Rules only, no model.

/** Words that make a number a sign-in code. */
const CODE_WORDS = /\b(code|verification|verify|one[- ]time|otp|passcode|sign[- ]?in|log[- ]?in|security|2fa|two[- ]factor|confirm)\b/i;
const CODE_TALK = /\b(?:code|passcode|verification|one[- ]time|otp|2fa|two[- ]factor|token|security code|access code|pin)\b/i;
const SHORT_CODE_WORDS = /\b(?:code|passcode|verification|one[- ]time|otp|2fa)\b/i;

/** A sign-in code: 4 to 8 digits (or 3-3 with a space or dash) near a word that says it's a code. */
export function findCode(text: string): string | undefined {
  if (!CODE_WORDS.test(text)) return undefined;
  const m = text.match(/(?<![\d$.,:])(\d{3})[ -](\d{3})(?![\d])/) ?? text.match(/(?<![\d$.,:/])(\d{4,8})(?![\d:/%.,]\d|\d)/);
  if (!m) return undefined;
  const code = m[2] ? m[1] + m[2] : m[1];
  if (/^(19|20)\d\d$/.test(code)) return undefined; // a year
  return code;
}

/**
 * A sign-in code is masked before a text is stored, so no saved text carries one ("482 913" or "482913" → "••••••").
 * Only a text that reads as a code message; years, amounts, ZIPs after a state and the end of a phone number stay.
 * scripts/mask-stored-codes.ts applies the same rule to texts stored before it.
 */
export function maskCode(text: string): string {
  if (!text || (!findCode(text) && !CODE_TALK.test(text))) return text;
  // The web one-time-code line ("@example.com #482913") repeats the code after a #.
  return text.replace(/(@[\w.-]+ #)\d{4,8}\b/g, (_m, lead: string) => `${lead}••••••`).replace(/(?<![\d$.,:/#*-])(\d{3}[ -]\d{3}|\d{4,8})(?![\d:/%]|[.,]\d|-\d{3,4}\b)/g, (m, _n: string, at: number) => {
    const before = text.slice(Math.max(0, at - 4), at);
    if (/^(19|20)\d\d$/.test(m)) return m;                                          // a year
    if (/\b[A-Z]{2},? $/.test(before) && /^\d{5}$/.test(m)) return m;               // a ZIP after a state ("CA 90210")
    if (/\(?\d{3}\)?[ .-]?$/.test(text.slice(Math.max(0, at - 6), at))) return m;   // the end of a phone number
    return '•'.repeat(m.replace(/[ -]/g, '').length);
  });
}

// "password: hunter2", "PIN is 4821": the value goes, the word stays.
const SECRET_VALUE = /\b(password|passcode|pass code|PIN|OTP|one-time code|API key|secret)(\s*(?::|=)\s*|\s+is\s+)(["“']?)([^\s"”',;]{3,})\3/gi;
/** No one-time code, password or OTP: maskCode first, then credentials. */
export function maskSecrets(text: string): string {
  let t = maskCode(text);
  // "G-261471 is your verification code": maskCode leaves a code after a letter and a dash.
  if (SHORT_CODE_WORDS.test(t)) t = t.replace(/\b([A-Z]{1,3}-)(\d{4,8})\b/g, (_m, lead: string, d: string) => lead + '•'.repeat(d.length));
  return t.replace(SECRET_VALUE, (m, what: string, sep: string, _q: string, value: string) =>
    /^\s+is\s+$/.test(sep) && !/[\d@#$%^&*!_]/.test(value) ? m : `${what}${sep}••••••`);
}

const SEP = String.raw`\s*(?:#|no\.|number|num)\s*:?\s*|\s*:\s*|\s+is\s+`;
// No "is" after an account word: "my savings is 2000" is an amount.
const ACCT_SEP = String.raw`\s*(?:#|no\.|number|num)\s*:?\s*|\s*:\s*`;
const luhn = (d: string): boolean => { let sum = 0; for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return sum % 10 === 0; };
const CARD_WORDS = /\b(card|visa|mastercard|amex|discover|debit|credit|cc)\b/i;
// Case-insensitive words inside a lookbehind, without the (?i:) modifier (Node 20 doesn't have it).
const anyCase = (w: string) => [...w].map((c) => /[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c).join('');
const KEPT_IDS = ['tracking', 'order', 'shipment', 'confirmation', 'booking', 'reservation', 'transaction', 'reference', 'invoice', 'meeting', 'webinar', 'repair', 'notification', 'charger'].map(anyCase).join('|');

type Rule = { name: string; re: RegExp; to: (...m: string[]) => string };
const RULES: Rule[] = [
  // A card number: 13 to 19 digits that pass the card checksum, and are written in groups of four or sit next to a card
  // word. Order and tracking numbers ("113-1234567-1234567", a UPS or USPS number) are left alone.
  { name: 'card', re: /(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g, to: (m: string, ...rest: unknown[]) => {
    const d = m.replace(/\D/g, ''); const at = rest[rest.length - 2] as number; const all = rest[rest.length - 1] as string;
    const grouped = /^\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}$/.test(m) || /^\d{4} \d{6} \d{5}$/.test(m);
    const near = CARD_WORDS.test(all.slice(Math.max(0, at - 40), at + m.length + 20));
    return luhn(d) && (grouped || near) ? '[card number]' : m;
  } },
  // IBAN: after its name, or written in spaced groups of four (a bare run of letters and digits is a link or an order code).
  { name: 'iban', re: /\b(IBAN\s*:?\s*)[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/gi, to: (_m, w) => `${w}[account number]` },
  { name: 'iban-groups', re: /(?<![\w/=&?.-])[A-Z]{2}\d{2}(?: [A-Z0-9]{4}){3,7}(?: [A-Z0-9]{1,3})?\b/g, to: () => '[account number]' },
  // SSN, written out, or after its name.
  { name: 'ssn', re: /\b\d{3}-\d{2}-\d{4}\b/g, to: () => '[SSN]' },
  { name: 'ssn-named', re: new RegExp(String.raw`\b(SSN|social security(?: number| no\.?)?|ITIN|EIN|tax id)((?:${SEP})?\s*)(\d[\d -]{7,10}\d)\b`, 'gi'), to: (_m, w, s) => `${w}${s}[ID]` },
  // Routing / ABA.
  { name: 'routing', re: new RegExp(String.raw`\b(routing|ABA|RTN)((?:${SEP})?\s*)(\d{9})\b`, 'gi'), to: (_m, w, s) => `${w}${s}[routing number]` },
  // An account number after its name: with a "#", "number" or ":", or 6 or more digits bare ("acct 12345678").
  { name: 'account', re: new RegExp(String.raw`\b(account|acct|a\/c|checking|savings|loan|member|membership|subscriber|policy|group)(${ACCT_SEP})([A-Z]{0,3}\d[\d -]{2,}\d)\b`, 'gi'), to: (_m, w, s) => `${w}${s}[number]` },
  { name: 'account-bare', re: /\b(account|acct|a\/c|checking|savings|loan)(\s+)(\d{6,17})\b/gi, to: (_m, w, s) => `${w}${s}[number]` },
  // The last digits of an account or card ("card ending in 1234", "acct ...5678", "xxxx1234").
  { name: 'last-digits', re: /\b(ending(?: in| with)?|ends in|last (?:4|four)(?: digits)?(?: of)?)(\s*)(\d{4})\b/gi, to: (_m, w, s) => `${w}${s}••••` },
  { name: 'masked-digits', re: /(x{2,}|\*{2,}|•{2,}|\.{3})(\d{4})\b/gi, to: (_m, w) => `${w}••••` },
  // ID documents and records. Passport, licence, MRN and member ID take a number straight after; the plain words
  // (ID, claim, case, license) need a "#", "number" or ":", so "in case 2 people come" stays as it is.
  { name: 'document', re: /\b(passport|driver'?s? licen[cs]e|member id|MRN|medical record(?: number)?)(\s*(?:#|no\.|number)?\s*:?\s*)([A-Z0-9][A-Z0-9-]*\d[A-Z0-9-]*)\b/gi, to: (_m, w, s) => `${w}${s}[ID]` },
  // A tracking, order, booking, repair or meeting ID is how a package, trip or call is found, so it stays.
  { name: 'id', re: new RegExp(String.raw`(?<!(?:${KEPT_IDS})\s{0,2})\b(ID|claim|case|license|licence|DL)(${SEP})([A-Z0-9][A-Z0-9-]*\d[A-Z0-9-]*)\b`, 'g'), to: (_m, w, s) => `${w}${s}[ID]` },
  // Passwords written plainly (maskSecrets catches "password: x"; this adds "pw" and "pwd").
  { name: 'pw', re: /\b(pw|pwd)(\s*(?::|=|is)\s*)(\S{3,})/gi, to: (_m, w, s) => `${w}${s}••••••` },
];

/**
 * The text a model may see: codes and passwords masked, then account, card and ID numbers removed. `allow` is a job's
 * own approved fields (a website job's task and shared details): where one appears word for word it only loses
 * passwords, PINs, codes and SSNs, so the account number the owner gave for that job still reaches it.
 */
export function redactForModel(text: string, allow?: string[]): string {
  const keep = (allow ?? []).filter((a) => a && a.trim().length >= 4).sort((x, y) => y.length - x.length);
  if (keep.length && keep.some((a) => (text ?? '').includes(a))) {
    let t = text;
    keep.forEach((a, i) => { t = t.split(a).join(`\u0000J${i}\u0000`); });
    t = redactForModel(t);
    keep.forEach((a, i) => { t = t.split(`\u0000J${i}\u0000`).join(redactSecretsOnly(a)); });
    return t;
  }
  // The code mask reads a whole text as "a code message" when a code word is anywhere in it, then masks every short
  // number. On a full prompt (a system line that says "code", a page of order numbers) that hides far too much, so it
  // runs line by line: a code and its word share a line, or the code sits alone on the line after it.
  const lines = (text ?? '').split('\n');
  let t = lines.map((ln, i) => {
    const own = maskSecrets(ln);
    if (own !== ln || i === 0 || !/^\s*[A-Z]{0,3}-?\d[\d -]{2,8}\d\s*$/.test(ln)) return own;
    const pair = maskSecrets(`${lines[i - 1]}\n${ln}`);
    return pair.slice(pair.lastIndexOf('\n') + 1);
  }).join('\n');
  for (const r of RULES) t = t.replace(r.re, r.to as never);
  return t;
}

// What never reaches a live call, even from the job the owner asked for: passwords, PINs, codes and SSNs. An account
// or member number in the call's own fields may be read out; everything else gets redactForModel.
const NEVER = new Set(['ssn', 'ssn-named', 'pw']);
export function redactSecretsOnly(text: string): string {
  const lines = (text ?? '').split('\n');
  let t = lines.map((ln) => maskSecrets(ln)).join('\n');
  for (const r of RULES) if (NEVER.has(r.name)) t = t.replace(r.re, r.to as never);
  return t;
}

/**
 * The owner's own words for a tool, when the model only saw them redacted. The model reads "the code is ••••••", so
 * an argument it copies from the owner's message (answer_job's answer) comes back masked; the owner's current message
 * (never redacted in memory) is used instead.
 */
export function ownerWordsFor(arg: string, currentMessage?: string): string {
  return /•{3,}/.test(arg) && currentMessage?.trim() ? currentMessage : arg;
}
