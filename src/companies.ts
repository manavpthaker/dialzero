// Companies from email domains. No model calls.
// Where it lives (src/people/identity.ts): a company is an org node (person_nodes kind 'org'), its mail domain a
// person_identifier of type 'domain' (so resolveIdentifier('domain', 'example.com') finds it), each person on that domain
// a works_at edge set by the rule (its 'employs' back-edge comes with it), and what its website said, including
// "nothing found", a person_attributes row (key site_lookup) so a site is never looked up twice.
//
// Which domains: never a personal provider, a school or government domain, the owner's own domains (OWNER_DOMAINS and
// their own addresses'), platforms, banks and payment services (lib/personal-domains.ts), or no-reply and receipt
// senders. A company needs someone there the owner has written to themselves in the last year: mail in their sent
// folder (the connected email account, read only) or a send the assistant made for them. Mail they only received never
// counts, and a domain with nobody on it is skipped. A forgotten name or domain is never made again.
// The name comes from one plain HTTPS GET of the company's own homepage: no browser, no script, no cookies, 5 s,
// 200 KB, no redirect off that domain, HTTPS only. Every hop resolves the host first and refuses a private, loopback,
// link-local or tailnet address, and connects to the address it checked. Only the name is kept; page text is data.
// "nothing" is never looked up again; "failed" tries once more after 30 days.
// COMPANIES_ENABLED=true runs it inside the nightly people pass (default off): new companies and links, then up to
// COMPANIES_LOOKUPS_PER_NIGHT homepage reads.
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import db, { getMemory, setMemory } from './db.js';
import { addEdge, addIdentifier, canonicalPerson, createNode, ensureIdentity, isoNow, nodeKind, personName, resolveIdentifier } from './people/identity.js';
import { notACompany, rootDomain } from './lib/personal-domains.js';
import { isOwnAddress, loadOwnerMailboxes, ownDomains } from './lib/owner-identity.js';
import { isForgotten } from './memory/forgotten.js';
import { parseNumEnv } from './lib/env.js';
import { getTimezone } from './config.js';

export const companiesOn = (): boolean => (process.env.COMPANIES_ENABLED ?? '').trim().toLowerCase() === 'true';
const SOURCE = 'domain';
const NOREPLY = /^(?:no-?reply|do-?not-?reply|notifications?|alerts?|billing|receipts?|orders?|info|support|news|newsletter|updates?|mailer-daemon|postmaster|bounce\w*|marketing|hello|team)$/i;
const RETRY_FAILED_MS = 30 * 86_400_000;

export interface Lookup { status: 'found' | 'nothing' | 'failed'; name: string | null; at: string }
export interface DomainPlan { domain: string; people: number[]; why: string; org: number | null }

const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

/** Candidate domains and the people on each: every non-personal, non-platform, non-own email domain of a person. Reads only. */
export function candidateDomains(): Map<string, number[]> {
  ensureIdentity();
  const own = new Set(ownDomains().map(rootDomain));
  const byDomain = new Map<string, Set<number>>();
  for (const r of db.prepare("SELECT person_id, value_norm FROM person_identifiers WHERE type = 'email'").all() as Array<{ person_id: number; value_norm: string }>) {
    const [local, dom] = r.value_norm.split('@');
    if (!dom || NOREPLY.test(local)) continue;
    const root = rootDomain(dom);
    if (notACompany(dom) || own.has(root)) continue;
    const pid = canonicalPerson(r.person_id);
    if (nodeKind(pid) !== 'person') continue;
    (byDomain.get(root) ?? byDomain.set(root, new Set()).get(root)!).add(pid);
  }
  return new Map([...byDomain].map(([d, p]) => [d, [...p].sort((a, b) => a - b)]));
}

/** What sentDomains reads: the owner's sent mail to a domain, and the newest mail from it (both read only). */
export interface MailReader {
  sentTo(domain: string): Promise<Array<{ date: string; fromEmail: string | null }>>;
  newestFrom(domain: string): Promise<string | null>;
}
async function emailReader(): Promise<MailReader | null> {
  const { getEmailSource } = await import('./email/source.js');
  const src = await getEmailSource();
  if (!src) return null;
  return {
    sentTo: async (d) => (await src.listRecent({ folder: 'sent', query: `to:${d}`, newerThan: '365d', limit: 5 })).map((m) => ({ date: m.date, fromEmail: m.fromEmail })),
    newestFrom: async (d) => (await src.listRecent({ folder: 'inbox', query: `from:${d}`, newerThan: '365d', limit: 1 }))[0]?.date ?? null,
  };
}

/**
 * The domains the owner has written to in the last year, from their sent mail (read only): one look per candidate; a
 * message counts only when it is from one of their own addresses (or the source doesn't say who sent it). Email down or
 * not connected: an empty set, so nothing new is made that night.
 */
export async function sentDomains(domains: string[], reader?: MailReader | null): Promise<Set<string>> {
  const out = new Set<string>();
  const r = reader === undefined ? await emailReader().catch(() => null) : reader;
  if (!r) return out;
  if (reader === undefined) await loadOwnerMailboxes();
  for (const d of domains) {
    try {
      const sent = (await r.sentTo(d)).filter((m) => !m.fromEmail || isOwnAddress(m.fromEmail));
      if (sent.length) out.add(d);
      let dates = sent.map((m) => m.date);
      try { const k = await r.newestFrom(d); if (k) dates = dates.concat(k); } catch { /* sent dates only */ }
      const last = dates.filter((x) => Number.isFinite(Date.parse(x))).sort((a, b) => Date.parse(a) - Date.parse(b)).pop();
      if (last) setLastEmail(d, last);
    } catch { /* not this one */ }
  }
  return out;
}

/** The newest email with a company, as the nightly pass last read it. */
export function setLastEmail(domain: string, iso: string): void { setMemory('companies', `last:${domain}`, new Date(Date.parse(iso)).toISOString()); }

// ── Names: a homepage tagline is never a name ──────────────────────────────

/** Words a domain is often made of, so "brightventures" reads "Bright Ventures" and "acmelaw" "Acme Law". */
const DOMAIN_WORDS = ['ventures', 'venture', 'group', 'law', 'schools', 'school', 'software', 'capital', 'partners', 'consulting', 'labs',
  'studio', 'studios', 'media', 'realty', 'foods', 'food', 'agency', 'solutions', 'staffing', 'tech', 'health', 'homes', 'home',
  'fund', 'financial', 'branding', 'associates', 'worldwide', 'systems', 'recruiting', 'management', 'motors', 'kitchen',
  'career', 'careers', 'strategy', 'insurance', 'talent', 'hire', 'firm', 'hotels', 'hotel', 'trust', 'company', 'inc', 'llc',
  'impact', 'hr', 'ai', 'one', 'companies'];
/** A domain as a name: "brightventures.com" → "Bright Ventures". Pure. */
export function readableDomain(domain: string): string {
  const label = domain.split('.')[0].toLowerCase();
  const parts: string[] = [];
  for (const chunk of label.split(/[-_]+/).filter(Boolean)) {
    let rest = chunk;
    const tail: string[] = [];
    // Peel known words off the end while what's left is still a word of 2 or more letters.
    for (let moved = true; moved && rest.length > 3;) {
      moved = false;
      for (const w of DOMAIN_WORDS) if (rest.endsWith(w) && rest.length - w.length >= 2 && rest !== w) { tail.unshift(w); rest = rest.slice(0, -w.length); moved = true; break; }
    }
    parts.push(rest, ...tail);
  }
  const CAPS = new Set(['hr', 'ai', 'it', 'pr', 'tv', 'us']);
  return parts.map((p) => ((p.length <= 3 && !DOMAIN_WORDS.includes(p)) || CAPS.has(p) ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1))).join(' ');
}
const SLOGAN = /\b(?:powered|expert|experts|leading|best|top|trusted|premier|your|our|we|solutions\s*&|services\s*&|#1|award)\b|[&|]|\.{3}|…/i;
/** A homepage's name, if it reads as a company's name (4 words at most, not a slogan); else null. Pure. */
export function usableName(raw: string | null | undefined): string | null {
  const n = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!n || n.split(' ').length > 4 || SLOGAN.test(n)) return null;
  return n;
}
/** What a company is called: its saved name if it's a name, else the domain made readable. Pure. */
export function shownName(stored: string, domain: string): string {
  return stored && stored !== domain && usableName(stored) ? stored : readableDomain(domain);
}

/** The domain's name holds this person's last name ("Rivera, Alex" or "Alex Rivera" → riverafamily.com). Pure. */
export function personalSite(domain: string, name: string): boolean {
  const label = domain.split('.')[0].toLowerCase();
  // A family's own domain, whatever its one contact is called.
  if (/family/.test(label)) return true;
  // "Pat from ExampleCo": the word after "from" is the company, not a last name.
  if (/\sfrom\s/i.test(name)) return false;
  const n = name.trim();
  const last = (n.includes(',') ? n.split(',')[0] : n.split(/\s+/).pop() ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return last.length >= 3 && domain.split('.')[0].toLowerCase().replace(/[^a-z]/g, '').includes(last);
}

/** The domains that should be companies, and the people on each. Reads only. sent: the domains the owner wrote to (sentDomains). */
export function planCompanies(o: { sent?: Set<string> } = {}): DomainPlan[] {
  const byDomain = candidateDomains();
  const wrote = new Set<string>(o.sent ?? []);
  if (has('email_sends')) for (const r of db.prepare('SELECT to_addr FROM email_sends').all() as Array<{ to_addr: string }>) {
    for (const a of String(r.to_addr).split(/[,;\s]+/)) { const dom = a.split('@')[1]?.toLowerCase(); if (dom) wrote.add(rootDomain(dom)); }
  }
  const out: DomainPlan[] = [];
  for (const [domain, people] of byDomain) {
    if (!people.length || !wrote.has(domain)) continue;
    const org = resolveIdentifier('domain', domain)?.personId ?? null;
    if (!org && isForgotten(domain, readableDomain(domain))) continue;
    // A personal site: the only person there has their last name in the domain. The person stays a person; no company.
    if (people.length === 1 && personalSite(domain, personName(people[0]))) continue;
    out.push({ domain, people, why: 'the owner wrote to someone there', org });
  }
  return out.sort((a, b) => a.domain.localeCompare(b.domain));
}

/** The owner took a person off a company: the rule never puts them back. */
export function removeWorksAt(person: number, org: number, at = isoNow()): void {
  ensureIdentity();
  person = canonicalPerson(person); org = canonicalPerson(org);
  db.prepare("DELETE FROM person_edges WHERE (from_person = ? AND rel = 'works_at' AND to_person = ?) OR (from_person = ? AND rel = 'employs' AND to_person = ?)").run(person, org, org, person);
  db.prepare("INSERT INTO person_attributes (person_id, key, value, source, set_by, set_at) VALUES (?, ?, '1', 'owner', 'owner', ?) ON CONFLICT (person_id, key) DO UPDATE SET value = '1', set_at = excluded.set_at")
    .run(person, `not_works_at:${org}`, at);
}
const removedByOwner = (person: number, org: number) => !!db.prepare('SELECT 1 FROM person_attributes WHERE person_id = ? AND key = ?').get(person, `not_works_at:${org}`);

export interface ApplyResult { domains: number; companiesMade: number; linksAdded: number; linksKeptOff: number; samples: string[] }
/** Make the companies and the works_at links. dryRun counts and writes nothing. */
export function applyCompanies(o: { dryRun?: boolean; sent?: Set<string> } = {}): ApplyResult {
  const plans = planCompanies({ sent: o.sent });
  const r: ApplyResult = { domains: plans.length, companiesMade: 0, linksAdded: 0, linksKeptOff: 0, samples: [] };
  const apply = () => {
    for (const p of plans) {
      let org = p.org;
      if (!org) {
        r.companiesMade++;
        if (r.samples.length < 5) r.samples.push(`${p.domain}: ${p.people.length} people (${p.why})`);
        if (o.dryRun) { r.linksAdded += p.people.length; continue; }
        org = createNode(p.domain, 'org', SOURCE, `From mail at ${p.domain}`);
        addIdentifier(org, 'domain', p.domain, SOURCE);
      }
      for (const person of p.people) {
        if (removedByOwner(person, org)) { r.linksKeptOff++; continue; }
        if (db.prepare("SELECT 1 FROM person_edges WHERE from_person = ? AND rel = 'works_at' AND to_person = ?").get(person, org)) continue;
        r.linksAdded++;
        if (!o.dryRun) addEdge(person, 'works_at', org, SOURCE, 'rule');
      }
    }
  };
  if (o.dryRun) apply(); else db.transaction(apply)();
  return r;
}

// ── The company's own website ───────────────────────────────────────────────

export function savedLookup(org: number): Lookup | null {
  const v = db.prepare("SELECT value FROM person_attributes WHERE person_id = ? AND key = 'site_lookup'").get(org) as { value: string } | undefined;
  try { return v ? JSON.parse(v.value) as Lookup : null; } catch { return null; }
}
function saveLookup(org: number, l: Lookup): void {
  db.prepare("INSERT INTO person_attributes (person_id, key, value, source, set_by, set_at) VALUES (?, 'site_lookup', ?, ?, 'rule', ?) ON CONFLICT (person_id, key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at")
    .run(org, JSON.stringify(l), SOURCE, l.at);
}
/** Due for a lookup: never looked up, or a failure 30 days old. "nothing" and "found" never again. */
export function lookupDue(org: number, now = Date.now()): boolean {
  const l = savedLookup(org);
  return !l || (l.status === 'failed' && now - Date.parse(l.at) > RETRY_FAILED_MS);
}

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(2).find((x) => x != null) ?? null;

/** The name a homepage gives itself (og:site_name or application-name, else the title's first part). Pure. */
export function readHomepage(html: string): { name: string | null } {
  const head = html.slice(0, 200_000);
  const metas = head.match(/<meta\b[^>]*>/gi) ?? [];
  const site = metas.find((m) => /property\s*=\s*["']?og:site_name/i.test(m) || /name\s*=\s*["']?application-name/i.test(m));
  let name = site ? attr(site, 'content') : null;
  if (!name) {
    const t = /<title[^>]*>([\s\S]{1,300}?)<\/title>/i.exec(head)?.[1] ?? null;
    name = t ? t.split(/\s+[|·–—-]\s+|:\s+/)[0] : null;
  }
  name = name ? decode(name).replace(/\s+/g, ' ').trim().slice(0, 80) || null : null;
  return { name };
}

export type Fetcher = (url: string, o: { timeoutMs: number; maxBytes: number }) => Promise<{ status: number; type: string; body: Buffer; location?: string | null } | null>;
/**
 * An address this Mac must never fetch from a sender-named domain: loopback, private, link-local, CGNAT and tailnet
 * (100.64/10), unique-local IPv6, multicast and the rest of the special ranges. IPv4-mapped and NAT64 IPv6 forms are
 * judged by the IPv4 inside. Anything that isn't an IP address is refused.
 */
export function blockedAddress(ip: string): boolean {
  const a = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(a) === 4) {
    const [x, y] = a.split('.').map(Number);
    return x === 0 || x === 10 || x === 127 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31)
      || (x === 192 && y === 168) || (x === 192 && y === 0) || (x === 198 && (y === 18 || y === 19)) || x >= 224;
  }
  if (isIP(a) !== 6) return true;
  const mapped = /^(?:::ffff:|::ffff:0:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(a)?.[1];
  if (mapped) return blockedAddress(mapped);
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex) { const v = (parseInt(hex[1], 16) << 16) >>> 0 | parseInt(hex[2], 16); return blockedAddress([v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.')); }
  return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || /^2001:db8:/.test(a);
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
const dnsResolve: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * The connection's own DNS step: resolve, refuse if any answer is a blocked address, and hand the socket the exact
 * address that was checked, so the answer can't change between the check and the connect (it is the connect).
 */
export function safeLookup(resolve: Resolver = dnsResolve): LookupFunction {
  return ((host: string, opts: { all?: boolean } | number, cb: (err: Error | null, address?: string | Array<{ address: string; family: number }>, family?: number) => void) => {
    const done = typeof opts === 'function' ? opts as unknown as typeof cb : cb;
    const all = typeof opts === 'object' && !!opts?.all;
    resolve(host).then((addrs) => {
      if (!addrs.length) return done(Object.assign(new Error(`no address for ${host}`), { code: 'ENOTFOUND' }));
      const bad = addrs.find((x) => blockedAddress(x.address));
      if (bad) return done(Object.assign(new Error(`refused: ${host} points at a private address`), { code: 'EBLOCKED' }));
      const pick = addrs[0];
      return all ? done(null, [pick]) : done(null, pick.address, pick.family);
    }, (e: Error) => done(e));
  }) as unknown as LookupFunction;
}

/** One HTTPS GET with the guarded lookup, no cookies, nothing sent. A refused or failed request is null. */
export function guardedFetch(resolve: Resolver = dnsResolve): Fetcher {
  return (url, o) => new Promise((done) => {
    let u: URL;
    try { u = new URL(url); } catch { return done(null); }
    if (u.protocol !== 'https:') return done(null);
    if (isIP(u.hostname.replace(/^\[|\]$/g, '')) && blockedAddress(u.hostname)) return done(null);
    const req = httpsRequest(u, { method: 'GET', lookup: safeLookup(resolve), timeout: o.timeoutMs, agent: false,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; personal-assistant)', accept: 'text/html' } }, (res) => {
      const chunks: Buffer[] = []; let n = 0;
      res.on('data', (c: Buffer) => { n += c.length; chunks.push(c); if (n >= o.maxBytes) res.destroy(); });
      const end = () => done({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).subarray(0, o.maxBytes), location: typeof res.headers.location === 'string' ? res.headers.location : null });
      res.on('end', end); res.on('close', end); res.on('error', () => done(null));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(null));
    req.end();
  });
}
export const httpFetch: Fetcher = guardedFetch();

/** Follows a redirect only while it stays on this company's domain (www., a path), at most three hops, HTTPS only. */
async function getOnDomain(url: string, domain: string, fetcher: Fetcher, maxBytes: number) {
  let u = url;
  for (let i = 0; i < 4; i++) {
    let parsed: URL;
    try { parsed = new URL(u); } catch { return null; }
    if (parsed.protocol !== 'https:' || rootDomain(parsed.hostname) !== domain) return null;
    const r = await fetcher(u, { timeoutMs: 5000, maxBytes });
    if (!r) return null;
    if (r.status >= 300 && r.status < 400 && r.location) { u = new URL(r.location, u).toString(); continue; }
    return r.status >= 200 && r.status < 300 ? { ...r, url: u } : null;
  }
  return null;
}

/** Looks one company up on its own site, once. */
export async function lookupCompany(org: number, domain: string, o: { fetcher?: Fetcher; now?: number } = {}): Promise<Lookup | null> {
  if (!lookupDue(org, o.now)) return savedLookup(org);
  const at = new Date(o.now ?? Date.now()).toISOString();
  const page = await getOnDomain(`https://${domain}/`, domain, o.fetcher ?? httpFetch, 200_000);
  if (!page) { const l: Lookup = { status: 'failed', name: null, at }; saveLookup(org, l); return l; }
  const { name } = readHomepage(/html/i.test(page.type) || !page.type ? page.body.toString('utf8') : '');
  const l: Lookup = name ? { status: 'found', name, at } : { status: 'nothing', name: null, at };
  saveLookup(org, l);
  // The site's own name replaces the domain, unless the owner renamed it or another company already has that name.
  const good = usableName(name);
  if (good) { try { db.prepare("UPDATE person_nodes SET name = ? WHERE id = ? AND kind = 'org' AND source = ? AND name = ?").run(good, org, SOURCE, domain); } catch { /* name taken: keep the domain */ } }
  return l;
}

/** Inside the nightly people pass with COMPANIES_ENABLED=true: new companies and links, then a few homepage reads. */
export async function companiesTick(max = parseNumEnv('COMPANIES_LOOKUPS_PER_NIGHT', 20)): Promise<{ made: number; linked: number; looked: number }> {
  if (!companiesOn()) return { made: 0, linked: 0, looked: 0 };
  const sent = await sentDomains([...candidateDomains().keys()]);
  const r = applyCompanies({ sent });
  let looked = 0;
  for (const p of planCompanies({ sent })) {
    if (looked >= max) break;
    const org = p.org ?? resolveIdentifier('domain', p.domain)?.personId ?? null;
    if (!org || !lookupDue(org)) continue;
    await lookupCompany(org, p.domain); looked++;
  }
  return { made: r.companiesMade, linked: r.linksAdded, looked };
}

// ── What the owner reads (find_person, company_info) ────────────────────────

export interface CompanyRow { id: number; name: string; domain: string; people: number; lastEmail: string | null; line: string }
const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: getTimezone(), month: 'short', day: 'numeric' });
function domainOfOrg(org: number): string | null {
  return (db.prepare("SELECT value_norm FROM person_identifiers WHERE person_id = ? AND type = 'domain' LIMIT 1").get(org) as { value_norm: string } | undefined)?.value_norm ?? null;
}
function rowOf(org: number, name: string, domain: string): CompanyRow {
  const people = (db.prepare("SELECT COUNT(DISTINCT from_person) AS n FROM person_edges WHERE rel = 'works_at' AND to_person = ?").get(org) as { n: number }).n;
  const last = getMemory('companies', `last:${domain}`) ?? null;
  const line = [`${people} ${people === 1 ? 'person' : 'people'}`, last ? `last email ${shortDay(last)}` : ''].filter(Boolean).join(' · ');
  return { id: org, name, domain, people, lastEmail: last, line };
}
/** The companies from mail, newest email first; q filters by name or domain. */
export function listCompanies(q = ''): CompanyRow[] {
  ensureIdentity();
  const needle = q.trim().toLowerCase();
  const orgs = db.prepare(`SELECT n.id, n.name, i.value_norm AS domain FROM person_nodes n JOIN person_identifiers i ON i.person_id = n.id AND i.type = 'domain'
    WHERE n.kind = 'org'`).all() as Array<{ id: number; name: string; domain: string }>;
  return orgs.filter((o) => !notACompany(o.domain))
    .filter((o) => !needle || o.name.toLowerCase().includes(needle) || o.domain.includes(needle) || shownName(o.name, o.domain).toLowerCase().includes(needle))
    .map((o) => rowOf(o.id, shownName(o.name, o.domain), o.domain))
    .sort((a, b) => (b.lastEmail ?? '').localeCompare(a.lastEmail ?? '') || a.name.localeCompare(b.name));
}
/** A company page: its name, domain, and the people who work there. */
export function companyPage(org: number): { id: number; name: string; domain: string; line: string; people: Array<{ id: number; name: string }> } | null {
  ensureIdentity();
  const n = db.prepare("SELECT id, name FROM person_nodes WHERE id = ? AND kind = 'org'").get(org) as { id: number; name: string } | undefined;
  const domain = domainOfOrg(org);
  if (!n || !domain) return null;
  const people = (db.prepare(`SELECT DISTINCT e.from_person AS id, COALESCE(p.name, pn.name) AS name FROM person_edges e
      LEFT JOIN people p ON p.id = e.from_person LEFT JOIN person_nodes pn ON pn.id = e.from_person
      WHERE e.rel = 'works_at' AND e.to_person = ? ORDER BY name`).all(org) as Array<{ id: number; name: string | null }>)
    .filter((p) => p.name).map((p) => ({ id: p.id, name: String(p.name) }));
  const r = rowOf(org, shownName(n.name, domain), domain);
  return { id: org, name: r.name, domain, line: r.line, people };
}
/** The companies a person works at. Never a personal provider. */
export function worksAtOf(person: number): Array<{ id: number; name: string }> {
  ensureIdentity();
  const pid = canonicalPerson(person);
  return (db.prepare(`SELECT n.id, n.name, i.value_norm AS domain FROM person_edges e JOIN person_nodes n ON n.id = e.to_person AND n.kind = 'org'
      JOIN person_identifiers i ON i.person_id = n.id AND i.type = 'domain' WHERE e.from_person = ? AND e.rel = 'works_at'`).all(pid) as Array<{ id: number; name: string; domain: string }>)
    .filter((o) => !notACompany(o.domain)).map((o) => ({ id: o.id, name: shownName(o.name, o.domain) }));
}
