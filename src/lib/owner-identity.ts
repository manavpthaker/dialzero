// The owner's own mailboxes and domains, so readers can tell the owner's mail and meetings from everyone else's.
//
// Two different questions:
//   isOwnAddress   one of the owner's mailboxes (exact address): their own sent mail, themselves on an invite
//   isInternal     anyone at a domain the owner works in (OWNER_DOMAINS, or the non-webmail domain of one of their
//                  own addresses): a meeting with only these people isn't an outside meeting
//
// Addresses come from the env (USER_OWNER_EMAIL / the profile's emailEnv, OWNER_EMAILS) plus, once loaded, every
// address the connected email account says is the owner (EmailSource.ownerEmails()).
import { getOwner } from '../config.js';

/** Personal webmail: an address here is the owner's only when it's one of their exact mailboxes. */
const WEBMAIL = new Set(['gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'aol.com', 'proton.me', 'protonmail.com']);

const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const domainOf = (addr: string) => addr.split('@')[1]?.trim().toLowerCase() ?? '';

/** The mailboxes the email account is signed into, set once by loadOwnerMailboxes. */
let accountAddresses: string[] = [];

/** The owner's exact addresses: the profile's email env, USER_OWNER_EMAIL, OWNER_EMAILS, plus the email account's own. */
export function ownAddresses(env: NodeJS.ProcessEnv = process.env): string[] {
  let profileKey = '';
  try { const o = getOwner(); profileKey = o.emailEnv || `USER_${o.id.toUpperCase()}_EMAIL`; } catch { /* no profile */ }
  const named = [profileKey ? env[profileKey] : undefined, env.USER_OWNER_EMAIL, ...list(env.OWNER_EMAILS)];
  return [...new Set([...named, ...accountAddresses].map((a) => (a ?? '').trim().toLowerCase()).filter((a) => a.includes('@')))];
}

/** OWNER_DOMAINS (the owner's own companies or employer, comma list), plus the non-webmail domains of their own addresses. */
export function ownDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  const fromAddresses = ownAddresses(env).map(domainOf).filter((d) => d && !WEBMAIL.has(d));
  return [...new Set([...list(env.OWNER_DOMAINS), ...fromAddresses])];
}

export function isOwnAddress(addr: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const a = (addr ?? '').trim().toLowerCase();
  return !!a && ownAddresses(env).includes(a);
}

/** Same side as the owner: one of their mailboxes, or anyone at one of their own domains (a subdomain counts). */
export function isInternal(addr: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isOwnAddress(addr, env)) return true;
  const d = domainOf(addr ?? '');
  if (!d) return false;
  return ownDomains(env).some((x) => d === x || d.endsWith(`.${x}`));
}

/** The mailboxes as loaded (empty until loadOwnerMailboxes runs). */
export function accountMailboxes(): string[] { return [...accountAddresses]; }

/** Fill in the addresses the connected email account says are the owner's. Best-effort; never throws. */
export async function loadOwnerMailboxes(read?: () => Promise<Set<string>>): Promise<string[]> {
  try {
    const get = read ?? (async () => {
      const { getEmailSource } = await import('../email/source.js');
      const src = await getEmailSource();
      return src ? src.ownerEmails() : new Set<string>();
    });
    accountAddresses = [...await get()].map((a) => (a ?? '').trim().toLowerCase()).filter((a) => a.includes('@'));
  } catch { /* email down: the env addresses still apply */ }
  return accountAddresses;
}
