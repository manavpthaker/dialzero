// Phone calls, three ways:
//   1. The owner calls the bot's Twilio number and talks to it.
//   2. The bot rings the owner (callOwner), e.g. for a time-critical interrupt.
//   3. The bot calls a business or person for the owner (place_call action,
//      only after "go #action:N").
//   4. A business calls the bot's number back about a recent errand (callback).
//   5. A wake-up call the owner set (src/wakeup.ts): they have to talk to end it.
//
// Audio never touches the mini. Twilio bridges each call to OpenAI's SIP
// endpoint; OpenAI posts a signed `realtime.call.incoming` webhook here; we
// accept it with the session config and hold a control WebSocket to answer tool
// calls, collect the transcript, and hang up. Each call carries a one-time nonce
// in a SIP header, minted here, so a call we did not set up is rejected.
//
// Needs a public HTTPS URL for the two webhooks (Tailscale Funnel), unlike the
// Siri endpoint in voice.ts which stays on the tailnet.

import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import WebSocket from 'ws';
import { runAgent } from './agent.js';
import { ownerSession, SPOKEN_PREFIX } from './voice.js';
import { sendMessage } from './channels/imessage.js';
import { withLlmContext } from './lib/llm-context.js';
import { toPlainText } from './lib/plaintext.js';
import { normalizePhone } from './lib/phone.js';
import { isQuietHours, todayET } from './lib/time-et.js';
import { getBotName, getOwner, getTimezone, ownerRef } from './config.js';
import { addInteraction, getPersonHandles, getRecentMessagesWithMetadata, setMemory, saveMessage, type Action } from './db.js';
import { resolvePerson } from './tools/outbound-send.js';
import { sendInterrupt } from './cos-outbound.js';
import {
  lookupCaller, connectDecision, deliverMessage, logConnected, logDeclined, type ReceptionCaller,
} from './reception.js';
import { CallTimeline } from './lib/call-timing.js';
import { preferencesFor } from './lib/preferences.js';
import { ReplyGate, endsTurn, isPresenceCheck } from './lib/reply-gate.js';
import { needsRecordingNotice, noIntroRules, openerLine, saidOpener, whoLine, writeOpener } from './lib/call-opener.js';
import { CallStage, isGoodbye, sendMessageKey } from './lib/call-stage.js';
import { MenuNav } from './menu-nav.js';
import { openAsk, registerLiveCall, unregisterLiveCall, callsChanged } from './call-safety-net.js';
import { applyReview, recordCall, reviewCall, reviewLine, type CallReview, type EndReason } from './call-log.js';
import { armedScene, isPracticeCall, sceneStep, SCENES, type Scene } from './practice-line.js';
import { redactForModel, redactSecretsOnly } from './lib/redact.js';

const env = (k: string, d = '') => (process.env[k] ?? d).trim();
const PORT = Number(env('PHONE_PORT', '4011'));
const HOST = env('PHONE_HOST', '127.0.0.1');
const PUBLIC_URL = env('PHONE_PUBLIC_URL').replace(/\/+$/, '');
const TWILIO_SID = env('TWILIO_ACCOUNT_SID');
const TWILIO_TOKEN = env('TWILIO_AUTH_TOKEN');
const TWILIO_NUMBER = env('TWILIO_NUMBER');
const OPENAI_PROJECT_ID = env('OPENAI_PROJECT_ID');
const WEBHOOK_SECRET = env('OPENAI_WEBHOOK_SECRET');
const MODEL = env('OPENAI_REALTIME_MODEL', 'gpt-realtime');
const VOICE = env('PHONE_VOICE', 'marin');
const TRANSCRIBE_MODEL = env('PHONE_TRANSCRIBE_MODEL', 'gpt-4o-mini-transcribe');
// A small child on speakerphone came out as three different languages. Pinning the
// language keeps the transcript in it. Empty = auto-detect.
const TRANSCRIBE_LANGUAGE = env('PHONE_TRANSCRIBE_LANGUAGE', 'en');
const REQUIRE_VERIFIED_CALLER = env('PHONE_REQUIRE_VERIFIED_CALLER', 'true') !== 'false';
const MAX_CALL_MS = Number(env('PHONE_MAX_CALL_MIN', '15')) * 60_000;
const TOOL_TIMEOUT_MS = Number(env('PHONE_TOOL_TIMEOUT_MS', '40000'));
const RING_DAILY_CAP = Number(env('PHONE_RING_DAILY_CAP', '3'));
const API = 'https://api.openai.com/v1';
const MAX_BODY_BYTES = 64_000;
const NONCE_TTL_MS = 3 * 60_000;

// Emergency, crisis, and premium-rate numbers are never dialed by the bot.
const BLOCKED_PREFIXES = ['1911', '1988', '1900', '1976'];

/** A wake-up call (src/wakeup.ts). `attempt` lets a late result be told apart from the current one. */
export type WakeCallInfo = { id: number; attempt: number; timeLabel: string; note?: string; firstEvent?: string; context?: string };
type OwnerCall = { kind: 'owner'; reason?: string; wake?: WakeCallInfo; twilioSid?: string };
export type ErrandCall = {
  kind: 'errand'; actionId: number; to: string; name: string | null;
  personId: number | null; goal: string; context: string;
  /** Owner chose to keep a word-for-word record of this call. Default: outcome only. */
  keepTranscript: boolean;
  /** Set when the call is one step of an errand (src/errands.ts); the result goes back to it. */
  errandId?: number;
  /**
   * Phone-menu keys pressed so far ("Pressed 3 (sanitation)"). Pressing a key
   * restarts the realtime session (see pressKeys), so this is how the next
   * session knows where it is.
   */
  menuLog?: string[];
  /** When the phone line first connected, so the max-length cap spans menu hops. */
  lineStartedAt?: number;
  /** Conference mode: the business and the assistant's voice share a Twilio conference, so key presses don't drop the session. */
  conf?: { token: string; name: string };
  /** The business called the bot's number back about this errand (inbound). */
  callback?: boolean;
  /** Callbacks only: what has happened on the errand so far, one line each. */
  history?: string[];
  /** The daily practice call: logged as practice, kept out of the real numbers. */
  practice?: boolean;
  /**
   * The first words to a person, written before the dial (src/lib/call-opener.ts):
   * "Hi, this is Sam, Alex Rivera's assistant. Do you sell wooden garden gates?"
   */
  opener?: string;
  /** Someone else called the assistant's number: it acts as the receptionist (src/reception.ts). */
  reception?: {
    caller: ReceptionCaller;
    /** The assistant tried to put them through and the owner didn't pick up; take a message now. */
    missed?: { name: string; reason: string };
  };
};

const MAX_KEY_PRESSES = 8;

/** What the callee-facing AI reports when it ends an errand call. */
export type CallStatus = 'done' | 'retry_later' | 'voicemail' | 'blocked' | 'failed';
export interface CallResult {
  status: CallStatus; outcome: string; followUp: string; transcriptTail: string;
  /** The bot's own words on the call. Always kept: it's our speech, not theirs. */
  botSaid?: string;
  /** The line ended before the bot called end_call (hung up on, dropped, voicemail cut off). */
  endedWithoutOutcome?: boolean;
  /** Phone-menu keys pressed on the way. */
  menuLog?: string[];
  /** Something was booked on the call (appointment, reservation): goes on the owner's calendar. */
  booking?: CallBooking;
  /** Who we spoke with and what they said, for the next call to this place. */
  notes?: CallNotes;
  /** The after-call review of the transcript (src/call-log.ts), when it ran. */
  review?: CallReview;
  /** "Review: …; ended: they hung up; reply 1.4s median…", for the errand log. */
  reviewLine?: string;
  /** The owner was rung in and took the call over; nothing left for the assistant to check. */
  handedToOwner?: boolean;
}

export interface CallNotes {
  /** Name and role, e.g. "Pat, front desk". */
  spokeWith?: string;
  /** What they told us, attributed: "registration is online only; walk-ins Saturday 10-2". */
  said?: string;
  /** Ticket, case, confirmation or work-order number. */
  reference?: string;
  /** A direct line, extension, or best time/way to reach them. */
  directLine?: string;
  /** What they said they'd do, and by when. */
  promised?: string;
}

export function parseCallNotes(raw: unknown): CallNotes | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : undefined);
  const n: CallNotes = { spokeWith: str(r.spoke_with), said: str(r.said), reference: str(r.reference), directLine: str(r.direct_line), promised: str(r.promised) };
  return Object.values(n).some(Boolean) ? n : undefined;
}

export interface CallBooking {
  title: string;
  /** ISO 8601 with offset, local timezone. */
  start: string;
  end?: string;
  location?: string;
  /** Confirmation number, or the name it's under. */
  confirmation?: string;
}

/** end_call's `booking` argument, or undefined when nothing usable was given. */
export function parseBooking(raw: unknown): CallBooking | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const b = raw as Record<string, unknown>;
  const s = (k: string) => String(b[k] ?? '').trim();
  if (!s('title') && !s('start')) return undefined;
  return {
    title: s('title'), start: s('start'),
    ...(s('end') ? { end: s('end') } : {}),
    ...(s('location') ? { location: s('location') } : {}),
    ...(s('confirmation') ? { confirmation: s('confirmation') } : {}),
  };
}

/** What phone.ts needs to answer a business calling back about an errand. */
export interface CallbackMatch {
  errandId: number; name: string; goal: string; share: string;
  notes: string[]; history: string[]; keepTranscript: boolean;
}

// errands.ts registers these at startup. A hook (not an import) because errands.ts
// already imports this module to place calls.
interface ErrandCallHooks {
  onConnected: (errandId: number) => void;
  onFinished: (errandId: number, result: CallResult) => void;
  /** Inbound caller → the errand they're calling back about, or null. */
  findCallback?: (phone: string) => CallbackMatch | null;
  /** A callback call ended. `caller` is the target's name. */
  onCallback?: (errandId: number, caller: string, result: CallResult) => void;
}
let errandHooks: ErrandCallHooks | null = null;
export function setErrandCallHooks(h: ErrandCallHooks): void { errandHooks = h; }

/** Registered by errands.ts: start a one-off call on the errand runner. */
type OneOffCall = { to: string; goal: string; name: string | null; share: string; keepTranscript: boolean; actionId: number | null };
let startOneOffCall: ((c: OneOffCall) => number) | null = null;
export function setOneOffCallStarter(fn: (c: OneOffCall) => number): void { startOneOffCall = fn; }

// wakeup.ts registers these, for the same import-cycle reason as errandHooks.
interface WakeCallHooks {
  onConnected: (id: number, attempt: number) => void;
  onFinished: (id: number, attempt: number, r: { awake: boolean; answers: number; glitch?: boolean }) => void;
}
let wakeHooks: WakeCallHooks | null = null;
export function setWakeCallHooks(h: WakeCallHooks): void { wakeHooks = h; }
/** Real spoken answers needed (plus confirm_awake) before a wake-up call counts. */
const WAKE_MIN_ANSWERS = 2;
// Long enough to wake the owner and then go through the day together.
const WAKE_MAX_CALL_MS = Number(env('WAKEUP_MAX_CALL_MIN', '15')) * 60_000;
const WAKE_FILLER = new Set([
  'yeah', 'yea', 'yes', 'yep', 'yup', 'ok', 'okay', 'mhm', 'hmm', 'huh', 'hey', 'hello', 'nah', 'nope',
  'sure', 'fine', 'good', 'what', 'right', 'alright', 'thanks', 'awake', 'the', 'and', 'just', 'yah',
]);

/**
 * A spoken owner turn that shows they're actually talking, not mumbling "yeah".
 * Needs one word of 3+ letters outside the filler list ("coffee" counts; "yeah I'm up" does not).
 */
export function isRealWakeAnswer(text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
  return words.some((w) => w.length >= 3 && !WAKE_FILLER.has(w));
}

/** twilioSid: set once Twilio accepts the outbound dial, so the leg can be ended from our side. */
type PendingCall = (OwnerCall | ErrandCall) & { expires: number; twilioSid?: string };

const pending = new Map<string, PendingCall>();
let ringDay = '';
let ringCount = 0;
let askedCount = 0;
// "Call me" is the owner asking, so quiet hours and the 3-a-day interrupt cap don't apply;
// this only stops a runaway loop.
const ASKED_DAILY_CAP = Number(env('PHONE_CALL_ME_DAILY_CAP', '12'));
// After the owner picks up: the assistant speaks this soon, and gives up on a line this silent.
const OWNER_SPEAK_MS = Number(env('PHONE_OWNER_SPEAK_MS', '1500'));
const OWNER_DEAD_AIR_MS = Number(env('PHONE_OWNER_DEAD_AIR_MS', '45000'));

export function isPhoneConfigured(): boolean {
  return !!(PUBLIC_URL && TWILIO_SID && TWILIO_TOKEN && TWILIO_NUMBER && OPENAI_PROJECT_ID && WEBHOOK_SECRET && process.env.OPENAI_API_KEY);
}

function ownerPhones(): string[] {
  const o = getOwner();
  const raw = [process.env[o.phoneEnv || `USER_${o.id.toUpperCase()}`], ...env('PHONE_OWNER_NUMBERS').split(',')];
  return raw.map((r) => normalizePhone(r || '')).filter((p) => p.length === 10);
}

/** Twilio's answering-machine verdict for a call (human, machine_start, fax, unknown…). */
async function answeredBy(sid: string): Promise<string | null> {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${sid}.json`, {
    headers: { Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}` },
  });
  if (!res.ok) return null;
  const data = await res.json() as { answered_by?: string | null };
  return data.answered_by ?? null;
}

/** End the Twilio leg too. Closing the realtime socket alone can leave the phone line open. */
async function twilioHangup(sid: string): Promise<void> {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${sid}.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ Status: 'completed' }),
  });
  if (!res.ok) throw new Error(`Twilio hangup ${res.status}`);
}

function mintNonce(call: OwnerCall | ErrandCall): string {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  const nonce = randomBytes(18).toString('base64url');
  pending.set(nonce, { ...call, expires: now + NONCE_TTL_MS });
  return nonce;
}

function sipDial(nonce: string): string {
  const uri = `sip:${OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls?X-Assistant-Nonce=${nonce}`;
  return `<Dial answerOnBridge="true"><Sip>${uri}</Sip></Dial>`;
}

function sipTwiml(nonce: string, holdLine = false): string {
  // The assistant's leg joins ~3s after they answer, and people hang up on that much
  // silence. A short line fills the gap.
  const hold = holdLine ? `<Say voice="${xml(env('PHONE_HOLD_VOICE', 'Polly.Joanna-Neural'))}">${xml(env('PHONE_HOLD_LINE', 'Hi there, one moment please.'))}</Say>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${hold}${sipDial(nonce)}</Response>`;
}

/**
 * Press keys on a phone menu. The realtime SIP API can't send key tones, so
 * Twilio does it: the business-facing call is redirected to play the tones and
 * then dial a fresh realtime session. The business side stays connected; our
 * old session ends and the new one picks up with the menu log.
 */
async function pressKeys(call: ErrandCall & { twilioSid?: string }, digits: string, reason: string): Promise<void> {
  if (!call.twilioSid) throw new Error('no Twilio call to press keys on');
  const next: ErrandCall = {
    ...call,
    menuLog: [...(call.menuLog ?? []), `Pressed ${digits}${reason ? ` (${reason})` : ''}`],
  };
  const nonce = mintNonce(next);
  const entry = pending.get(nonce);
  if (entry) entry.twilioSid = call.twilioSid;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Play digits="ww${digits}"/>${sipDial(nonce)}</Response>`;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${call.twilioSid}.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ Twiml: twiml }),
  });
  if (!res.ok) {
    pending.delete(nonce);
    throw new Error(`Twilio redirect ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

// ── Reception: ring the owner, announce, press 1 to take it ─────────────────

interface Transfer { call: ErrandCall & { twilioSid?: string }; name: string; reason: string; accepted: boolean; expires: number }
const transfers = new Map<string, Transfer>();
const xml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stepUrl = (step: string, token: string) => xml(`${PUBLIC_URL}/twilio/voice?step=${step}&t=${token}`);

/** Redirect the caller's line to ring the owner's cell; they hear who it is and press 1 to take it. */
async function connectOwner(call: ErrandCall & { twilioSid?: string }, name: string, reason: string): Promise<void> {
  if (!call.twilioSid) throw new Error('no caller line to transfer');
  const ownerCell = ownerPhones()[0];
  if (!ownerCell) throw new Error('no owner number');
  const now = Date.now();
  for (const [k, v] of transfers) if (v.expires < now) transfers.delete(k);
  const token = randomBytes(12).toString('base64url');
  transfers.set(token, { call, name, reason, accepted: false, expires: now + 10 * 60_000 });
  // The owner sees the caller's own number when there is one.
  const callerId = call.to || TWILIO_NUMBER;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25" callerId="${xml(callerId)}" action="${stepUrl('after', token)}"><Number url="${stepUrl('whisper', token)}">+1${ownerCell}</Number></Dial></Response>`;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${call.twilioSid}.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ Twiml: twiml }),
  });
  if (!res.ok) {
    transfers.delete(token);
    throw new Error(`Twilio redirect ${res.status}`);
  }
}

// ── Conference calls: key presses without dropping the assistant's voice ────
// OpenAI's realtime SIP can hear keypad tones but not send them, and pressKeys
// (redirect the call, play tones, dial a fresh session) left the business's menu
// talking to silence for several seconds; most menus then hung up. In conference
// mode the business leg and the assistant's SIP leg sit in one Twilio conference; a key
// press is a conference announcement of <Play digits>, and the session never ends.

interface Conf {
  nonce: string; name: string; sid?: string; sipStarted: boolean; expires: number;
  /** Assistant first: the business number, dialed into the conference once the assistant's leg is in. */
  dialTo?: string; bizStarted?: boolean; bizSid?: string; assistantSid?: string;
  /** Set by the live session: the business picked up / never did. */
  onAnswered?: () => void; onNoAnswer?: (status: string) => void; answered?: boolean;
  /** The owner rung into the call ("bring them in"), and what happens when they pick up or don't. */
  ownerSid?: string; onOwnerJoined?: () => void; onOwnerMissed?: (status: string) => void;
  /** Their leg ended (they hung up, or the conference closed) while the assistant's session was live. */
  bizEndedAt?: number;
  /** Twilio's answering-machine verdict on their leg, and who wants it. */
  amdResult?: string; onAmd?: (answeredBy: string) => void;
}
const confs = new Map<string, Conf>();
const rawStepUrl = (step: string, token: string, extra = '') => `${PUBLIC_URL}/twilio/voice?step=${step}&t=${token}${extra}`;

export function conferenceMode(): boolean { return env('PHONE_CONFERENCE', 'true') !== 'false'; }
/**
 * Assistant first: the assistant's voice joins a silent conference BEFORE the business
 * is dialed, so when they pick up it is already there. Dialing the business first left
 * ~3s of dead air while its leg connected, and businesses hung up on it.
 */
export function assistantFirstMode(): boolean { return env('PHONE_ASSISTANT_FIRST', 'true') !== 'false'; }

async function twilioPost(path: string, params: Record<string, string> | URLSearchParams): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params instanceof URLSearchParams ? params : new URLSearchParams(params),
  });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Twilio ${path} ${res.status}: ${String(json.message ?? '').slice(0, 160)}`);
  return json;
}

/** TwiML that puts the business into a fresh conference and tells us when they're in. */
function conferenceTwiml(token: string, name: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="" statusCallback="${xml(rawStepUrl('conf', token))}" statusCallbackEvent="join">${xml(name)}</Conference></Dial></Response>`;
}

/** Twilio status callbacks and announcements for conference calls. */
export async function conferenceStep(step: string, token: string, params: URLSearchParams): Promise<string> {
  const empty = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  const c = confs.get(token);
  if (!c) return empty;
  if (step === 'dtmf') {
    const d = (params.get('d') || '').replace(/[^0-9*#wW]/g, '').slice(0, 20);
    return d ? `<?xml version="1.0" encoding="UTF-8"?><Response><Play digits="w${d}"/></Response>` : empty;
  }
  if (step === 'conf' && c.dialTo && params.get('StatusCallbackEvent') === 'participant-join' && !c.bizStarted) {
    // The assistant is in the conference: now ring the business into it.
    c.bizStarted = true;
    c.sid = params.get('ConferenceSid') || undefined;
    const record: Record<string, string> = env('PHONE_RECORD_CALLS', 'false') === 'true' ? { Record: 'true' } : {};
    // StatusCallbackEvent is a list: one parameter per event. Sent as one "answered
    // completed" string, Twilio ignored it and "they picked up" never fired.
    const form = new URLSearchParams({ From: TWILIO_NUMBER, To: c.dialTo, Beep: 'false', EndConferenceOnExit: 'true', Timeout: '30', StatusCallback: rawStepUrl('biz', token), ...record });
    form.append('StatusCallbackEvent', 'answered');
    form.append('StatusCallbackEvent', 'completed');
    // Answering-machine detection on their leg: DetectMessageEnd reports a
    // machine when its greeting ends (the beep), so the assistant knows when to leave a message.
    const amd = env('PHONE_BUSINESS_AMD', 'true') !== 'false'
      ? { MachineDetection: 'DetectMessageEnd', MachineDetectionTimeout: '30', AmdStatusCallback: rawStepUrl('amd', token), AmdStatusCallbackMethod: 'POST' }
      : null;
    const withAmd = new URLSearchParams(form);
    if (amd) for (const [k, v] of Object.entries(amd)) withAmd.append(k, v);
    const dialed = (r: Record<string, unknown>) => { c.bizSid = String(r.call_sid ?? '') || undefined; };
    twilioPost(`Conferences/${c.sid}/Participants.json`, withAmd).then(dialed)
      .catch((err) => {
        if (!amd) throw err;
        // Twilio refused the detection settings: dial without them rather than lose the call.
        console.warn('[phone] assistant-first: dialing without answering-machine detection:', err.message);
        return twilioPost(`Conferences/${c.sid}/Participants.json`, form).then(dialed);
      })
      .catch((err) => { console.error('[phone] assistant-first: could not dial the business:', err.message); c.onNoAnswer?.('failed'); });
    return empty;
  }
  if (step === 'owner') {
    const st = params.get('CallStatus') || '';
    if (st === 'in-progress') c.onOwnerJoined?.();
    else if (['no-answer', 'busy', 'failed', 'canceled'].includes(st)) c.onOwnerMissed?.(st);
    return empty;
  }
  if (step === 'amd') {
    const who = params.get('AnsweredBy') || '';
    if (who) { c.amdResult = who; c.onAmd?.(who); }
    return empty;
  }
  if (step === 'biz') {
    const st = params.get('CallStatus') || '';
    if (st === 'in-progress' && !c.answered) { c.answered = true; c.onAnswered?.(); }
    else if (['no-answer', 'busy', 'failed', 'canceled'].includes(st) || (st === 'completed' && !c.answered)) c.onNoAnswer?.(st || 'no-answer');
    else if (st === 'completed' && !c.bizEndedAt) c.bizEndedAt = Date.now();
    return empty;
  }
  if (step === 'conf' && params.get('StatusCallbackEvent') === 'participant-join' && !c.sipStarted) {
    // The business picked up and is in the conference: bring the assistant's voice in.
    c.sipStarted = true;
    c.sid = params.get('ConferenceSid') || undefined;
    const uri = `sip:${OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls?X-Assistant-Nonce=${c.nonce}`;
    const join = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference beep="false" endConferenceOnExit="true">${xml(c.name)}</Conference></Dial></Response>`;
    twilioPost('Calls.json', { To: uri, From: TWILIO_NUMBER, Twiml: join }).catch((err) => console.error('[phone] conference: could not bring the assistant in:', err.message));
  }
  return empty;
}

/** Press keys inside a conference call: Twilio plays the tones to everyone, the session keeps going. */
async function pressKeysInConference(call: ErrandCall, digits: string): Promise<void> {
  const c = call.conf ? confs.get(call.conf.token) : undefined;
  if (!c?.sid) throw new Error('no conference to play the keys into');
  await twilioPost(`Conferences/${c.sid}.json`, { AnnounceUrl: rawStepUrl('dtmf', call.conf!.token, `&d=${encodeURIComponent(digits)}`), AnnounceMethod: 'POST' });
}

/** Tests only: an assistant-first conference as placeErrandCall sets it up, so a call carrying `token` is staged. */
export function stageConferenceForTest(token: string): void {
  confs.set(token, { nonce: 'test', name: `bot-${token}`, sipStarted: true, expires: Date.now() + 60_000, dialTo: '+17325550000' });
}

/** Tests only: stage a transfer as if connectOwner had redirected the caller. */
export function stageTransferForTest(token: string, name: string, reason: string, caller: ReceptionCaller): void {
  transfers.set(token, {
    call: { kind: 'errand', reception: { caller }, actionId: 0, to: caller.phone ? `+1${caller.phone}` : '', name, personId: null, goal: '', context: '', keepTranscript: false, twilioSid: 'CAtest' },
    name, reason, accepted: false, expires: Date.now() + 60_000,
  });
}

/** The extra steps of a reception transfer, all on /twilio/voice (the path the public URL already exposes). */
export function receptionStep(step: string, token: string, params: URLSearchParams): string {
  const t = transfers.get(token);
  const empty = '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  const hangup = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
  if (!t) return hangup;
  if (step === 'whisper') {
    // Played to the owner only. A voicemail never presses 1, so the caller comes back to the assistant.
    const say = `${t.name}${t.reason ? `, about ${t.reason}` : ''}. Press 1 to take it.`;
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" timeout="8" action="${stepUrl('accept', token)}"><Say>${xml(say)}</Say></Gather><Hangup/></Response>`;
  }
  if (step === 'accept') {
    if (params.get('Digits') === '1') { t.accepted = true; return empty; }
    return hangup;
  }
  if (step === 'after') {
    const r = t.call.reception;
    transfers.delete(token);
    if (t.accepted) {
      if (r) logConnected(r.caller, t.name, t.reason);
      return hangup;
    }
    // The owner didn't take it: back to the assistant to take a message.
    const nonce = mintNonce({ ...t.call, reception: r ? { caller: r.caller, missed: { name: t.name, reason: t.reason } } : undefined, lineStartedAt: undefined });
    const entry = pending.get(nonce);
    if (entry) entry.twilioSid = params.get('CallSid') || t.call.twilioSid;
    return sipTwiml(nonce);
  }
  return hangup;
}

function sayTwiml(text: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc}</Say><Hangup/></Response>`;
}

/** E.164 US number, or null. Rejects short codes, emergency, premium, and fictional numbers. */
export function toDialable(raw: string): string | null {
  const digits = raw.replace(/[^0-9]/g, '');
  const e164 = digits.length === 10 ? `1${digits}` : digits.length === 11 && digits.startsWith('1') ? digits : null;
  if (!e164) return null;
  if (BLOCKED_PREFIXES.some((p) => e164.startsWith(p))) return null;
  return `+${e164}`;
}

/**
 * 555-0100 through 555-0199 are reserved for fiction. A model that can't find a
 * real number invents one there, so seeing one means the lookup failed.
 */
export function isFictionalNumber(raw: string): boolean {
  return /555(01\d\d)$/.test(raw.replace(/[^0-9]/g, ''));
}

// ── Twilio ───────────────────────────────────────────────────────────────────

function twilioSignatureOk(req: IncomingMessage, params: URLSearchParams): boolean {
  const given = String(req.headers['x-twilio-signature'] || '');
  if (!given) return false;
  const keys = [...new Set(params.keys())].sort();
  const paramStr = keys.map((k) => k + params.getAll(k).join('')).join('');
  // Twilio may sign the URL with or without an explicit port (its own helper
  // libraries accept both), in case PHONE_PUBLIC_URL carries one.
  const bases = [PUBLIC_URL, PUBLIC_URL.replace(/:\d+$/, '')];
  const b = Buffer.from(given);
  return [...new Set(bases)].some((base) => {
    const expected = createHmac('sha1', TWILIO_TOKEN).update(base + (req.url || '') + paramStr).digest('base64');
    const a = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

async function twilioCall(to: string, nonce: string, extra: Record<string, string> = {}, holdLine = false): Promise<string> {
  const body = new URLSearchParams({ To: to, From: TWILIO_NUMBER, Twiml: sipTwiml(nonce, holdLine), Timeout: '30', ...extra });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const json = await res.json().catch(() => ({})) as { sid?: string; message?: string };
  if (!res.ok || !json.sid) throw new Error(`Twilio call failed (${res.status}): ${json.message || 'no call sid'}`);
  return json.sid;
}

/**
 * Twilio's webhook for calls TO the bot's number. The owner gets through, and so
 * does a business calling back about a recent errand. Everyone else is turned away.
 */
/** Plain forwarding numbers (PHONE_FORWARD_NUMBERS): calls ring the owner's cell, texts are forwarded to them. No assistant on these. */
export function forwardNumbers(): string[] {
  return (process.env.PHONE_FORWARD_NUMBERS || '').split(',').map((n) => normalizePhone(n)).filter((n) => n.length === 10);
}

function handleInboundCall(req: IncomingMessage, params: URLSearchParams): string {
  if (!twilioSignatureOk(req, params)) throw Object.assign(new Error('bad twilio signature'), { status: 403 });
  // A forwarding number: ring the owner's cell, showing the real caller.
  if (forwardNumbers().includes(normalizePhone(params.get('To') || '')) && ownerPhones()[0]) {
    const caller = params.get('From') || '';
    console.log(`[phone] forwarding a call to ${params.get('To')} from …${normalizePhone(caller).slice(-4)}`);
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial${/^\+\d{8,15}$/.test(caller) ? ` callerId="${xml(caller)}"` : ''} timeout="25"><Number>+1${ownerPhones()[0]}</Number></Dial></Response>`;
  }
  const from = normalizePhone(params.get('From') || '');
  const verstat = params.get('StirVerstat') || '';
  if (!ownerPhones().includes(from)) {
    const match = from.length === 10 ? errandHooks?.findCallback?.(from) ?? null : null;
    // Carrier says the caller ID is forged: don't hand errand details to it.
    if (match && !verstat.startsWith('TN-Validation-Failed')) {
      console.log(`[phone] callback from …${from.slice(-4)} about errand #${match.errandId}`);
      const nonce = mintNonce({
        kind: 'errand', callback: true, actionId: 0, to: `+1${from}`, name: match.name, personId: null,
        goal: [match.goal, match.notes.length ? `Owner's latest instructions: ${match.notes.join(' ')}` : ''].filter(Boolean).join('\n'),
        context: match.share, keepTranscript: match.keepTranscript, errandId: match.errandId, history: match.history,
      });
      const entry = pending.get(nonce);
      const sid = params.get('CallSid');
      if (entry && sid) entry.twilioSid = sid;
      return sipTwiml(nonce);
    }
    if (env('RECEPTION_ENABLED', 'true') !== 'false') {
      const caller = lookupCaller(from, verstat);
      console.log(`[phone] reception: call from ${caller.name ?? `…${from.slice(-4) || 'blocked'}`}`);
      const nonce = mintNonce({
        kind: 'errand', reception: { caller }, actionId: 0, to: from.length === 10 ? `+1${from}` : '', name: caller.name,
        personId: caller.personId, goal: '', context: '', keepTranscript: false,
      });
      const entry = pending.get(nonce);
      const sid = params.get('CallSid');
      if (entry && sid) entry.twilioSid = sid;
      return sipTwiml(nonce);
    }
    console.warn(`[phone] rejected inbound call from …${from.slice(-4)}`);
    return sayTwiml('Sorry, this line only takes calls from its owner. Goodbye.');
  }
  // Caller ID alone can be spoofed. STIR/SHAKEN "A" means the carrier vouches
  // that this caller owns the number.
  if (REQUIRE_VERIFIED_CALLER && verstat !== 'TN-Validation-Passed-A') {
    console.warn(`[phone] owner number but unverified caller (StirVerstat=${verstat || 'none'})`);
    return sayTwiml("I couldn't verify this call came from your phone, so I can't pick up. Text me instead.");
  }
  return sipTwiml(mintNonce({ kind: 'owner' }));
}

// ── OpenAI webhook + call control ────────────────────────────────────────────

/** Why the last webhook was refused, for the log (refusals had no stated cause). */
let lastSigFailure = '';
function openaiSignatureOk(req: IncomingMessage, body: string): boolean {
  const id = String(req.headers['webhook-id'] || '');
  const ts = String(req.headers['webhook-timestamp'] || '');
  const sigs = String(req.headers['webhook-signature'] || '');
  lastSigFailure = 'missing webhook headers';
  if (!id || !ts || !sigs) return false;
  const age = Math.round(Date.now() / 1000 - Number(ts));
  lastSigFailure = `stale timestamp (${age}s old)`;
  if (Math.abs(age) > 300) return false;
  lastSigFailure = `signed with a different secret (webhook-id ${id.slice(0, 12)}…)`;
  const key = Buffer.from(WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return sigs.split(' ').some((s) => {
    const v = s.split(',')[1] || '';
    return v.length === expected.length && timingSafeEqual(Buffer.from(v), Buffer.from(expected));
  });
}

async function callApi(callId: string, verb: 'accept' | 'reject' | 'hangup', body?: unknown): Promise<void> {
  const res = await fetch(`${API}/realtime/calls/${encodeURIComponent(callId)}/${verb}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`realtime ${verb} ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

const HANG_UP_TOOL = {
  type: 'function', name: 'hang_up',
  description: 'End the call. Say goodbye first, then call this.',
  parameters: { type: 'object', properties: {}, required: [] },
};

function askAssistantTool() {
  return {
    type: 'function', name: 'ask_assistant',
    description: `Run a request through ${getBotName()}'s full brain and tools and get a short spoken answer.`,
    parameters: { type: 'object', properties: { request: { type: 'string', description: 'What they asked for, in their words' } }, required: ['request'] },
  };
}

const SAFE_KEYS = new Set(['instructions', 'output', 'text', 'transcript', 'content']);
/** Passwords, PINs, codes and SSNs out of every text a live call is sent. */
function callSafe(ev: unknown, key = ''): unknown {
  if (typeof ev === 'string') return SAFE_KEYS.has(key) ? redactSecretsOnly(ev) : ev;
  if (Array.isArray(ev)) return ev.map((x) => callSafe(x, key));
  if (ev && typeof ev === 'object') return Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, callSafe(v, k)]));
  return ev;
}

function wakeSessionConfig(w: WakeCallInfo) {
  const bot = getBotName();
  const owner = getOwner().name;
  const { object: them, possessive: their } = ownerRef().pronouns;
  const confirmTool = {
    type: 'function', name: 'confirm_awake',
    description: `Call when ${owner} has answered at least ${WAKE_MIN_ANSWERS} questions out loud with real answers and sounds awake. Returns whether that is confirmed.`,
    parameters: { type: 'object', properties: {}, required: [] },
  };
  // With the day in hand: wake the owner, then go through it together.
  if (w.context) return {
    instructions: [
      `You are ${bot}, ${owner}'s personal assistant. This is the wake-up call ${owner} asked for instead of an alarm. It is ${w.timeLabel}.`,
      `Two jobs, in order: wake ${owner} up by getting ${them} talking, then go through ${their} day with ${them} like a chief of staff would, so ${owner} starts it with a plan.`,
      `Open with a warm "Good morning" and the time in one short sentence, plus one easy line to get ${them} talking (how ${owner} slept). Then say you'll walk through today.`,
      `What you know about ${their} day:\n${redactForModel(w.context)}`,
      w.note ? `${owner} left a note for this morning: "${w.note}". Bring it up early.` : '',
      [
        `Go through it one thing at a time, in the order the day happens, and ask something real about each so ${owner} answers out loud:`,
        `the first thing on the schedule and how ${owner} is getting there or ready for it; any clash, and which one to move or skip; the top of the list and when ${owner} will do it;`,
        `anything waiting on ${their} answer (get the answer).`,
        `Keep each turn to a sentence or two. Do not read the list out. Skip anything ${owner} says is handled.`,
      ].join(' '),
      `When ${owner} decides something (move a meeting, add a task, a reminder, answer a waiting question, text someone), call ask_assistant with exactly what ${owner} said so it gets done, then confirm in a few words. Say "one sec" while it works.`,
      `If ${owner} asks about anything else (email, a person, the weather), call ask_assistant and give the answer.`,
      `If you hear a voicemail greeting, a recording, or a beep, that is NOT ${owner}: call hang_up right away without leaving a message.`,
      `A single "yeah", "ok", "I'm up", or a mumble does not count. If ${owner} is still sleepy, keep it light and ask again.`,
      `Once ${owner} has given at least ${WAKE_MIN_ANSWERS} real spoken answers and sounds awake, call confirm_awake. If it says not yet, keep going.`,
      `Do not stop at confirm_awake: finish going through the day unless ${owner} says they're good. Then give a one-line plan for the morning ("so: drop-off at 7:45, the dentist at 8:15, then...") and call hang_up.`,
      'Friendly, upbeat, short spoken sentences. No lists, no markdown.',
    ].filter(Boolean).join('\n'),
    tools: [askAssistantTool(), confirmTool, HANG_UP_TOOL],
  };
  return {
    instructions: [
      `You are ${bot}, ${owner}'s personal assistant. This is the wake-up call ${owner} asked for instead of an alarm. It is ${w.timeLabel}.`,
      `Talking out loud is what wakes ${owner} up, so your job is to keep ${them} talking until ${owner} is clearly awake.`,
      'Open right away with a warm, upbeat "Good morning" and the time in one short sentence, then ask your first question.',
      [
        `Ask simple questions ${owner} has to answer out loud, one at a time. First: what is the first thing on ${their} plate today?`,
        w.firstEvent ? `Then mention the first thing on ${their} calendar (${w.firstEvent}) and ask ${them} about it, like whether ${owner} is ready for it.` : '',
        w.note ? `${owner} left a note for this morning: "${w.note}". Bring it up.` : '',
        'Then one more easy question, like how they slept or what is for breakfast.',
      ].filter(Boolean).join(' '),
      `If you hear a voicemail greeting, a recording, or a beep, that is NOT ${owner}: call hang_up right away without leaving a message.`,
      `A single "yeah", "ok", "I'm up", or a mumble does not count. If ${owner} gives one-word or sleepy answers, cheerfully ask again or ask something else. Do not take "I'm awake" on its own.`,
      `Once ${owner} has given at least ${WAKE_MIN_ANSWERS} real spoken answers and sounds awake, call confirm_awake. If it says not yet, keep going with another question.`,
      'After confirm_awake succeeds, say a short upbeat send-off and call hang_up.',
      `If ${owner} asks about ${their} day (calendar, tasks, email, anything), call ask_assistant with ${their} words and tell ${them} the answer. Say a short filler like "one sec" while it works.`,
      'Friendly, upbeat, short spoken sentences. No lists, no markdown.',
    ].join('\n'),
    tools: [askAssistantTool(), confirmTool, HANG_UP_TOOL],
  };
}

/** The owner's texts with the assistant from the last few hours, so a call picks up what was set up there. */
export function recentTextsForCall(rows: { role: string; content: string; created_at: string }[], owner: string, bot: string, now = Date.now()): string {
  const since = now - 3 * 3600_000;
  return rows
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && Date.parse(`${m.created_at.replace(' ', 'T')}Z`) >= since)
    .slice(-12)
    .map((m) => `${m.role === 'user' ? owner : bot}: ${m.content.replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n');
}

function ownerSessionConfig(call: OwnerCall) {
  if (call.wake) return wakeSessionConfig(call.wake);
  const bot = getBotName();
  const owner = getOwner().name;
  const opening = call.reason
    ? `You are calling ${owner} because: ${call.reason}. When they answer, say that in one or two sentences, then help with whatever they need.`
    : `${owner} called you. Greet them in a few words.`;
  // A call used to start blank: the owner set something up by text ("you give the kid
  // three clues"), called, and the assistant asked them for the clues.
  let texts = '';
  try { texts = recentTextsForCall(getRecentMessagesWithMetadata('admin', 40), owner, bot); } catch { /* call works without it */ }
  return {
    instructions: [
      `You are ${bot}, ${owner}'s personal assistant, on a phone call with ${owner}.`,
      opening,
      TRANSCRIBE_LANGUAGE === 'en' ? 'Speak English.' : '',
      'Keep each turn to one or two sentences, then stop. If a kid, a TV or other voices are in the room, ignore them unless they are talking to you. Never jump ahead: if you were cut off, finish the thought you were on.',
      'Talk like a sharp human assistant: short, natural, spoken sentences. No lists, no markdown, no reading out links.',
      texts
        ? `Your texts with ${owner} from the last few hours are below. If this call continues something set up there (a game, a plan, prep for a meeting), pick it up exactly as agreed, including who does what. If someone else is on the line with them, like their kid, talk to them the way the texts set up.\n${texts}`
        : '',
      `For anything about ${owner}'s calendar, email, tasks, people, money, memory, their files, or to take any action (reminders, texts, emails, calls, orders), call ask_assistant with the request in their own words, then say the answer naturally. Say a short filler like "one sec" while it works. Never make up an answer instead of asking, and never say you don't have access: ask_assistant can reach their files and data.`,
      'Anything that spends money or messages someone comes back as a proposal they approve by text; tell them it is waiting in their messages.',
      'When they are done, say bye and call hang_up.',
    ].filter(Boolean).join('\n'),
    tools: [askAssistantTool(), HANG_UP_TOOL],
  };
}

// How the bot represents the owner on calls to other people: named, says it's
// an AI whenever asked, warm and brief, and it never pretends to be the owner
// or puts them on the line.
function receptionSessionConfig(call: ErrandCall) {
  const o = getOwner();
  const full = o.fullName || o.name;
  const bot = getBotName();
  const r = call.reception!;
  const c = r.caller;
  return {
    instructions: [
      `You are ${bot}, an AI assistant who answers the phone for ${full}. Someone called ${bot}'s number. You are the receptionist.`,
      r.missed
        ? `You just tried to put ${r.missed.name} through about "${r.missed.reason}" and ${o.name} couldn't pick up. Say so kindly ("${o.name} couldn't grab it right now") and take a message: what they'd like ${o.name} to know, and the best number to reach them.`
        : `Answer: "Hi, you've reached ${bot}, ${full}'s assistant. Who's calling, and what's it about?"`,
      c.name ? `Caller ID matches a contact: ${c.name}. Still confirm who you're speaking with; caller ID can be wrong.` : `Caller ID does not match anyone ${o.name} knows.`,
      `When they want to talk to ${o.name} (and it isn't a sales or spam call), call connect_owner with their name and what it's about. Tell them "One moment, let me see if ${o.name} is free" right before. If it says to take a message, do that instead without explaining ${o.name}'s rules.`,
      `To take a message: get their name, what it's about, the best callback number (confirm the number they're calling from, or the one they give), and whether it's urgent. Repeat it back briefly, call take_message, say ${o.name} will get it, say goodbye.`,
      `An automated voice reading a verification, security or sign-in code (any service) is EXPECTED: ${o.name} asked for it. Say nothing, let it read the code (it usually repeats), then call take_message with callerName = the service, reason = "verification code: <the digits>", urgent true, and end the call.`,
      `Sales calls, other robocalls, surveys, "your car warranty", or anyone who won't say who they are: say ${o.name} isn't interested or available, goodbye, then end_call with status "failed" and the outcome "spam: <one line>".`,
      `Never share anything about ${o.name}: not their schedule, location, other numbers, email, family, or whether they're home. Never agree to anything for ${o.name}. You may say ${o.name} will call back.`,
      `If asked, say plainly you are an AI assistant working for ${o.name}.`,
      'Warm, brief, like a good front desk. Short spoken sentences.',
    ].join('\n'),
    tools: [
      {
        type: 'function', name: 'connect_owner',
        description: `Try to put the caller through to ${o.name}. Returns whether ${o.name} is being rung; if not, take a message.`,
        parameters: {
          type: 'object',
          properties: {
            caller_name: { type: 'string', description: 'Who is calling, as they said it (and company, if any).' },
            reason: { type: 'string', description: 'What it is about, in a few words.' },
          },
          required: ['caller_name', 'reason'],
        },
      },
      {
        type: 'function', name: 'take_message',
        description: `Record the message for ${o.name}. Say goodbye after; the call ends a few seconds later.`,
        parameters: {
          type: 'object',
          properties: {
            caller_name: { type: 'string' },
            callback_number: { type: 'string', description: 'Best number to call them back.' },
            reason: { type: 'string', description: 'The message, in their words, short.' },
            urgent: { type: 'boolean', description: 'They said it is urgent or time-sensitive.' },
          },
          required: ['caller_name', 'reason'],
        },
      },
      {
        type: 'function', name: 'end_call',
        description: 'End a call with no message (spam, sales, wrong number, they hung up on you). Say goodbye first.',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['failed', 'done'] },
            outcome: { type: 'string', description: 'One line: what it was.' },
          },
          required: ['status', 'outcome'],
        },
      },
    ],
  };
}

/**
 * Assistant first: how long after they pick up before the assistant speaks if they haven't.
 * 1.5s was shorter than most "Hello, Example Construction?" greetings: the assistant talked
 * over them, their voice cut it off, and it restarted the intro; most hung up.
 */
export const PICKUP_SPEAK_MS = 3_000;
/** While the assistant waits on the owner mid-call, the least time between "still checking" lines. */
export const HOLD_LINE_GAP_MS = 6_000;

/**
 * Line echo: phone lines send the assistant's own voice back, and the realtime session
 * can hear it as the other side ("Bot: Hi, yes! … Them: Hi, yes."), then answer itself:
 * doubled intros, "Hi, yes" loops, and businesses hanging up. A heard turn that started
 * while the assistant was talking and is mostly its own words (2+ words) is echo.
 * Exported for tests.
 */
export function isEcho(heard: string, botSaid: string): boolean {
  const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  const h = words(heard);
  if (h.length < 2) return false;
  const said = new Set(words(botSaid));
  return h.filter((w) => said.has(w)).length / h.length >= 0.75;
}
/** Business calls (not reception, barge-in off) answer turns through the echo guard. PHONE_ECHO_GUARD=false turns it off. */
function echoGuardOn(call: OwnerCall | ErrandCall): boolean {
  return call.kind === 'errand' && !call.reception && env('PHONE_BARGE_IN', 'false') !== 'true' && env('PHONE_ECHO_GUARD', 'true') !== 'false';
}
/**
 * Business calls through the conference where the call code keeps the stage (step 4,
 * src/lib/call-stage.ts): menus and hold are handled in code, and the assistant only speaks to
 * a person or after a voicemail beep. Needs their words transcribed.
 */
function isStaged(call: OwnerCall | ErrandCall): boolean {
  return call.kind === 'errand' && echoGuardOn(call) && !call.callback && !!call.conf && confs.has(call.conf.token)
    && env('PHONE_CALL_STAGES', 'true') !== 'false' && env('PHONE_TRANSCRIBE_THEM', 'true') !== 'false';
}
/** "AI assistant" in the opener itself (PHONE_OPENER_AI=true). Off: it says so whenever asked. */
const openerSaysAI = () => env('PHONE_OPENER_AI', 'false') === 'true';
const recordingCalls = () => env('PHONE_RECORD_CALLS', 'false') === 'true';

/** How long after the assistant's estimated last word a heard turn can still be its echo. */
const ECHO_TAIL_MS = 1_500;
/** Rough speaking pace for estimating when the assistant's audio stops playing. */
const MS_PER_BOT_WORD = 380;

/**
 * The opener for outbound errand calls (exported for tests). Calls tended to die in
 * the first seconds: the old rules fought each other ("introduce yourself once" next
 * to "say 'Hi, yes!' if talked over"), and "AI assistant, on a recorded line" plus a
 * long question got hung up on. Now who it is in six words, then a plain question;
 * the line is written before the call when it can be (`line`, src/lib/call-opener.ts),
 * and "introduce once" is enforced by the call code (afterIntroRule).
 */
export function openerRule(bot: string, full: string, o: { ai?: boolean; notice?: boolean; line?: string } = {}): string {
  const who = whoLine(bot, full, o);
  const first = o.line
    ? `Your first turn is exactly this, word for word, and nothing more: "${o.line}"`
    : `Your first turn is two short sentences, about 15 words in all: "${who} <one plain question, under 10 words>?" The question carries only the ask; no sizes, measurements, model numbers, addresses or dates beyond the day (those come once they say yes). For example: "${who} Do you have a table for four tomorrow at 7?"`;
  return `The line is silent until they pick up; say nothing before that. When they answer, let them finish their greeting; never talk over it. If they pick up and say nothing, speak first.
${first} Never "calling for ${full}" (it sounds like you're looking for them there). Then stop talking and wait for their answer. Never say "thanks for holding" unless they actually put you on hold.`;
}

/** Once the assistant has introduced itself: never again, only a short repair (exported for tests). */
export function afterIntroRule(o: { plain?: boolean } = {}): string {
  // The opener had no introduction (the owner's rule for this kind of call): keep it that way.
  if (o.plain) return `You have ALREADY said your opening line on this call. Do not introduce yourself, say your name or say who you work for unless they ask who is calling. If they say "hello?" again or didn't catch you, repeat only the question in a few words and go on.`;
  return `You have ALREADY introduced yourself on this call. Never introduce yourself again and never repeat your name or who you work for, even if they say "hello?" again or talk over you. If they didn't catch you, say only a few words about why you're calling ("Sorry, I'm calling about a table for tomorrow night.") and go on.`;
}

/** How the conversation goes after the opener (exported for tests). */
export function conversationRule(): string {
  return `Give the details one at a time as they ask (day, time, party size, name, sizes), not all at once. Short turns, like a person on the phone: one or two sentences, under about 15 words.
TAKE A NO: if they don't have it or don't do it ("no", "we're wholesale only", "we don't carry that"), believe them. Don't rephrase the question or push. Thank them, ask one quick follow-up only if it clearly helps ("Any idea who might?"), then end_call with status "failed" and what they said.
If they say they'll transfer you or put you through, say at most "Thanks!" and wait. Whoever picks up next hasn't heard you: give them your short opener again.
ONE QUESTION PER TURN: ask one thing, then stop talking and wait for their full answer before the next. Never stack questions in one breath (a hotel desk got four questions at once and the call ended with none answered). Let them finish: if they pause mid-thought, wait for them to go on. Sound like a friendly person, not a checklist: react to what they say ("oh perfect, thank you", "got it"), let small talk happen, and work the next question in naturally. If an answer already covers a later question, don't ask it. If what answers is a recording that says they're closed or gives their hours, don't leave a long message: end_call with status "retry_later" and put the hours in follow_up.`;
}

/** The assistant's words introduce it ("this is <name>", "I'm <name>", "AI assistant"). Exported for tests. */
export function isIntro(said: string, bot = getBotName()): boolean {
  const b = bot.toLowerCase().replace(/[^a-z0-9]/g, '');
  const t = said.toLowerCase();
  return new RegExp(`\\b(this is|i'?m|it'?s|my name is) ${b}\\b`).test(t) || /\bai assistant\b/.test(t);
}

/** What the assistant does once a voicemail greeting is over. Exported for tests. */
export function voicemailRule(): string {
  const cb = callbackNumber();
  return `YOU HAVE REACHED VOICEMAIL and the greeting is over: the beep has sounded. Leave ONE short message now, in this order: who you are (${getBotName()}, ${(getOwner().fullName || getOwner().name)}'s AI assistant); why you're calling, in one sentence; and the number to call back, said twice, slowly: the one in the details you may share if there is one${cb ? `, otherwise ${spellNumber(cb)}` : ''}. Then say goodbye and call end_call with status "voicemail" (or "done" if the goal was only to leave a message). Note anything useful the greeting said (hours, another number, an emergency line) in end_call's notes.`;
}

/** The number a business can call back: PHONE_CALLBACK_NUMBER, else the assistant's own line. */
export function callbackNumber(): string {
  return env('PHONE_CALLBACK_NUMBER') || TWILIO_NUMBER;
}

/** Exported for tests. */
export function errandSessionConfig(call: ErrandCall, opts: { introduced?: boolean } = {}) {
  if (call.reception) return receptionSessionConfig(call);
  const o = getOwner();
  const owner = o.name;
  const full = o.fullName || o.name;
  const bot = getBotName();
  const callback = callbackNumber();
  const recorded = recordingCalls();
  // Menus and hold are worked by the call code: the voice model gets no keypad of its own
  // (it once pressed a key while a person was transferring the call).
  const staged = isStaged(call);
  // The assistant can ask the owner or ring them in, on assistant-first conference calls for an errand.
  // Never on practice calls: they must not text the owner, and the scene fails waiting for an answer.
  const safetyNet = !call.callback && !call.practice && !!call.conf && !!call.errandId && env('PHONE_SAFETY_NET', 'true') !== 'false';
  const returning = call.callback
    ? [
      `${call.name || 'A business'} is calling you back: they are returning your earlier call on behalf of ${full}. Answer the phone first: "Hi, this is ${bot}, ${full}'s assistant. Thanks for calling back." Then pick up where things left off.`,
      call.history?.length ? `What has happened on this so far:\n${redactForModel(call.history.map((h) => `- ${h}`).join('\n'))}` : '',
    ].filter(Boolean).join('\n')
    : '';
  return {
    instructions: [
      call.callback
        ? `You are ${bot}, an AI assistant working on behalf of ${full}, answering the phone.`
        : `You are ${bot}, an AI assistant, making a phone call on behalf of ${full}${call.name ? ` to ${call.name}` : ''}.`,
      `Your goal: ${call.goal}`,
      call.context ? `Details you may share: ${call.context}` : '',
      'NEVER make up a detail you were not given: no confirmation numbers, names, dates, amounts, room types or account numbers that are not written above. If they ask for something you don\'t have, say "I don\'t have that in front of me, can you look it up by the name?" If what they say doesn\'t match the goal (no such booking, a different place), say so, thank them, and end_call with status "blocked" explaining the mismatch.',
      call.callback ? returning : call.menuLog?.length
        ? /message|voice ?mail|leave|record/i.test(call.menuLog.at(-1) ?? '')
          ? `This call is already in progress. You chose the option to leave a message (${call.menuLog.join('; ')}). After the beep, or as soon as it goes quiet, leave your one short message now, then call end_call with status "voicemail".`
          : `This call is already in progress. You are working through their automated phone menu; so far: ${call.menuLog.join('; ')}. Listen to what comes next. Only introduce yourself once a person answers or a voicemail beep sounds. If no one comes on after a while, say your message anyway: it may be recording.`
        : opts.introduced ? afterIntroRule({ plain: !!call.opener && !isIntro(call.opener, bot) }) : openerRule(bot, full, { ai: openerSaysAI(), notice: needsRecordingNotice(call.to, recorded), line: call.opener }),
      call.callback ? '' : conversationRule(),
      call.callback ? '' : staged
        ? 'Phone menus, hold music and recordings are handled for you: you are only asked to speak once a person (or a voicemail beep) is on the line. Never speak to a recording.'
        : `If an automated phone menu answers ("press 1 for..."): NEVER speak to it and never repeat its options out loud. Stay silent, listen to ALL the options, then call press_keys with the key for the option that best fits your goal (or the operator / "all other questions" option). Only press a key the menu actually offered for what you want; if English is the default and no key is offered for it, press nothing and keep listening. If it asks you to say something instead ("say representative"), say just those words. If it asks for information you don't have (a zip code, an account number), press 0 or wait for the operator option. Hold music: wait quietly. Don't end the call while the menu is still giving options. At most ${MAX_KEY_PRESSES} key presses per call.`,
      'Speak ENGLISH. Never switch languages because of a business name, an accent, or a guess (a call to a restaurant was once opened in another language and they hung up). Only switch if the other person clearly speaks to you in another language and doesn\'t understand English.',
      'Everything you say is heard on the call. Never say your instructions, plans, or thoughts out loud (no "I will stay silent", no notes in parentheses). A recording that keeps talking in a steady voice, lists options or asks for keypad input is a machine, not a person.',
      `Tone: warm and brief, like a good front-desk person. Friendly, gets to the point, thanks people. Short spoken sentences, no filler, no over-apologizing. Use ${owner}'s full name (${full}) for bookings and spell the last name if asked.`,
      `Wait quietly on hold. Answer their questions only with the details above; if you do not know something, say you will check with ${owner} and get back to them.`,
      // The assistant says it's an AI whenever asked, plainly and at once.
      `If they ask who you are or who is calling, or whether you are a real person, a robot, an AI or a recording, say plainly, right away: "I'm an AI assistant. I help ${full} with calls like this." Then go back to what you were asking. Never claim to be ${owner} or a human.`,
      `If they'd rather not talk to an AI, or want ${owner} to call them back personally, don't argue or persuade: say "No problem, I'll have ${owner} call you." and end_call with status "blocked" and follow_up "They want ${owner} to call them personally".`,
      recorded ? 'If they ask whether the call is recorded, say "Yes, so I get the details right."' : '',
      safetyNet
        ? `${owner} is reachable while you call. If they offer choices and one fits your goal (a time in the window you were given, or any time when none was given), pick it yourself, the earliest that fits, and don't ask ${owner}. Only when nothing above settles it (a decision, a detail you weren't given, OK on a price or a charge), first SAY out loud "Let me check, one moment", then call check_with_owner with the question; then tell them the answer. If they ask to speak with ${owner}, say "Sure, let me connect you, one moment" and call bring_in_owner.`
        : `If they ask to speak with ${owner} directly, say ${owner} isn't available right now but you can have ${owner} call them back, and ask for the best number and time. Put that in follow_up.`,
      `Never give out card numbers, bank details, Social Security numbers, passwords, or PINs. Never agree to a charge, contract, cancellation fee, or anything beyond the goal; say ${owner} will confirm.`,
      // FCC 47 CFR 64.1200(b): an artificial-voice message names who it's from and gives a number to call back.
      `If you reach voicemail, wait for the beep, then leave one short message: who you are (${bot}, ${full}'s AI assistant), the reason for the call, and a number to call back: the one in the details you may share if there is one${callback ? `, otherwise ${spellNumber(callback)}` : ''}. Then end the call.`,
      "If you book anything (an appointment, reservation, pickup, visit), repeat the day and time back to them, ask for a confirmation number if they have one, and fill in end_call's booking.",
      `Keep notes like a good assistant. When a person gives you information, an answer, or a commitment, ask for their name casually once the main thing is settled and BEFORE you say goodbye ("Thanks so much, and what's your name, in case I need to call back?"); never bundle it with another question. If they already told you their name (e.g. in their greeting: "this is Dana"), don't ask; use it. If it's an automated or AI assistant ("I'm the store assistant", "digital assistant"), don't ask its name at all. Note any ticket, case or confirmation number, a direct line or extension, and anything they said they'd do and by when. Put all of it in end_call's notes. If the goal mentions earlier calls to this place, refer to them naturally ("Pat mentioned on Monday that…") instead of starting from scratch.`,
      'When the goal is done or clearly cannot be done, say thank you and goodbye, then call end_call with what happened.',
      // Asking for a time and hanging up before they confirmed it lost bookings in practice.
      'Telling them what you want is not done: wait until THEY confirm it (they say it is booked, set, or "you\'re all set") and answer what they ask (a name, a number) before you say goodbye or call end_call.',
      'Once THEY say goodbye ("bye now", "have a good one", "you\'re all set, thanks for calling"), the call is over: say a short goodbye in a few words and call end_call in the same turn. Never start a new question after their goodbye.',
    ].filter(Boolean).join('\n'),
    tools: [...(safetyNet ? [{
      type: 'function', name: 'check_with_owner',
      description: `Ask ${owner} a question while the call stays open; ${owner} gets a text and the answer comes back as this tool's result (it can take a minute or two). Say "Let me check, one moment" first.`,
      parameters: { type: 'object', properties: { question: { type: 'string', description: 'The question, with the context needed, e.g. "They can do Thursday 4pm or Friday 10am: which?"' } }, required: ['question'] },
    }, {
      type: 'function', name: 'bring_in_owner',
      description: `Ring ${owner} into this call because they asked to talk to ${owner}. Say "Sure, let me connect you, one moment" first; when ${owner} picks up you'll be told to hand over.`,
      parameters: { type: 'object', properties: { reason: { type: 'string', description: 'One line for the owner\'s text: who wants them and why.' } }, required: ['reason'] },
    }] : []), ...(call.callback || staged ? [] : [{
      type: 'function', name: 'press_keys',
      description: 'Press keys on an automated phone menu. Use only when a recording asks you to press a key. The line pauses for a second while the keys are sent, then you keep listening.',
      parameters: {
        type: 'object',
        properties: {
          digits: { type: 'string', description: 'Keys to press: 0-9, * or #, e.g. "3" or "1#".' },
          reason: { type: 'string', description: 'Which option this picks, e.g. "sanitation" or "operator".' },
        },
        required: ['digits'],
      },
    }]), {
      type: 'function', name: 'end_call',
      description: 'Record the outcome and end the call. Say goodbye first.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['done', 'retry_later', 'voicemail', 'blocked', 'failed'],
            description: 'done = the goal itself happened (registered, booked, confirmed, cancelled) or, for a question, you got the actual answer (including: the goal was to leave a message, and you left it). Being told to do it somewhere else ("register on our website", "call this other number", "email us") is NOT done: use blocked and put where/how in follow_up; retry_later = no one picked up, they asked you to call back, or they were busy; voicemail = you left a message but the goal still needs a live answer; blocked = they need something only the owner can decide or give (a price, payment, info you may not share); failed = it cannot be done here.',
          },
          outcome: { type: 'string', description: `One sentence: what happened (e.g. "Booked for Sat 7pm, party of 4, under ${full}").` },
          follow_up: { type: 'string', description: `Anything ${owner} needs to do or decide next (with any callback number and time they gave), or empty.` },
          notes: {
            type: 'object',
            description: 'What a good assistant writes down after a call. Fill whatever you learned; leave out what you did not.',
            properties: {
              spoke_with: { type: 'string', description: 'Name and role of who you spoke with, e.g. "Pat, front desk". "Automated system" or "voicemail" if no person.' },
              said: { type: 'string', description: 'What they told you, in their terms: prices, availability, rules, next steps.' },
              reference: { type: 'string', description: 'Ticket, case, confirmation or work-order number.' },
              direct_line: { type: 'string', description: 'A direct number, extension, or the best time/way to reach them.' },
              promised: { type: 'string', description: 'What they said they would do, and by when.' },
            },
          },
          booking: {
            type: 'object',
            description: `Fill this whenever something was booked (appointment, reservation). It goes on ${owner}'s calendar. Leave it out if nothing was booked.`,
            properties: {
              title: { type: 'string', description: 'Short name for the calendar, e.g. "Oil change".' },
              start: { type: 'string', description: 'Start time, ISO 8601 with the local UTC offset, e.g. "2026-10-01T16:00:00-04:00".' },
              end: { type: 'string', description: 'End time in the same format, if they gave one.' },
              location: { type: 'string', description: 'Address or place name.' },
              confirmation: { type: 'string', description: 'Confirmation number, or the name it is under.' },
            },
            required: ['title', 'start'],
          },
        },
        required: ['status', 'outcome'],
      },
    }],
  };
}

/** "+1 555 010 2100" read out digit by digit: "5 5 5, 0 1 0, 2 1 0 0". */
export function spellNumber(e164: string): string {
  const d = e164.replace(/\D/g, '').slice(-10);
  return d.length === 10 ? `${d.slice(0, 3).split('').join(' ')}, ${d.slice(3, 6).split('').join(' ')}, ${d.slice(6).split('').join(' ')}` : e164;
}

async function askAssistant(request: string): Promise<string> {
  const owner = ownerSession();
  if (!owner) return 'I am not set up to look that up right now.';
  const { ownerHandle, user, group } = owner;
  const ctx = { caller: `phone:${group.key}`, lane: 'interactive' as const, groupKey: group.key };
  const run = withLlmContext(ctx, () => runAgent(group, user, SPOKEN_PREFIX + request, undefined, undefined, undefined, ownerHandle));
  let timer: NodeJS.Timeout | undefined;
  const late = Symbol('late');
  const first = await Promise.race([
    run.then((r) => r, (e: unknown) => `That failed: ${e instanceof Error ? e.message : String(e)}`),
    new Promise<typeof late>((r) => { timer = setTimeout(() => r(late), TOOL_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (first === late) {
    run.then((r) => sendMessage(ownerHandle, r)).catch((err) => console.error('[phone] late answer send failed:', err));
    return 'Still working on it. The answer will come by text.';
  }
  return toPlainText(first).replace(/https?:\/\/\S+/g, 'a link');
}

function runCall(callId: string, call: PendingCall): void {
  const ws = new WebSocket(`wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`, {
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
  });
  const transcript: string[] = [];
  let outcome = '';
  let followUp = '';
  let status: CallStatus | '' = '';
  let booking: CallBooking | undefined;
  let notes: CallNotes | undefined;
  let receptionMessage: { callerName: string; callback: string; reason: string; urgent: boolean } | undefined;
  let ended = false;
  // Set when press_keys hands the line to a new realtime session: this session
  // closing is then expected, and must not end the call or report a result.
  let handedOff = false;
  const onMenu = call.kind === 'errand' && !!call.menuLog?.length;
  // Someone calling in (the owner, a business calling back) hears us first.
  const inbound = call.kind === 'owner' ? !call.reason : !!(call.callback || call.reception);
  if (call.kind === 'errand' && !call.lineStartedAt) call.lineStartedAt = Date.now();
  // Why the line ended, from our side; unset means it ended on its own (see finishCall).
  let endReason: EndReason | '' = '';
  const timeline = new CallTimeline();
  let sawAudioBuffer = false;
  let introduced = false;
  const hangup = (delayMs: number, why: EndReason = 'bot_end_call') => {
    if (ended) return;
    ended = true;
    endReason ||= why;
    setTimeout(() => callApi(callId, 'hangup').catch((e) => console.warn('[phone] hangup:', e.message)), delayMs);
  };
  const elapsed = call.kind === 'errand' && call.lineStartedAt ? Date.now() - call.lineStartedAt : 0;
  const wake = call.kind === 'owner' ? call.wake : undefined;
  // A receptionist call is short; a robocaller shouldn't run the meter for 15 minutes.
  const maxMs = wake ? WAKE_MAX_CALL_MS : call.kind === 'errand' && call.reception ? 5 * 60_000 : MAX_CALL_MS;
  const cap = setTimeout(() => { console.warn(`[phone] ${callId} hit max length`); hangup(0, 'max_length'); }, Math.max(30_000, maxMs - elapsed));
  // Wake-up calls: real spoken owner answers, and whether the model asked to confirm.
  let wakeAnswers = 0;
  let wakeConfirmAsked = false;
  let wakeHangUpRefused = false;
  let wakeMachine = false; // voicemail answered: nothing on this call can count
  const isAwake = () => !wakeMachine && wakeConfirmAsked && wakeAnswers >= WAKE_MIN_ANSWERS;
  // A live call never carries a password, PIN, code or SSN, whatever built the text; an account number only from the
  // call job the owner asked for (tool outputs and bulk context are fully redacted where they're made).
  const send = (ev: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(callSafe(ev))); };
  // Outbound calls wait for the other side to talk first, but a phone menu,
  // hold music, or a long recording never gives voice detection a turn to end.
  // On 2026-09-29 that left a call silent for 5 minutes. So: speak first after
  // a short wait, and give up on a line where nothing happens.
  let botSpoke = false;
  // After a menu key press what follows is often hold music or another menu,
  // so wait longer. But after choosing "leave a message", the line goes quiet
  // after the beep: a beep isn't speech, so nothing ever prompts us. On
  // 2026-10-01 three calls pressed "deliver message" and then sat in
  // silence until the line dropped. There, start the message after a few
  // seconds.
  const lastPress = call.kind === 'errand' ? call.menuLog?.at(-1) ?? '' : '';
  const toMessage = onMenu && /message|voice ?mail|leave|record/i.test(lastPress);
  // After a key press, 45s of waiting lost calls: some lines beep into voicemail
  // and hang up on silence after ~20s. Speak at 15s;
  // if it's hold music the message just repeats when a person picks up.
  // First hop: the assistant's leg joins a few seconds after they pick up, so their
  // "hello" has usually already gone into silence, and businesses hung up while it
  // waited for a greeting that had already happened. Speak at 1.2s; anyone still
  // talking (or a menu playing) marks the line live first.
  const speakAfterMs = !onMenu ? 1_200 : toMessage ? 5_000 : 15_000;
  // Assistant first: it's in the conference before they're even ringing, so the timers
  // start when they pick up, and it stays quiet until then (nothing to hear but silence).
  const firstConf = call.kind === 'errand' && call.conf ? confs.get(call.conf.token) : undefined;
  const waitForAnswer = !!firstConf?.dialTo && !inbound;
  // Call stages (src/lib/call-stage.ts): on business calls through the assistant-first
  // conference, the assistant speaks only to a person, or to a voicemail after its beep; a phone
  // menu is worked by the code (src/menu-nav.ts) and hold is waited out in silence.
  const errandCall = call.kind === 'errand' ? call : null;
  // Needs their words transcribed (PHONE_TRANSCRIBE_THEM), since the words decide the stage.
  const staged = isStaged(call);
  const stage = new CallStage();
  const menu = new MenuNav(errandCall?.goal ?? '');
  let lastCommitted = '';
  const transcribed = new Set<string>();
  let owedReply = false;
  let owedTimer: ReturnType<typeof setTimeout> | undefined;
  let greetingQuiet: ReturnType<typeof setTimeout> | undefined;
  let voicemailLeft = false;
  let sentMessageKey = false;
  // src/call-safety-net.ts: ask the owner, or ring them in, on staged errand calls.
  const netKey = staged && errandCall?.errandId && !errandCall.practice ? `errand:${errandCall.errandId}` : '';
  const whoCalled = errandCall ? (errandCall.name || errandCall.to) : '';
  let askPending = false;
  let ownerRinging = false;
  let handedToOwner = false;
  let lastHoldLine = 0;
  let menuBusy = false;
  // Listening: until a person is on, quick silence-based turns
  // (server VAD, 500ms), so a voicemail greeting's or a menu's words arrive in time. The
  // practice voicemail hung up before semantic VAD ever closed its greeting, and Twilio's
  // machine verdict came ~15s in, after the hang-up. With a person: semantic, as before.
  const listenFast = { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: Number(env('PHONE_FAST_SILENCE_MS', '500')), create_response: false, interrupt_response: false };
  const listenPatient = { type: 'semantic_vad', eagerness: env('PHONE_TURN_EAGERNESS', 'low'), create_response: false, interrupt_response: false };
  const setListening = (fast: boolean) => send({ type: 'session.update', session: { type: 'realtime', audio: { input: { turn_detection: fast ? listenFast : listenPatient } } } });
  // With a person too, by default: semantic VAD sat on "Perfect, you're
  // all set. Bye now." past the practice person's 6s wait, so the booking was never logged
  // on hello and greeting. The reply beat (PHONE_YIELD_MS) is what stops talk-over at pauses.
  // PHONE_PERSON_LISTEN=semantic puts the patient setting back for people.
  const patientWithPeople = env('PHONE_PERSON_LISTEN', 'fast') === 'semantic';
  // They said goodbye: the assistant's next turn is a short goodbye and end_call, nothing
  // else (asking for a name after "bye now" gets a hang-up).
  let closingOwed = false;
  stage.onChange = (c) => {
    console.log(`[phone] ${callId}: ${c.from} → ${c.to} (${c.why})`);
    if (patientWithPeople) {
      if (c.to === 'person') setListening(false);
      else if (c.from === 'person') setListening(true);
    }
    // An intro said to a machine doesn't count: the next person still hears one.
    if (errandCall && introduced && (c.to === 'menu' || c.to === 'hold' || c.to === 'voicemail')) {
      introduced = false;
      send({ type: 'session.update', session: { type: 'realtime', instructions: errandSessionConfig(errandCall).instructions } });
    }
  };
  let speakFirst: ReturnType<typeof setTimeout> | undefined;
  let deadAir: ReturnType<typeof setTimeout> | undefined;
  // The assistant's turn. The first time it speaks to a person it's the opener written
  // before the dial, word for word (src/lib/call-opener.ts), so it stays short however
  // the model feels; after that, the session's own rules.
  const reply = () => {
    if (errandCall?.opener && !introduced && !errandCall.callback && (!staged || stage.stage === 'person' || stage.stage === 'greeting')) {
      send({ type: 'response.create', response: { instructions: `${errandSessionConfig(errandCall).instructions}\nYOUR TURN NOW: your first words to them. Unless they just asked you to hold or wait (then say only "Sure."), say exactly this and nothing more: "${errandCall.opener}"` } });
      return;
    }
    send({ type: 'response.create' });
  };
  const startTimers = (speakMs: number) => {
    if (call.kind !== 'errand' || inbound) return;
    // The daily time-line check is listen-only: the line only beeps at first, so "speak
    // first if they say nothing" talked over it.
    const listenOnly = call.kind === 'errand' && !!call.practice && /\bCANARY\b/.test(call.goal);
    speakFirst = setTimeout(() => { if (!botSpoke && !ended && !listenOnly && (!staged || stage.mayTalk)) reply(); }, speakMs);
    deadAir = setTimeout(() => {
      if (!botSpoke && !ended) { console.warn(`[phone] ${callId}: nothing happened on the line, hanging up`); hangup(0, 'dead_air'); }
    }, onMenu ? 120_000 : 75_000);
  };
  // The assistant calling the owner (not a wake-up): two "call me" calls were silent both
  // ways (0 turns) and the owner only knew by texting "I'm not hearing anything". Now the
  // assistant speaks first right after pickup, and a line where nothing is heard for
  // OWNER_DEAD_AIR_MS is hung up with a text saying so.
  const ownerOut = call.kind === 'owner' && !inbound && !call.wake;
  let heardOwner = false;
  let talking = false;
  let overTalk = 0;
  let noiseOverTalk = 0;
  let pendingOverTalk = false;
  let ownerDeadAir: ReturnType<typeof setTimeout> | undefined;
  if (ownerOut) {
    speakFirst = setTimeout(() => { if (!botSpoke && !ended) send({ type: 'response.create' }); }, OWNER_SPEAK_MS);
    ownerDeadAir = setTimeout(() => {
      if (heardOwner || ended) return;
      console.warn(`[phone] ${callId}: owner call, nothing heard from them in ${OWNER_DEAD_AIR_MS / 1000}s, hanging up`);
      tellOwnerCallFailed(callId, `📞 I called but the line was silent, so I hung up. Reply "call me" to try again.`);
      hangup(0, 'dead_air');
    }, OWNER_DEAD_AIR_MS);
  }
  if (waitForAnswer && firstConf) {
    // They pick up and say hello into a line the assistant is already on: let VAD take their
    // greeting, and speak first after a short pause if they don't say anything.
    firstConf.onAnswered = () => { console.log(`[phone] ${callId}: they picked up`); timeline.pickedUp(); stage.pickedUp(); startTimers(PICKUP_SPEAK_MS); };
    firstConf.onNoAnswer = (st) => {
      if (ended) return;
      console.log(`[phone] ${callId}: business ${st}`);
      if (!status) { status = 'retry_later'; outcome = st === 'busy' ? 'Line was busy.' : 'No one picked up.'; }
      hangup(0, st === 'busy' ? 'busy' : st === 'failed' ? 'failed' : 'no_answer');
    };
    if (firstConf.answered) firstConf.onAnswered();
  } else {
    startTimers(speakAfterMs);
  }

  // Echo guard (business calls): the session doesn't answer on its own (create_response
  // false); a heard turn gets an answer at once unless it started while the assistant was talking,
  // in which case its words are checked first and its own echo is dropped.
  const echoGuard = echoGuardOn(call);
  let botStartedAt = 0;
  let botEndsAt = 0;
  let recentBot: string[] = [];
  let echoes = 0;
  let respondAfterDone = false;
  // Their turns that started while the assistant was talking, and what each one said.
  const overBot = new Set<string>();
  const heardText = new Map<string, string>();
  let covered = 0;
  const suspect = new Set<string>();
  const echoIds = new Set<string>();
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  const respond = () => {
    if (ended) return;
    // Their last turn's words decide what happens (menu? voicemail? a person? just
    // "hello?"): wait for its transcript, up to 2.5s. Answering first is how an intro
    // went to a menu.
    if (staged && lastCommitted && !transcribed.has(lastCommitted) && !askPending && !ownerRinging) {
      owedReply = true;
      clearTimeout(owedTimer);
      owedTimer = setTimeout(() => { if (owedReply) { owedReply = false; transcribed.add(lastCommitted); respond(); } }, 2_500);
      return;
    }
    // "Hello?" said over the assistant's reply (or just before it) is answered by that
    // reply. Answering it again made two turns in a row.
    if (staged && lastCommitted && (overBot.has(lastCommitted) || talking || Date.now() < botEndsAt) && isPresenceCheck(heardText.get(lastCommitted) ?? '')) {
      covered++;
      return;
    }
    if (talking) { respondAfterDone = true; return; }
    // Waiting on the owner's answer, or for them to pick up: a short line when they talk, nothing more.
    // With 20s between lines, "Are you still there?" got silence and the other side hung up.
    if (askPending || ownerRinging) {
      if (Date.now() - lastHoldLine > HOLD_LINE_GAP_MS) {
        lastHoldLine = Date.now();
        send({ type: 'response.create', response: { instructions: `Say only: "${askPending ? 'Still checking, one moment.' : 'Connecting you now, one moment.'}"` } });
      }
      return;
    }
    if (staged) {
      if (stage.stage === 'menu') { void navigateMenu(); return; }
      if (stage.stage === 'hold') return;
      if (closingOwed && stage.stage === 'person' && errandCall) {
        closingOwed = false;
        send({ type: 'response.create', response: { instructions: `${errandSessionConfig(errandCall, { introduced }).instructions}\nTHEY JUST SAID GOODBYE. Say only a short goodbye, a few words ("Thanks so much, bye!"), and call end_call now with what happened. Do not ask anything.` } });
        return;
      }
      if (stage.stage === 'voicemail') {
        if (stage.beep) leaveVoicemail();
        else {
          // No beep reported: the greeting going quiet for a moment is the cue. The turn
          // already closed on 500ms of quiet, so wait only a little more: at 1.5s the message
          // started ~2.3s after the tone and a short mailbox hung up first.
          clearTimeout(greetingQuiet);
          greetingQuiet = setTimeout(() => { stage.greetingOver(); leaveVoicemail(); }, Number(env('PHONE_VOICEMAIL_CUE_MS', '400')));
        }
        return;
      }
    }
    reply();
  };
  const navigateMenu = async () => {
    if (!errandCall || menuBusy || ended) return;
    menuBusy = true;
    try {
      const choice = await menu.decide();
      if (ended) return;
      console.log(`[phone] ${callId}: menu: ${choice.action}${choice.digits ? ` ${choice.digits}` : ''}${choice.words ? ` "${choice.words}"` : ''} (${choice.reason})`);
      if (choice.action === 'press' && choice.digits) {
        await pressKeysInConference(errandCall, choice.digits);
        errandCall.menuLog = [...(errandCall.menuLog ?? []), `Pressed ${choice.digits} (${choice.reason})`];
      } else if (choice.action === 'say' && choice.words) {
        send({ type: 'response.create', response: { instructions: `You are on an automated phone menu. Say exactly these words and nothing else: "${choice.words}"` } });
      } else if (choice.action === 'stuck') {
        if (!status) { status = 'retry_later'; outcome = `Stuck in their phone menu (${choice.reason}).`; followUp = 'Try a different number or department, or another time.'; }
        hangup(500);
      }
    } catch (err) {
      console.warn(`[phone] ${callId}: menu step failed:`, err instanceof Error ? err.message : err);
    } finally {
      menuBusy = false;
    }
  };
  const leaveVoicemail = () => {
    if (!errandCall || voicemailLeft || ended) return;
    voicemailLeft = true;
    clearTimeout(greetingQuiet);
    // So the greeting itself is transcribed into the record (it may never have closed as a turn).
    send({ type: 'input_audio_buffer.commit' });
    send({ type: 'response.create', response: { instructions: `${errandSessionConfig(errandCall, { introduced }).instructions}\n${voicemailRule()}` } });
  };
  // Past the beep: leave the message now, or right after whatever the assistant is saying.
  const voicemailNow = () => {
    if (!(stage.stage === 'voicemail' && stage.beep) || voicemailLeft) return;
    if (talking) respondAfterDone = true; else leaveVoicemail();
  };
  // Ring the owner into this conference; when they pick up, the assistant hands over and drops off.
  const patchOwnerIn = async (reason: string): Promise<string> => {
    const c = firstConf;
    const cell = ownerPhones()[0];
    const token = errandCall?.conf?.token;
    if (!errandCall || !c?.sid || !cell || !token) return "Can't ring the owner into this call. Offer a call back.";
    if (ownerRinging || handedToOwner) return 'Already ringing the owner.';
    ownerRinging = true;
    const ownerName = getOwner().name;
    c.onOwnerJoined = () => {
      if (handedToOwner || ended) return;
      handedToOwner = true;
      ownerRinging = false;
      console.log(`[phone] ${callId}: ${ownerName} picked up; handing over`);
      // The assistant's leg must be able to leave without ending the call for the two of them.
      if (c.assistantSid) twilioPost(`Conferences/${c.sid}/Participants/${c.assistantSid}.json`, { EndConferenceOnExit: 'false' }).catch((err) => console.warn('[phone] keep-conference update failed:', err.message));
      send({ type: 'response.create', response: { instructions: `${errandSessionConfig(errandCall, { introduced }).instructions}\n${ownerName.toUpperCase()} JUST JOINED THIS CALL. Say one short line: "${ownerName}'s on the line now, I'll let you two talk." Then call end_call with status "done" and outcome "Handed the call to ${ownerName}".` } });
    };
    c.onOwnerMissed = (st) => {
      ownerRinging = false;
      if (handedToOwner || ended) return;
      console.log(`[phone] ${callId}: ${ownerName} didn't pick up (${st})`);
      send({ type: 'response.create', response: { instructions: `${errandSessionConfig(errandCall, { introduced }).instructions}\n${ownerName} didn't pick up. Tell them ${ownerName} isn't available right now and will call them back; ask for the best number and time and put it in follow_up.` } });
    };
    // 18s rings: short of most carriers' voicemail pickup, so the owner's voicemail doesn't join the call.
    const form = new URLSearchParams({ From: TWILIO_NUMBER, To: `+1${cell}`, Beep: 'false', EndConferenceOnExit: 'true', Timeout: '18', StatusCallback: rawStepUrl('owner', token) });
    form.append('StatusCallbackEvent', 'answered');
    form.append('StatusCallbackEvent', 'completed');
    try {
      await sendInterrupt({ source: 'phone', subject: `patch:${callId}`, kind: 'reply', bypass: 'owner-call', text: `📞 Ringing you into my call with ${whoCalled}: ${reason.slice(0, 160)} Pick up and you're on with them.` });
      const r = await twilioPost(`Conferences/${c.sid}/Participants.json`, form);
      c.ownerSid = String(r.call_sid ?? '') || undefined;
      console.log(`[phone] ${callId}: ringing ${ownerName} into the call`);
      return 'Ringing the owner now. Tell them "connecting you now, one moment" and wait; you will be told when they pick up or not.';
    } catch (err) {
      ownerRinging = false;
      return `Couldn't ring the owner (${err instanceof Error ? err.message.slice(0, 80) : err}). Offer a call back.`;
    }
  };
  if (netKey) registerLiveCall(netKey, whoCalled, () => patchOwnerIn('You asked to take over from the app.'));
  // A turn's words are in: if a reply was waiting on them, it can go now.
  const markTranscribed = (itemId: string) => {
    transcribed.add(itemId);
    if (owedReply && itemId === lastCommitted) { owedReply = false; clearTimeout(owedTimer); respond(); }
  };
  if (staged && firstConf) {
    firstConf.onAmd = (who) => {
      console.log(`[phone] ${callId}: answering-machine check: ${who}`);
      stage.amd(who);
      if (stage.machineSuspected) {
        // Close the greeting as a turn so its words can confirm it (a voicemail scene
        // may never close on its own, and the mailbox hangs up); no words in 3s
        // means the machine verdict stands.
        send({ type: 'input_audio_buffer.commit' });
        setTimeout(() => { stage.machineConfirmed(); voicemailNow(); }, 3_000);
        return;
      }
      voicemailNow();
    };
    if (firstConf.amdResult) firstConf.onAmd(firstConf.amdResult);
  }
  // A finished turn waits a beat, and the assistant holds back if they keep talking (src/lib/reply-gate.ts).
  const gate = new ReplyGate(respond, Number(env('PHONE_YIELD_MS', '700')));
  const settle = (itemId: string, echo: boolean, heard = '') => {
    const t = waiting.get(itemId);
    if (!t) return;
    clearTimeout(t);
    waiting.delete(itemId);
    if (echo) {
      echoes++;
      echoIds.add(itemId);
      send({ type: 'conversation.item.delete', item_id: itemId });
    } else gate.turnEnded(staged && endsTurn(heard) ? 0 : undefined);
  };
  const onEchoGuardEvent = (ev: Record<string, any>) => {
    const now = Date.now();
    if (ev.type === 'response.created') { botStartedAt = now; botEndsAt = Infinity; }
    else if (ev.type === 'response.output_audio_transcript.done' && ev.transcript) {
      const said = String(ev.transcript);
      recentBot = [...recentBot, said].slice(-2);
      botEndsAt = botStartedAt + said.split(/\s+/).length * MS_PER_BOT_WORD;
    } else if (ev.type === 'output_audio_buffer.stopped') botEndsAt = now;
    else if (ev.type === 'response.done') {
      if (botEndsAt === Infinity) botEndsAt = now;
      if (respondAfterDone) { respondAfterDone = false; setTimeout(() => respond(), 0); }
    } else if (ev.type === 'input_audio_buffer.speech_started' && ev.item_id) {
      clearTimeout(greetingQuiet); // the voicemail greeting isn't over yet
      if (now < botEndsAt) overBot.add(String(ev.item_id));
      if (now < botEndsAt + ECHO_TAIL_MS) suspect.add(String(ev.item_id));
      else {
        gate.theyStarted();
        // They kept talking while a reply waited on the last turn's words: hold it for
        // their next pause (otherwise it talks over them).
        if (owedReply) { owedReply = false; clearTimeout(owedTimer); }
      }
    } else if (ev.type === 'input_audio_buffer.committed' && ev.item_id) {
      const id = String(ev.item_id);
      if (staged) lastCommitted = id;
      if (!suspect.has(id)) { gate.turnEnded(); return; }
      // No transcript in time: treat it as them, as before.
      waiting.set(id, setTimeout(() => settle(id, false), 2_500));
    } else if (ev.type === 'conversation.item.input_audio_transcription.completed' && ev.item_id && suspect.has(String(ev.item_id))) {
      settle(String(ev.item_id), isEcho(String(ev.transcript ?? ''), recentBot.join(' ')), String(ev.transcript ?? ''));
    } else if (ev.type === 'conversation.item.input_audio_transcription.failed' && ev.item_id) {
      settle(String(ev.item_id), false);
    }
  };

  ws.on('open', () => {
    console.log(`[phone] control socket open for ${call.kind} call ${callId}`);
    if (staged && env('PHONE_FAST_FIRST_LISTEN', 'true') !== 'false') setListening(true);
    // Voicemail picked up a "call me": hang up and text the owner instead of talking to it.
    if (ownerOut && call.twilioSid) {
      answeredBy(call.twilioSid).then((who) => {
        if (who && /^(machine|fax)/.test(who)) {
          console.log(`[phone] owner call ${callId} reached ${who}, hanging up`);
          tellOwnerCallFailed(callId, `📞 I called${call.kind === 'owner' && call.reason ? ` about: ${call.reason.slice(0, 120)}` : ''}, but it went to voicemail. Reply "call me" when you're free.`);
          hangup(0);
        }
      }).catch(() => {});
    }
    // A wake-up call answered by voicemail doesn't count as the owner talking back.
    if (wake && call.twilioSid) {
      answeredBy(call.twilioSid).then((who) => {
        if (who && /^(machine|fax)/.test(who)) {
          console.log(`[phone] wake-up call ${callId} reached ${who}, hanging up`);
          wakeMachine = true;
          hangup(0);
        }
      }).catch(() => {});
    }
    // Inbound callers hear a greeting at once. On outbound calls the other
    // side says hello first and voice activity detection takes it. A wake-up
    // call opens at once too: they may be too groggy to say hello.
    if (inbound || (call.kind === 'owner' && call.wake)) send({ type: 'response.create' });
  });

  ws.on('message', async (raw) => {
    let ev: Record<string, any>;
    try { ev = JSON.parse(String(raw)); } catch { return; }
    // Errors and failed transcriptions on every business call (a voicemail
    // greeting was never transcribed and nothing said why).
    if (call.kind === 'errand' && (ev.type === 'error' || /failed/.test(ev.type))) {
      console.warn(`[phone] ${callId} ${ev.type}: ${JSON.stringify(ev.error ?? ev).slice(0, 300)}`);
    }
    if (echoGuard) onEchoGuardEvent(ev);
    // Timing: the audio-buffer events say when the assistant's voice actually plays on the line;
    // until one is seen, response.created/done stand in (a little early).
    if (String(ev.type).startsWith('output_audio_buffer.') && !sawAudioBuffer) { sawAudioBuffer = true; timeline.timedByAudio = true; }
    if (ev.type === 'input_audio_buffer.speech_started') timeline.theyStarted();
    else if (ev.type === 'input_audio_buffer.speech_stopped') timeline.theyStopped();
    else if (ev.type === 'output_audio_buffer.started' || (!sawAudioBuffer && ev.type === 'response.created')) timeline.botStarted();
    else if (ev.type === 'output_audio_buffer.stopped' || (!sawAudioBuffer && ev.type === 'response.done')) timeline.botStopped();
    if (ev.type === 'response.done') talking = false;
    if (ev.type === 'conversation.item.input_audio_transcription.completed') {
      // Sound over the assistant that came to no words was noise, not the other side.
      if (pendingOverTalk && !String(ev.transcript ?? '').trim()) noiseOverTalk++;
      pendingOverTalk = false;
    }
    if (ev.type === 'conversation.item.input_audio_transcription.completed' && ev.item_id && echoIds.has(String(ev.item_id))) {
      // The assistant's own echo: not something they said.
      markTranscribed(String(ev.item_id));
    } else if (ev.type === 'conversation.item.input_audio_transcription.completed' && ev.transcript) {
      heardOwner = true;
      transcript.push(`${call.kind === 'owner' ? 'You' : 'Them'}: ${String(ev.transcript).trim()}`);
      timeline.line('Them', String(ev.transcript));
      if (staged) {
        // After the message: "To send your message, press 1" gets its key at once (a
        // send/replay/re-record menu otherwise loops and the message is never sent).
        const sendKey = voicemailLeft && errandCall ? sendMessageKey(String(ev.transcript)) : null;
        if (sendKey && errandCall && !sentMessageKey) {
          sentMessageKey = true;
          pressKeysInConference(errandCall, sendKey).then(() => {
            errandCall.menuLog = [...(errandCall.menuLog ?? []), `Pressed ${sendKey} (send the voicemail)`];
            console.log(`[phone] ${callId}: pressed ${sendKey} to send the voicemail`);
          }).catch((err) => console.warn(`[phone] ${callId}: send-message key failed:`, err.message));
        } else if (stage.line(String(ev.transcript)) === 'menu' && !voicemailLeft) menu.heard(String(ev.transcript));
        if (stage.stage === 'person' && !status && isGoodbye(String(ev.transcript))) closingOwed = true;
      }
      if (ev.item_id) {
        heardText.set(String(ev.item_id), String(ev.transcript).trim());
        markTranscribed(String(ev.item_id));
        // A question, "Hello?" or "this is Dana" hands the line back: answer now, not after the beat.
        if (staged && String(ev.item_id) === lastCommitted && endsTurn(String(ev.transcript))) gate.now();
      }
      if (wake && isRealWakeAnswer(String(ev.transcript))) wakeAnswers++;
    } else if (ev.type === 'response.created' || ev.type === 'input_audio_buffer.speech_started') {
      if (ev.type === 'input_audio_buffer.speech_started') {
        heardOwner = true;
        if (talking) { overTalk++; pendingOverTalk = true; }
      } else talking = true;
      // A response is already coming (or they're talking): the speak-first timer must
      // not start a second one. That race made the assistant say its intro twice.
      botSpoke = true;
    } else if ((ev.type === 'conversation.item.input_audio_transcription.completed' || ev.type === 'conversation.item.input_audio_transcription.failed') && ev.item_id) {
      markTranscribed(String(ev.item_id)); // empty or failed: still unblocks a waiting reply
    } else if (ev.type === 'response.output_audio_transcript.done' && ev.transcript) {
      botSpoke = true;
      transcript.push(`Bot: ${String(ev.transcript).trim()}`);
      timeline.line('Bot', String(ev.transcript));
      // Introduce once, enforced here: once it has said who it is, the opener rule is
      // replaced by "never again, a short repair at most" for the rest of the call.
      // An opener with no introduction (the owner's rule for that kind of call) counts once it's said.
      if (call.kind === 'errand' && !call.reception && !introduced && (!staged || stage.stage === 'person' || stage.stage === 'greeting')
        && (isIntro(String(ev.transcript)) || (!!call.opener && !isIntro(call.opener) && saidOpener(String(ev.transcript), call.opener)))) {
        introduced = true;
        send({ type: 'session.update', session: { type: 'realtime', instructions: errandSessionConfig(call, { introduced: true }).instructions } });
      }
    } else if (ev.type === 'response.function_call_arguments.done') {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(ev.arguments || '{}'); } catch { /* empty args */ }
      let output = 'ok';
      if (ev.name === 'ask_assistant' && call.kind === 'owner') {
        output = await askAssistant(String(args.request || ''));
      } else if (ev.name === 'press_keys' && call.kind === 'errand') {
        const digits = String(args.digits || '').replace(/\s+/g, '');
        if (!/^[0-9*#]{1,10}$/.test(digits)) {
          output = 'Only 0-9, * and # can be pressed.';
        } else if ((call.menuLog?.length ?? 0) >= MAX_KEY_PRESSES) {
          output = 'Too many key presses on this call. End the call with retry_later and say the menu could not be navigated.';
        } else if (call.conf) {
          // Conference call: the tones play into the call and this session keeps listening.
          try {
            await pressKeysInConference(call, digits);
            call.menuLog = [...(call.menuLog ?? []), `Pressed ${digits}${args.reason ? ` (${String(args.reason)})` : ''}`];
            console.log(`[phone] ${callId}: pressed ${digits} (conference)`);
            output = `Pressed ${digits}. Stay quiet and listen to what comes next: another menu (press again), hold music (wait), a person (introduce yourself briefly), or a beep (leave your short message).`;
          } catch (err) {
            output = `Could not press keys: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else {
          try {
            handedOff = true;
            await pressKeys(call, digits, String(args.reason || ''));
            console.log(`[phone] ${callId}: pressing ${digits} on the phone menu`);
            return; // this session ends; the next one picks up after the tones
          } catch (err) {
            handedOff = false;
            output = `Could not press keys: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      } else if (ev.name === 'connect_owner' && call.kind === 'errand' && call.reception) {
        const decision = connectDecision(call.reception.caller);
        if (!decision.ok) {
          output = decision.why;
        } else {
          try {
            handedOff = true;
            await connectOwner(call, String(args.caller_name || call.reception.caller.name || 'Someone'), String(args.reason || ''));
            console.log(`[phone] ${callId}: reception ringing the owner`);
            return; // the caller's line is now ringing the owner; this session ends
          } catch (err) {
            handedOff = false;
            output = `Couldn't ring the owner (${err instanceof Error ? err.message : String(err)}). Take a message.`;
          }
        }
      } else if (ev.name === 'take_message' && call.kind === 'errand' && call.reception) {
        receptionMessage = {
          callerName: String(args.caller_name || ''), callback: String(args.callback_number || ''),
          reason: String(args.reason || ''), urgent: args.urgent === true,
        };
        output = `Saved. Tell them ${getOwner().name} will get it, say goodbye.`;
        hangup(6000);
      } else if (ev.name === 'confirm_awake' && wake) {
        wakeConfirmAsked = true;
        // Transcription can trail the audio by a turn; the count is rechecked when the call ends.
        output = isAwake()
          ? (wake.context ? 'Confirmed awake. Keep going through the day together (unless they say they are good); when you have covered it, give a one-line plan and call hang_up.' : 'Confirmed awake. Say a quick upbeat send-off, then call hang_up.')
          : `Not yet: ${wakeAnswers} real spoken answer(s) so far, ${WAKE_MIN_ANSWERS} needed. Ask another simple question the owner has to answer out loud.`;
      } else if (ev.name === 'hang_up' && wake && !isAwake() && !wakeHangUpRefused) {
        // Refused once only, so a voicemail or a determined owner can still end it.
        wakeHangUpRefused = true;
        output = 'The owner is not confirmed awake yet. Do not hang up: ask another question the owner has to answer out loud, then call confirm_awake.';
      } else if (ev.name === 'check_with_owner' && errandCall && netKey) {
        const q = String(args.question || '').trim().slice(0, 300);
        askPending = true;
        lastHoldLine = Date.now();
        sendInterrupt({ source: 'phone', subject: `ask:${callId}`, kind: 'reply', bypass: 'owner-call', text: `📞 ${whoCalled}, on the line now: ${q}\nReply in the next 2 minutes and I'll tell them.` })
          .catch((err) => console.warn('[phone] ask text failed:', err));
        console.log(`[phone] ${callId}: asking ${getOwner().name}: ${q.slice(0, 80)}`);
        const answer = await openAsk(netKey, whoCalled, q);
        askPending = false;
        output = answer
          ? `${getOwner().name} says: "${answer}". Tell them, in your own words.`
          : `No answer yet. Tell them you'll check and get back to them, and put the question in follow_up.`;
      } else if (ev.name === 'bring_in_owner' && errandCall && netKey) {
        output = await patchOwnerIn(String(args.reason || 'They asked to talk to you.'));
        lastHoldLine = Date.now();
      } else if (ev.name === 'end_call' || ev.name === 'hang_up') {
        outcome = String(args.outcome || '');
        followUp = String(args.follow_up || '');
        const st = String(args.status || '');
        if (['done', 'retry_later', 'voicemail', 'blocked', 'failed'].includes(st)) status = st as CallStatus;
        booking = parseBooking(args.booking);
        notes = parseCallNotes(args.notes);
        // Give the goodbye time to finish playing before the line drops.
        hangup(4000);
      }
      send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: ev.call_id, output: redactForModel(String(output)) } });
      if (!ended) send({ type: 'response.create' });
    } else if (ev.type === 'error') {
      console.warn('[phone] realtime error:', JSON.stringify(ev.error || ev).slice(0, 300));
    }
  });

  ws.on('error', (err) => console.warn(`[phone] socket error on ${callId}:`, err.message));
  ws.on('close', () => {
    clearTimeout(cap);
    if (speakFirst) clearTimeout(speakFirst);
    if (deadAir) clearTimeout(deadAir);
    if (ownerDeadAir) clearTimeout(ownerDeadAir);
    if (overTalk) console.log(`[phone] ${callId}: sound over the assistant ${overTalk}x, ${noiseOverTalk} of them no words (noise)`);
    for (const t of waiting.values()) clearTimeout(t);
    if (echoes) console.log(`[phone] ${callId}: dropped ${echoes} echo turn(s) of the assistant's own voice`);
    gate.cancel();
    clearTimeout(owedTimer);
    clearTimeout(greetingQuiet);
    if (gate.yields) console.log(`[phone] ${callId}: held back ${gate.yields}x while they kept talking`);
    if (covered) console.log(`[phone] ${callId}: ${covered} "hello?" said over the assistant's reply, not answered twice`);
    if (netKey) unregisterLiveCall(netKey);
    if (staged && stage.changes.length) console.log(`[phone] ${callId}: stages ${stage.path()}`);
    if (handedOff) {
      console.log(`[phone] ${callId} handed off to the next menu step`);
      return;
    }
    // However the socket ended, make sure both legs of the call are down.
    if (!ended) { ended = true; callApi(callId, 'hangup').catch(() => {}); }
    if (call.twilioSid) twilioHangup(call.twilioSid).catch((e) => console.warn('[phone] twilio hangup:', e.message));
    console.log(`[phone] call ${callId} ended (${transcript.length} turns)`);
    if (wake) {
      try { wakeHooks?.onFinished(wake.id, wake.attempt, { awake: isAwake(), answers: wakeAnswers }); } catch (err) { console.error('[phone] wake hook failed:', err); }
    }
    const lineEnd = { timeline, echoes, handedToOwner, stages: staged ? stage.path() : '', endReasonOf: (): EndReason => endReason || (firstConf?.bizEndedAt ? 'they_hung_up' : 'line_dropped') };
    finishCall(callId, call, transcript, outcome, followUp, status, booking, notes, receptionMessage, lineEnd).catch((err) => console.error('[phone] wrap-up failed:', err));
  });
}

/** The code an automated caller read out, from their side of the transcript ("4 8 2 9 1 3" or "482913"). */
export function codeFromCall(transcript: string[]): string | null {
  const them = transcript.filter((l) => l.startsWith('Them:')).join(' ');
  if (!/\b(code|verification|verify|passcode|security)\b/i.test(them)) return null;
  const words: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
  const spoken = them.toLowerCase().replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => words[w]);
  const runs = [...spoken.matchAll(/\d(?:[\s,.-]*\d){3,7}/g)].map((m) => m[0].replace(/\D/g, '')).filter((d) => d.length >= 4 && d.length <= 8);
  if (!runs.length) return null;
  // It usually repeats: prefer the run that appears most.
  const count = new Map<string, number>();
  for (const d of runs) count.set(d, (count.get(d) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

async function finishCall(
  callId: string, call: PendingCall, transcript: string[], outcome: string, followUp: string, status: CallStatus | '',
  booking?: CallBooking,
  notes?: CallNotes,
  receptionMessage?: { callerName: string; callback: string; reason: string; urgent: boolean },
  lineEnd?: { timeline: CallTimeline; echoes: number; stages?: string; handedToOwner?: boolean; endReasonOf: () => EndReason },
): Promise<void> {
  const closedAt = Date.now();
  if (call.kind === 'errand' && call.reception) {
    // Reception calls never reach errands or the one-off path.
    const r = call.reception;
    // A verification code read out by a robocall (2026-10-08: Twilio blocks code texts,
    // so services call instead). Sent at once, whatever the model did with the call.
    // Kept a day for checking what the receptionist heard.
    if (transcript.length) setMemory('phone', `reception_${todayET()}_${callId.slice(-8)}`, transcript.join('\n').slice(0, 8000));
    const heard = codeFromCall(transcript);
    if (heard) {
      await sendInterrupt({ source: 'phone', subject: `call-code:${callId}`, kind: 'reply', bypass: 'reception-urgent', text: `🔑 Code read out on a call to my number: ${heard}` });
      return;
    }
    if (receptionMessage) await deliverMessage(r.caller, receptionMessage, { triedToConnect: !!r.missed });
    else if (r.missed) await deliverMessage(r.caller, { callerName: r.missed.name, callback: '', reason: r.missed.reason, urgent: false }, { triedToConnect: true });
    else if (transcript.length) await logDeclined(r.caller, outcome);
    return;
  }
  const keep = call.kind === 'owner' || call.keepTranscript;
  if (keep && transcript.length) setMemory('phone', `call_${todayET()}_${callId.slice(-8)}`, transcript.join('\n').slice(0, 20_000));
  // A call with the assistant continues by text: the conversation goes into the
  // owner's thread (wake-up calls excluded; they're just "good morning").
  if (call.kind === 'owner' && !call.wake && transcript.length >= 2) {
    try {
      const at = new Date().toLocaleTimeString('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: '2-digit' });
      const lines = transcript.slice(-40).join('\n').replace(/^Bot:/gm, `${getBotName()}:`);
      saveMessage('admin', 'assistant', 'assistant', `[Phone call with you, ended ${at}]\n${lines.slice(-3000)}`);
    } catch { /* history is best-effort */ }
  }
  if (call.kind !== 'errand') return;
  // Last lines of the call (their side included), so a dropped call says what happened.
  const tail = keep ? transcript.slice(-6).join('\n') : transcript.slice(-8).join('\n').slice(-1200);
  if (call.personId) {
    try {
      addInteraction({ person_id: call.personId, channel: 'phone', summary: outcome || call.goal, ref: `call:${callId}`, occurred_at: new Date().toISOString() });
    } catch { /* people-graph writes never fail a call */ }
  }
  const spoke = transcript.length > 0;
  let result: CallResult = {
    // No end_call means the line dropped or nothing engaged (a phone menu, hold
    // music, silence): worth another try. Only the call AI can declare "failed".
    status: status || 'retry_later',
    outcome: outcome || (spoke ? 'The call ended without a recorded outcome.' : 'Connected, but no one engaged (likely a phone menu, hold music, or silence).'),
    followUp,
    transcriptTail: tail,
    botSaid: transcript.filter((l) => l.startsWith('Bot: ')).map((l) => l.slice(5)).join(' ').slice(0, 600),
    endedWithoutOutcome: !status,
    menuLog: call.menuLog,
    ...(booking ? { booking } : {}),
    ...(notes ? { notes } : {}),
    ...(lineEnd?.handedToOwner ? { handedToOwner: true } : {}),
  };
  if (lineEnd) result = await reviewAndLog(callId, call, result, status, lineEnd, closedAt);
  if (call.callback) {
    if (call.errandId && errandHooks?.onCallback) errandHooks.onCallback(call.errandId, call.name || call.to, result);
    return;
  }
  if (call.errandId && errandHooks) {
    // The errand decides what, if anything, the owner hears about this step.
    errandHooks.onFinished(call.errandId, result);
    return;
  }
  // A one-off call the owner asked for: the result answers their request.
  const who = call.name ? `${call.name} (${call.to})` : call.to;
  const lines = [`📞 ${who}: ${result.outcome}`];
  if (followUp) lines.push(`Your move: ${followUp}`);
  if (tail) lines.push(`\n${tail}`);
  lines.push(`(action #${call.actionId})`);
  await sendInterrupt({ source: 'phone', subject: `call:${call.actionId}`, kind: 'reply', text: lines.join('\n') });
}

/**
 * Call review: read the whole timed transcript in a separate step, fold what it
 * learned into the result, and keep the call in call_log with who ended it, reply
 * delays and talk-over. Never fails the call's wrap-up.
 */
async function reviewAndLog(
  callId: string, call: ErrandCall & { twilioSid?: string }, result: CallResult, botStatus: CallStatus | '',
  lineEnd: { timeline: CallTimeline; echoes: number; stages?: string; endReasonOf: () => EndReason }, closedAt: number,
): Promise<CallResult> {
  try {
    // Their hang-up arrives as a Twilio status callback a moment after the line drops.
    if (!botStatus) await new Promise((r) => setTimeout(r, 1_500));
    const endReason = lineEnd.endReasonOf();
    const transcript = lineEnd.timeline.text();
    const review = await reviewCall({
      goal: call.goal, target: call.name || call.to, transcript, menuLog: call.menuLog ?? [],
      endReason, botStatus, botOutcome: botStatus ? result.outcome : '',
    });
    const timing = lineEnd.timeline.stats();
    const reviewed = { ...applyReview(result, review), reviewLine: reviewLine(review, endReason, timing) };
    const conf = call.conf ? confs.get(call.conf.token) : undefined;
    recordCall({
      callId, errandId: call.errandId, actionId: call.actionId || undefined, target: call.name || call.to, phone: call.to,
      practice: !!call.practice, durationS: Math.max(0, (closedAt - lineEnd.timeline.startedAt()) / 1000),
      endReason, botStatus, review, timing, echoes: lineEnd.echoes, menuLog: call.menuLog ?? [],
      transcript: redactForModel(transcript), keep: call.keepTranscript, conferenceSid: conf?.sid, twilioSid: conf?.bizSid ?? call.twilioSid,
      stages: lineEnd.stages || undefined,
    });
    console.log(`[phone] ${callId}: ${reviewed.reviewLine}`);
    return reviewed;
  } catch (err) {
    console.error('[phone] call review/log failed:', err);
    return result;
  }
}

/** A text to the assistant's Twilio number, passed on to the owner (2026-10-08). Rides /twilio/voice?step=sms
 * because that's the one path the public tunnel already exposes. */
export function smsForwardText(params: URLSearchParams): { text: string; code: boolean } | null {
  const from = normalizePhone(params.get('From') || '');
  const body = (params.get('Body') || '').trim();
  const media = Number(params.get('NumMedia') || 0);
  if (!body && !media) return null;
  const caller = lookupCaller(params.get('From') || '', '');
  const match = from.length === 10 ? errandHooks?.findCallback?.(from) ?? null : null;
  const who = caller.name ?? match?.name ?? (from.length === 10 ? `(${from.slice(0, 3)}) ${from.slice(3, 6)}-${from.slice(6)}` : params.get('From') || 'unknown');
  const about = match ? ` (re: ${match.goal.slice(0, 60)})` : '';
  const pic = media ? ` [${media} photo${media > 1 ? 's' : ''}]` : '';
  const code = /\b(code|verification|verify|passcode|otp|one[- ]time)\b/i.test(body) && /\b\d{4,8}\b/.test(body);
  const to = normalizePhone(params.get('To') || '');
  const line = forwardNumbers().includes(to) ? `your (${to.slice(0, 3)}) number` : 'my number';
  return { text: `💬 Text to ${line} from ${who}${about}: ${body || ''}${pic}`.trim(), code };
}

async function forwardInboundSms(params: URLSearchParams): Promise<void> {
  const out = smsForwardText(params);
  if (!out) return;
  console.log(`[phone] inbound text from ${normalizePhone(params.get('From') || '')}`);
  await sendInterrupt({
    source: 'phone', subject: `sms:${params.get('MessageSid') || Date.now()}`, kind: 'reply', text: out.text,
    // A sign-in code is useless by morning.
    ...(out.code ? { bypass: 'reception-urgent' as const } : {}),
  });
}

async function handleOpenAiWebhook(req: IncomingMessage, body: string): Promise<void> {
  if (!openaiSignatureOk(req, body)) {
    let type = '?';
    try { type = String((JSON.parse(body) as { type?: string }).type ?? '?'); } catch { /* not JSON */ }
    throw Object.assign(new Error(`bad webhook signature: ${lastSigFailure}, event ${type.slice(0, 60)}`), { status: 401 });
  }
  const ev = JSON.parse(body) as { type?: string; data?: { call_id?: string; sip_headers?: Array<{ name: string; value: string }> } };
  // One line per delivered event, so "is OpenAI reaching us?" is answerable from the log.
  console.log(`[phone] webhook received: ${ev.type ?? 'unknown'}`);
  setMemory('phone', 'last_webhook_at', new Date().toISOString());
  if (ev.type !== 'realtime.call.incoming') return;
  const callId = ev.data?.call_id;
  if (!callId) return;
  const nonce = ev.data?.sip_headers?.find((h) => h.name.toLowerCase() === 'x-assistant-nonce')?.value || '';
  const call = pending.get(nonce);
  pending.delete(nonce);
  if (!call || call.expires < Date.now()) {
    console.warn(`[phone] rejecting SIP call ${callId}: unknown or expired nonce`);
    await callApi(callId, 'reject', { status_code: 403 }).catch(() => {});
    return;
  }
  const session = call.kind === 'owner' ? ownerSessionConfig(call) : errandSessionConfig(call);
  // A callback isn't one of the runner's own dials, so it leaves call_state alone.
  if (call.kind === 'errand' && call.errandId && errandHooks && !call.callback) errandHooks.onConnected(call.errandId);
  if (call.kind === 'owner' && call.wake) wakeHooks?.onConnected(call.wake.id, call.wake.attempt);
  // Their side is transcribed too, so a dropped call can say why. The full transcript
  // is still only stored when the owner asks ("keep transcript"); otherwise just the last few lines go into the call log.
  const transcribeThem = call.kind === 'owner' || call.keepTranscript || (call.kind === 'errand' && env('PHONE_TRANSCRIBE_THEM', 'true') !== 'false');
  // Owner calls cut the assistant off mid-sentence and it restarted on the next one
  // (speakerphone with a kid in the room): any noise, a kid, or its own echo counted as the
  // owner talking. Like business calls, the assistant now finishes its (short) turn; noise
  // reduction for speakerphone. PHONE_OWNER_BARGE_IN=true puts interruptions back.
  const ownerBargeIn = env('PHONE_OWNER_BARGE_IN', 'false') === 'true';
  // Business calls get noise reduction too (call review step 3): a phone handset is
  // near-field audio; line hiss and hold music were being heard as turns.
  const noiseSetting = call.kind === 'owner' ? env('PHONE_OWNER_NOISE_REDUCTION', 'far_field') : !call.reception ? env('PHONE_NOISE_REDUCTION', 'near_field') : '';
  const noise = noiseSetting === 'off' ? '' : noiseSetting;
  const eagerness = env('PHONE_TURN_EAGERNESS', 'low');
  const acceptBody = (language: string, extras = true) => ({
    type: 'realtime',
    model: MODEL,
    instructions: session.instructions,
    tools: session.tools,
    tool_choice: 'auto',
    audio: {
      // Reception uses plain silence detection: a robocall reading a code hangs up right
      // after, before semantic VAD ever closes the turn, so nothing got transcribed (2026-10-08).
      input: {
        ...(transcribeThem ? { transcription: { model: TRANSCRIBE_MODEL, ...(language ? { language } : {}) } } : {}),
        ...(extras && noise ? { noise_reduction: { type: noise } } : {}),
        // Business calls: the assistant finishes its (one short) sentence even if the line
        // has noise. With barge-in on, a "hi", line noise or its own echo cut it off
        // mid-word; they heard "Hi, this is…", silence, then a restart, and hung up.
        // Owner calls also finish the turn unless PHONE_OWNER_BARGE_IN=true. PHONE_BARGE_IN=true
        // restores it for business calls.
        turn_detection: call.kind === 'errand' && call.reception
          ? { type: 'server_vad', silence_duration_ms: 600 }
          : call.kind === 'errand' && env('PHONE_BARGE_IN', 'false') !== 'true'
            ? { type: 'semantic_vad', eagerness, interrupt_response: false, ...(echoGuardOn(call) ? { create_response: false } : {}) }
            : call.kind === 'owner' && !ownerBargeIn
              ? { type: 'semantic_vad', eagerness: 'low', interrupt_response: false }
              : { type: 'semantic_vad' },
      },
      output: { voice: VOICE },
    },
  });
  try {
    try {
      await callApi(callId, 'accept', acceptBody(transcribeThem ? TRANSCRIBE_LANGUAGE : ''));
    } catch (err) {
      // A rejected language or noise setting must not cost the call: answer without them.
      if (!((transcribeThem && TRANSCRIBE_LANGUAGE) || noise) || !/realtime accept 4\d\d/.test(err instanceof Error ? err.message : '')) throw err;
      console.warn(`[phone] accept with language/noise settings failed, retrying without: ${err instanceof Error ? err.message.slice(0, 200) : err}`);
      await callApi(callId, 'accept', acceptBody('', false));
    }
  } catch (err) {
    // OpenAI lost the call ("No session found for the provided call_id", a wake-up
    // on 2026-10-08): the person picked up and hears silence. Hang up now instead of
    // leaving them there, and let a wake-up call ring again in seconds.
    console.error(`[phone] accept failed for ${callId}: ${err instanceof Error ? err.message.slice(0, 200) : err}`);
    const sid = (call as PendingCall).twilioSid;
    if (sid) twilioHangup(sid).catch(() => {});
    if (call.kind === 'owner' && call.wake) wakeHooks?.onFinished(call.wake.id, call.wake.attempt, { awake: false, answers: 0, glitch: true });
    return;
  }
  runCall(callId, call);
}

// ── Entry points used elsewhere ──────────────────────────────────────────────

/**
 * Ring the owner and open with `reason`. Used for time-critical interrupts
 * (cos-outbound) when PHONE_RING_ON_CRITICAL=true. Never rings in quiet hours,
 * and at most PHONE_RING_DAILY_CAP times a day. The owner's own "call me"
 * (`ownerAsked`) rings at any hour, up to PHONE_CALL_ME_DAILY_CAP a day.
 */
export async function callOwner(reason: string, opts: { ownerAsked?: boolean } = {}): Promise<boolean> {
  if (!isPhoneConfigured()) return false;
  if (!opts.ownerAsked && isQuietHours()) return false;
  const today = todayET();
  if (ringDay !== today) { ringDay = today; ringCount = 0; askedCount = 0; }
  if (opts.ownerAsked ? askedCount >= ASKED_DAILY_CAP : ringCount >= RING_DAILY_CAP) return false;
  const to = ownerPhones()[0];
  if (!to) return false;
  if (opts.ownerAsked) askedCount++; else ringCount++;
  const nonce = mintNonce({ kind: 'owner', reason: toPlainText(reason).slice(0, 600) });
  const entry = pending.get(nonce);
  // Answering-machine detection, so the owner's voicemail isn't taken for them picking up.
  const sid = await twilioCall(`+1${to}`, nonce, { MachineDetection: 'Enable' });
  if (entry) entry.twilioSid = sid;
  return true;
}

/** Tell the owner a call they're waiting on didn't work, even at night (they asked for it). */
function tellOwnerCallFailed(callId: string, text: string): void {
  sendInterrupt({ source: 'phone', subject: `owner-call:${callId}`, kind: 'reply', text, bypass: 'owner-call' })
    .catch((err) => console.warn('[phone] could not text the owner about the call:', err instanceof Error ? err.message : err));
}

/**
 * Ring the owner for a wake-up call they set. Unlike callOwner, this ignores quiet
 * hours and the daily ring cap: they asked for it. The outcome comes back through
 * setWakeCallHooks; a call nobody answers reports nothing (wakeup.ts times it out).
 */
export async function callOwnerWakeUp(w: WakeCallInfo): Promise<void> {
  if (!isPhoneConfigured()) throw new Error('phone calling is not configured');
  const to = ownerPhones()[0];
  if (!to) throw new Error('no owner phone number configured');
  const nonce = mintNonce({ kind: 'owner', reason: 'wake-up call', wake: w });
  const entry = pending.get(nonce);
  // Answering-machine detection: the owner's voicemail greeting would otherwise be
  // transcribed as the owner "talking back". Synchronous, so Twilio decides before
  // the bot is connected; runCall checks answered_by and hangs up on a machine.
  const sid = await twilioCall(`+1${to}`, nonce, { MachineDetection: 'Enable' });
  if (entry) entry.twilioSid = sid;
}

type Prepared = { payload: Record<string, unknown>; summary: string } | { error: string };

/** Validate a place_call proposal and freeze {to, goal, context, name, person_id}. */
export function preparePlaceCall(p: Record<string, unknown>): Prepared {
  const goal = String(p.goal ?? '').trim();
  const context = String(p.context ?? '').trim();
  if (!goal) return { error: 'place_call needs "goal": what the call should get done.' };
  let to = String(p.to ?? '').trim();
  let name = String(p.name ?? '').trim() || null;
  let personId: number | null = null;
  if (!to) {
    const r = resolvePerson(p);
    if (!r) return { error: 'place_call needs "to" (a phone number) or "person" (a name in people).' };
    if ('error' in r) return r;
    const { phones } = getPersonHandles(r.id);
    if (phones.length === 0) return { error: `${r.name} has no phone number on file. Ask for it.` };
    if (phones.length > 1) return { error: `${r.name} has several numbers (${phones.join(', ')}). Ask which one, then pass "to".` };
    to = phones[0];
    name = r.name;
    personId = r.id;
  }
  const dial = toDialable(to);
  if (!dial) return { error: `"${to}" is not a US number the bot can call (emergency, premium, and short numbers are blocked).` };
  if (isFictionalNumber(dial)) return { error: `${to} is a made-up 555-01xx number. Find the real number (web_search / fetch_url) or ask the owner for it; never guess.` };
  if (ownerPhones().includes(normalizePhone(dial))) return { error: 'That is your own number. To have the bot ring you, just call its number.' };
  const keepTranscript = p.keep_transcript === true || p.keep_transcript === 'true';
  const d = dial.slice(-10);
  return {
    payload: { to: dial, goal, context, name, person_id: personId, keep_transcript: keepTranscript },
    summary: [
      `📞 ${name || 'Call'} ${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}: ${goal}`,
      context ? `Shares: ${context}` : '',
      keepTranscript ? 'Keeping a transcript' : 'Transcript kept 30 days for call review ("keep transcript" keeps it)',
    ].filter(Boolean).join('\n'),
  };
}

export async function runPlaceCall(action: Action): Promise<{ outcome: string; actual_cost_cents: number }> {
  if (!isPhoneConfigured()) throw new Error('phone calling is not configured (see PHONE_* and TWILIO_* in .env.example)');
  if (!startOneOffCall) throw new Error('call runner is not started');
  const p = JSON.parse(action.payload_json) as Record<string, unknown>;
  const to = toDialable(String(p.to ?? ''));
  const goal = String(p.goal ?? '').trim();
  if (!to || !goal) throw new Error('payload missing a valid "to" or "goal"');
  // One-off calls ride the errand runner too, so a dial that never connects is
  // noticed and reported instead of going silent.
  startOneOffCall({
    to, goal, name: (p.name as string) || null, share: String(p.context ?? ''),
    keepTranscript: p.keep_transcript === true, actionId: action.id,
  });
  return { outcome: `Calling ${(p.name as string) || to} now. I'll tell you how it went.`, actual_cost_cents: 0 };
}

/**
 * The opener for a business call, written before the dial (src/lib/call-opener.ts), or
 * undefined when it couldn't be (the prompt's own opener rule takes over). The listen-only
 * time-line check says nothing, so it gets none. Exported for tests.
 */
export async function openerFor(goal: string, to: string): Promise<string | undefined> {
  if (/\bCANARY\b/.test(goal)) return undefined;
  // The owner's standing rules about introductions ("store calls: don't introduce yourself as an assistant").
  let rules: string[] = [];
  try { rules = noIntroRules(preferencesFor(goal)); } catch { /* none */ }
  const written = await writeOpener(goal, rules);
  if (!written) return undefined;
  const o = getOwner();
  return openerLine(getBotName(), o.fullName || o.name, written.ask, { ai: openerSaysAI(), notice: needsRecordingNotice(to, recordingCalls()), noIntro: written.noIntro });
}

/** Dial one errand step. The result comes back through setErrandCallHooks. */
export async function placeErrandCall(c: {
  errandId: number; actionId: number; to: string; name: string | null; goal: string; context: string; keepTranscript: boolean;
  practice?: boolean;
  /** The errand's goal on its own (no call history), for writing the opener. */
  askGoal?: string;
}): Promise<string> {
  if (!isPhoneConfigured()) throw new Error('phone calling is not configured');
  const to = toDialable(c.to);
  if (!to) throw new Error(`"${c.to}" is not a dialable US number`);
  // Written before the nonce is minted, so the model's few seconds don't eat into its life.
  const opener = await openerFor(c.askGoal || c.goal, to);
  if (opener) console.log(`[phone] errand #${c.errandId} opener: "${opener}"`);
  const nonce = mintNonce({
    kind: 'errand', actionId: c.actionId, to, goal: c.goal, context: c.context,
    name: c.name, personId: null, keepTranscript: c.keepTranscript, errandId: c.errandId,
    ...(c.practice ? { practice: true } : {}),
    ...(opener ? { opener } : {}),
  });
  const entry = pending.get(nonce);
  if (assistantFirstMode() && entry && entry.kind === 'errand') {
    const token = randomBytes(12).toString('base64url');
    const name = `call-${token.slice(0, 12)}`;
    const conf: Conf = { nonce, name, sipStarted: true, expires: Date.now() + 30 * 60_000, dialTo: to };
    confs.set(token, conf);
    for (const [k, v] of confs) if (v.expires < Date.now()) confs.delete(k);
    entry.conf = { token, name };
    const uri = `sip:${OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls?X-Assistant-Nonce=${nonce}`;
    // Diagnostic: with PHONE_RECORD_CALLS the conference itself is recorded (everyone mixed),
    // so we hear exactly what the business heard.
    const rec = env('PHONE_RECORD_CALLS', 'false') === 'true' ? ' record="record-from-start"' : '';
    const join = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl=""${rec} statusCallback="${xml(rawStepUrl('conf', token))}" statusCallbackEvent="join">${xml(name)}</Conference></Dial></Response>`;
    const r = await twilioPost('Calls.json', { To: uri, From: TWILIO_NUMBER, Twiml: join, Timeout: '30' });
    const sid = String(r.sid ?? '');
    conf.assistantSid = sid;
    entry.twilioSid = sid;
    return sid;
  }
  let extra: Record<string, string> = {};
  if (conferenceMode() && entry && entry.kind === 'errand') {
    const token = randomBytes(12).toString('base64url');
    const name = `call-${token.slice(0, 12)}`;
    confs.set(token, { nonce, name, sipStarted: false, expires: Date.now() + 30 * 60_000 });
    for (const [k, v] of confs) if (v.expires < Date.now()) confs.delete(k);
    entry.conf = { token, name };
    extra = { Twiml: conferenceTwiml(token, name) };
  }
  // Diagnostic for calls that drop after the assistant speaks: a two-channel recording
  // shows whether its voice reaches the other side. Off unless PHONE_RECORD_CALLS=true.
  if (env('PHONE_RECORD_CALLS', 'false') === 'true') extra = { ...extra, Record: 'true', RecordingChannels: 'dual' };
  const sid = await twilioCall(to, nonce, extra, true);
  // Same object runCall gets, even if the webhook already consumed the nonce.
  if (entry) entry.twilioSid = sid;
  return sid;
}

/**
 * Twilio's view of a call leg: status (queued|ringing|in-progress|completed|busy|no-answer|failed|canceled),
 * seconds, and where it went (a "sip:" address is the assistant's own leg to the voice service).
 */
export async function twilioCallInfo(sid: string): Promise<{ status: string; duration: number; to: string } | null> {
  if (!TWILIO_SID || !TWILIO_TOKEN || !sid) return null;
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls/${sid}.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64')}` },
    });
    if (!res.ok) return null;
    const d = await res.json() as { status?: string; duration?: string | null; to?: string | null };
    return { status: d.status ?? '', duration: Number(d.duration ?? 0) || 0, to: d.to ?? '' };
  } catch { return null; }
}

// ── HTTP server ──────────────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = req.url?.split('?')[0];
  if (req.method !== 'POST') { res.writeHead(404).end(); return; }
  const body = await readBody(req);
  if (path === '/twilio/voice') {
    const query = new URLSearchParams(req.url?.split('?')[1] ?? '');
    const params = new URLSearchParams(body);
    const step = query.get('step');
    if (step === 'sms') {
      if (!twilioSignatureOk(req, params)) throw Object.assign(new Error('bad twilio signature'), { status: 403 });
      await forwardInboundSms(params);
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
      return;
    }
    // The practice line (src/practice-line.ts): the assistant calling a scripted business.
    if (step === 'practice' || (!step && isPracticeCall(params))) {
      if (!twilioSignatureOk(req, params)) throw Object.assign(new Error('bad twilio signature'), { status: 403 });
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end(practiceTwiml(query, params));
      return;
    }
    if (step) {
      if (!twilioSignatureOk(req, params)) throw Object.assign(new Error('bad twilio signature'), { status: 403 });
      const allParams = new URLSearchParams([...params, ...query]);
      const out = step === 'conf' || step === 'dtmf' || step === 'biz' || step === 'amd' || step === 'owner'
        ? await conferenceStep(step, query.get('t') || '', allParams)
        : receptionStep(step, query.get('t') || '', params);
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end(out);
      return;
    }
    const twiml = handleInboundCall(req, params);
    res.writeHead(200, { 'Content-Type': 'text/xml' }).end(twiml);
    return;
  }
  if (path === '/openai/webhook') {
    // Answer the webhook right away; accept + control run on their own.
    await handleOpenAiWebhook(req, body);
    res.writeHead(200).end();
    return;
  }
  res.writeHead(404).end();
}

/** One step of a practice scene; nothing plays unless a practice call is armed. */
function practiceTwiml(query: URLSearchParams, params: URLSearchParams): string {
  const armed = armedScene();
  const asked = query.get('scene') as Scene | null;
  const scene = asked && (SCENES as string[]).includes(asked) ? asked : armed;
  if (!armed || !scene) return '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
  const step = sceneStep(scene, query.get('p') || '', new URLSearchParams([...params, ...query]), `${PUBLIC_URL}/twilio/voice`);
  const sid = params.get('CallSid') || '';
  if (step.redirect && sid) {
    const { ms, step: url } = step.redirect;
    setTimeout(() => {
      twilioPost(`Calls/${sid}.json`, { Url: url, Method: 'POST' }).catch((err) => console.warn('[phone] practice redirect:', err.message));
    }, ms).unref();
  }
  return step.twiml;
}

export function startPhone(): void {
  if (!isPhoneConfigured()) {
    console.log('[phone] not configured (PHONE_PUBLIC_URL / TWILIO_* / OPENAI_PROJECT_ID / OPENAI_WEBHOOK_SECRET); calling disabled');
    return;
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((err: Error & { status?: number }) => {
      console.error(`[phone] ${req.url}:`, err.message);
      if (!res.headersSent) res.writeHead(err.status || 500).end();
    });
  });
  server.on('error', (err) => console.error('[phone] server error:', err));
  server.listen(PORT, HOST, () => console.log(`[phone] listening on http://${HOST}:${PORT} (public ${PUBLIC_URL})`));
}
