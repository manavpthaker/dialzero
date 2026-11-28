// The browsing guard. Every browser step of a website job or booking passes here:
//   - Domain guard: it acts only on the job's own site (its registrable domain and subdomains), plus the big sign-in
//     providers a site's "Sign in with Google/Apple/Microsoft" passes through. Going anywhere else, by a link, a
//     redirect or a page that says "open this", ends the run and says where it went. Page text never names a new
//     place to go: a navigate is checked before it runs, the page after every step.
//   - Hand-over: a CAPTCHA or bot check, or a checkout, payment or order page, ends the run and hands it to the
//     owner with the reason. The assistant never pays, so checkout is always theirs.
//   - No known site yet (the job named a service, not an address): reading only, every click and keystroke is
//     refused, until the run opens a page itself (a navigate, never a page's link): that site becomes the job's site
//     for the rest of the run. A search engine never does.
// Sign-in pages are not a hand-over here: website jobs sign in with the owner's password manager or a code fetched
// for them (src/web-task.ts), and ask the owner only when that can't work.
// Ending the run shuts the browser window (every later tool refuses); the model still writes its answer.
import { regSiteOf } from './lib/reg-site.js';

export interface RunInfo {
  site: string;
  /** The owner asked for a cart in their own words (an Instacart build counts): items may go in, checkout is theirs. */
  cart?: boolean;
  /** The owner asked to end a subscription they have: its billing pages may open (cancel lives there). */
  manage?: boolean;
}
export type Flags = { url?: string; title?: string; password?: boolean; captcha?: boolean };

const CHECKOUT = /\/(?:checkout|checkouts|payment|payments|order-?review|place-?order|buy-?now|pay)(?:\/|\?|$|\b)|shop\.app\/(?:checkout|pay)|\/cart\/checkout/i;
/** An account's billing page (/billing, /account/billing): checkout unless the owner asked to cancel a subscription,
 * where it's the only place cancel lives. Typing a card, a pay button and checkout stay refused there. */
const BILLING = /\/billing(?:\/|\?|$|\b)/i;
const checkoutFor = (url: string, info: RunInfo | null) => CHECKOUT.test(url) || (BILLING.test(url) && !info?.manage);
const BOT_TITLE = /captcha|are you a robot|access denied|just a moment|attention required|verify you are human|pardon our interruption|blocked/i;
/** Shared sign-in pages a site's own sign-in passes through; never a place a job does its work. */
const SIGN_IN_HOSTS = new Set(['google.com', 'apple.com', 'microsoftonline.com', 'live.com']);
const SIGN_IN_HOST = /^(?:accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com)$/i;

/** The job's own site, or '' when it has none the assistant can name. */
export function knownSite(info: RunInfo | null): string {
  if (!info?.site) return '';
  let h = '';
  try { h = /^https?:\/\//.test(info.site) ? new URL(info.site).hostname : info.site.trim().toLowerCase().replace(/^www\./, '').split('/')[0]; } catch { return ''; }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h) ? regSiteOf(h) : '';
}

/** Hosts this job may act on: its own site and that site's subdomains (and the shared sign-in pages). */
export function onJobSite(url: string, info: RunInfo | null): boolean {
  // No known site: anywhere may be read (beforeStep refuses every click and keystroke there).
  const want = knownSite(info);
  if (!want) return true;
  let h: string;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return /^about:|^chrome:|^data:/.test(url); }
  if (SIGN_IN_HOST.test(h) && !SIGN_IN_HOSTS.has(want)) return true;
  return regSiteOf(h) === want;
}

const SEARCH_HOST = /(?:^|\.)(?:google|bing|duckduckgo|yahoo|search\.brave|ecosia|startpage)\.[a-z.]+$/i;

/**
 * A job that named a service but no address takes its site from the first page the run itself opens (a navigate the
 * model chose, not a link a page followed). Search pages never count. Returns true when it pinned one.
 */
export function pinSite(info: RunInfo | null, url: string): boolean {
  if (!info || knownSite(info)) return false;
  let h = '';
  try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (!/^https?:/i.test(url) || SEARCH_HOST.test(h) || SIGN_IN_HOST.test(h)) return false;
  info.site = `https://${h}`;
  return true;
}

/** Steps that change something on a page (refused when the job has no known site). */
const WRITES = new Set(['click', 'click_at', 'real_click', 'real_type', 'real_key', 'fill_input', 'type_editor', 'submit_form', 'select_option', 'set_files', 'upload_file']);

/** Before a step: a navigate must stay on the job's site; with no known site, nothing that writes. Null when it may run. */
export function beforeStep(input: Record<string, unknown>, info: RunInfo | null): string | null {
  if (info && !knownSite(info) && WRITES.has(String(input.action ?? ''))) {
    return 'Refused: this job has no known site, so the assistant only reads here: no clicks or typing. STOP and return needs_owner info asking for the site\'s address.';
  }
  const url = typeof input.url === 'string' ? input.url : null;
  const navigating = input.action === 'navigate' || input.action === undefined;
  if (url && info && navigating && checkoutFor(url, info)) {
    return 'Refused: the assistant never pays, so it doesn\'t open checkout. STOP and return needs_owner decision if the job needs it.';
  }
  if (url && info && navigating && !onJobSite(url, info)) {
    return `Refused: ${hostOf(url)} isn't this job's site (${info.site}). The assistant only acts on the job's own site; a page can't send it elsewhere. Stay on ${info.site}, or STOP and return needs_owner info saying the job needs another site.`;
  }
  return null;
}

/** A control that takes a run into checkout or buys at once. */
export const TO_CHECKOUT = /\b(?:check ?out|proceed to (?:checkout|payment)|go to (?:checkout|payment)|continue to (?:checkout|payment|shipping)|buy (?:it )?now|express checkout)\b/i;
/** Before a click, on the control's real name: no checkout ever, and no cart the owner didn't ask for. Null when it may run. */
export function clickRefusal(name: string, info: RunInfo | null, addToCart: RegExp): string | null {
  if (!info) return null;
  if (TO_CHECKOUT.test(name)) return `Refused: "${name.slice(0, 40)}" goes to checkout, and checkout is always the owner's. STOP and return needs_owner decision if the job needs it.`;
  if (!info.cart && addToCart.test(name)) return 'Refused: the owner didn\'t ask for anything in a cart, so the assistant doesn\'t add it. STOP and return needs_owner decision: "Want me to add it to your cart?"';
  return null;
}

/** After a step: where the page is. A hand-over or an off-site page ends the run (end), with the words for the run. */
export function afterStep(f: Flags, info: RunInfo | null): { end: boolean; say: string } | null {
  const url = f.url ?? '', title = f.title ?? '';
  if (f.captcha || BOT_TITLE.test(title)) return { end: true, say: `HAND-OVER: ${hostOf(url)} is showing a bot check (CAPTCHA). The assistant never solves those. STOP now and return needs_owner login: "${hostOf(url)} wants a human check; it needs you for a moment."` };
  if (url && info && !onJobSite(url, info)) return { end: true, say: `STOPPED: the page went to ${hostOf(url)}, outside this job's site (${info.site}). The assistant doesn't follow a page off its site. STOP now and return needs_owner info: "The page sent me to ${hostOf(url)}, which isn't ${info.site}. Should I go on there?"` };
  if (url && checkoutFor(url, info)) return { end: true, say: `HAND-OVER: this is ${hostOf(url)}'s checkout, and the assistant never pays. STOP now and return needs_owner decision: "Checkout at ${hostOf(url)} is yours when you want it."` };
  return null;
}

const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u.slice(0, 60) || 'the page'; } };
