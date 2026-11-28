// Mail domains that are never a company by themselves (src/companies.ts reads this). Well-known providers and platforms
// only: an address on a personal provider is a person, never a company; a platform, bank or payment service emails the
// owner, but nobody there is someone they deal with as a person.
// (lib/owner-identity.ts keeps its own shorter webmail list for what counts as the owner's mail; this one only decides
// what may become a company, so a longer list here changes nothing else.) OWNER_DOMAINS are never companies either.
export const PERSONAL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'ymail.com', 'rocketmail.com', 'aol.com', 'aim.com', 'proton.me', 'protonmail.com', 'pm.me', 'fastmail.com',
  'fastmail.fm', 'hey.com', 'zoho.com', 'zohomail.com', 'gmx.com', 'gmx.net', 'gmx.de', 'mail.com', 'yandex.com', 'yandex.ru',
  'tutanota.com', 'tuta.io', 'hushmail.com', 'duck.com', 'mailbox.org', 'posteo.de', 'web.de', 'qq.com', '163.com', '126.com',
  'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'optonline.net',
  'earthlink.net', 'juno.com', 'btinternet.com', 'sky.com', 'orange.fr', 'free.fr', 'libero.it', 'hotmail.co.uk',
  'yahoo.co.uk', 'outlook.co.uk', 'live.co.uk', 'yahoo.ca', 'hotmail.ca', 'yahoo.com.mx', 'hotmail.es', 'yahoo.es',
  'privaterelay.appleid.com', 'relay.firefox.com', 'mozmail.com', 'simplelogin.com', 'anonaddy.me', 'addy.io',
]);

/** Platforms, banks, payment services and ticket systems: they email the owner, but replies go to a ticket, not a person. */
export const PLATFORM_DOMAINS: ReadonlySet<string> = new Set([
  'google.com', 'youtube.com', 'apple.com', 'amazon.com', 'amazonaws.com', 'microsoft.com', 'facebook.com', 'facebookmail.com', 'meta.com',
  'instagram.com', 'linkedin.com', 'x.com', 'twitter.com', 'tiktok.com', 'pinterest.com', 'reddit.com', 'github.com', 'gitlab.com',
  'slack.com', 'zoom.us', 'notion.so', 'dropbox.com', 'docusign.net', 'docusign.com', 'atlassian.com', 'vercel.com', 'netlify.com',
  'cloudflare.com', 'anthropic.com', 'openai.com', 'canva.com', 'figma.com', 'shopify.com', 'etsy.com', 'ebay.com',
  'intuit.com', 'quickbooks.com', 'turbotax.com', 'squareup.com', 'square.com', 'stripe.com', 'paypal.com', 'venmo.com', 'zellepay.com',
  'affirm.com', 'klarna.com', 'afterpay.com', 'bill.com', 'capitalone.com', 'chase.com',
  'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'citibank.com', 'americanexpress.com', 'discover.com', 'usbank.com', 'schwab.com',
  'fidelity.com', 'vanguard.com', 'robinhood.com', 'coinbase.com', 'sofi.com', 'experian.com', 'equifax.com', 'transunion.com',
  // Job-application and support systems.
  'icims.com', 'greenhouse.io', 'lever.co', 'myworkday.com', 'workday.com', 'smartrecruiters.com', 'ashbyhq.com',
  'zendesk.com', 'intercom-mail.com', 'intercom.io', 'freshdesk.com', 'helpscout.net', 'zapier.com', 'hubspot.com', 'mailchimp.com',
  // Big consumer services.
  'uber.com', 'lyft.com', 'doordash.com', 'instacart.com', 'airbnb.com', 'booking.com', 'expedia.com', 'spotify.com', 'netflix.com',
]);

/** Second-level suffixes where the company is the third label (example.co.uk, not co.uk). */
const TWO_PART = /\.(?:co|com|org|net|ac|gov|edu)\.[a-z]{2}$/i;

/** The company part of a mail domain: mail.example.com → example.com, eu.example.co.uk → example.co.uk. */
export function rootDomain(domain: string): string {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  const parts = d.split('.').filter(Boolean);
  const keep = TWO_PART.test(d) ? 3 : 2;
  return parts.slice(-keep).join('.');
}

/** A domain that is never a company by itself: a personal provider (or one of its subdomains), a platform, a school or government. */
export function notACompany(domain: string): 'personal' | 'school_or_gov' | 'platform' | null {
  const d = domain.trim().toLowerCase();
  const root = rootDomain(d);
  if (PERSONAL_DOMAINS.has(d) || PERSONAL_DOMAINS.has(root)) return 'personal';
  if (PLATFORM_DOMAINS.has(root)) return 'platform';
  if (/\.(?:edu|gov|mil)$/.test(d) || /\.(?:ac|gov|edu)\.[a-z]{2}$/.test(d) || /\.k12\.[a-z]{2}\.us$/.test(d)) return 'school_or_gov';
  return null;
}
