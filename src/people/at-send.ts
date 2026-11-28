// People made at send. When the owner's Go (or their own words, through send_now) sends a FIRST text or email to
// someone who isn't in people yet, that someone becomes a person: the name the proposal gave, the phone or email it
// went to, and the send's item names them. Only after the message actually went out (the executors in
// src/tools/outbound-send.ts call this); never at draft time, never on a cancel.
// Never a business (a name that reads as one, a shared mailbox like info@), never the owner, never a second person by a
// full name someone in people already has, never a group of recipients. PEOPLE_AT_SEND=false turns it off.
import db, { upsertPerson, type Action } from '../db.js';
import { parseBoolEnv } from '../lib/env.js';
import { applyCommand } from '../items/apply.js';
import { ensureItems, itemForRef } from '../items/store.js';
import { businessNameReason, isBusinessPerson } from './business.js';
import { addIdentifier, canonicalPerson, ensureIdentity, normalizeEmail, normalizePhone, resolveIdentifier } from './identity.js';
import { isOwnerPerson, ownerPeople } from './link.js';

const SOURCE = 'people-at-send';
export const atSendOn = (): boolean => parseBoolEnv('PEOPLE_AT_SEND', true);
/** A shared mailbox is the company's, never one person's identifier. */
const SHARED_MAILBOX = /^(info|hello|hi|contact|contactus|contact-us|team|office|admin|support|help|sales|enquiries|inquiries|mail|careers|jobs|hr|press|media|marketing|billing|accounts?|no-?reply|noreply|bookings?|reservations|frontdesk|orders?|service)$/i;

export interface SendFacts { actionId: number; channel: 'imessage' | 'email'; to: string[]; personId: number | null; name: string | null }
export type SendPlan =
  | { action: 'none'; why: string }
  | { action: 'link'; person: number; why: string }
  | { action: 'create'; name: string; phone: string | null; email: string | null };

/** True when an earlier text or email already went to this handle (a done send, or the owner's own text from this Mac). */
function wroteBefore(handle: string, notAction: number): boolean {
  const tail = handle.includes('@') ? handle.toLowerCase() : handle.replace(/\D/g, '').slice(-10);
  if (!tail) return true;
  try {
    if (db.prepare("SELECT 1 FROM actions WHERE id <> ? AND status = 'done' AND tool_name IN ('send_imessage', 'send_email') AND lower(payload_json) LIKE ? LIMIT 1").get(notAction, `%${tail}%`)) return true;
    return !!db.prepare("SELECT 1 FROM imessage_log WHERE direction = 'out' AND chat_id LIKE ? LIMIT 1").get(`%${tail}%`);
  } catch { return false; }
}

/** What a send would do for people. Pure read: the dry check and the live hook share it. */
export function planAtSend(f: SendFacts): SendPlan {
  ensureIdentity();
  const to = f.to.map((t) => t.trim()).filter(Boolean);
  if (to.length !== 1) return { action: 'none', why: to.length ? 'more than one recipient' : 'no recipient' };
  const handle = to[0];
  const email = handle.includes('@') ? normalizeEmail(handle) : null;
  const phone = email ? null : normalizePhone(handle);
  if (!email && !phone) return { action: 'none', why: 'not a phone or email' };
  const value = (email ?? phone)!;
  if (ownerPeople().values.has(value)) return { action: 'none', why: "the owner's own" };
  if (f.personId != null) {
    const p = canonicalPerson(f.personId);
    return isOwnerPerson(p) || isBusinessPerson(p) ? { action: 'none', why: 'the owner or a business' } : { action: 'link', person: p, why: 'already in people' };
  }
  const hit = resolveIdentifier(email ? 'email' : 'phone', value);
  if (hit) return isOwnerPerson(hit.personId) || isBusinessPerson(hit.personId) ? { action: 'none', why: 'the owner or a business' } : { action: 'link', person: hit.personId, why: 'already in people' };
  if (wroteBefore(handle, f.actionId)) return { action: 'none', why: 'not a first message' };
  if (email && SHARED_MAILBOX.test(email.split('@')[0])) return { action: 'none', why: "a shared mailbox (the company's)" };
  const name = (f.name ?? '').replace(/<[^>]*>/g, ' ').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) return { action: 'none', why: 'no name' };
  const biz = businessNameReason(name);
  if (biz) return { action: 'none', why: `a business (${biz})` };
  // A full name someone in people already has, with nothing exact to tell them apart: never a second person by that name.
  const same = (db.prepare('SELECT COUNT(*) AS n FROM people WHERE lower(name) = lower(?)').get(name) as { n: number }).n;
  if (same > 0 && /^\S+\s+\S+/.test(name)) return { action: 'none', why: `"${name}" is already in people` };
  return { action: 'create', name, phone, email };
}

/** Do it: make the person (when the plan says so) and name them on the send's item. */
export function applyAtSend(f: SendFacts): { plan: SendPlan['action']; person: number | null; why?: string } {
  ensureItems(); ensureIdentity();
  const plan = planAtSend(f);
  let person: number | null = null;
  if (plan.action === 'link') person = plan.person;
  else if (plan.action === 'create') {
    db.transaction(() => {
      const id = upsertPerson({ name: plan.name, ...(plan.phone ? { phones: [plan.phone] } : {}), ...(plan.email ? { emails: [plan.email] } : {}), notes: `Saved when the first message went out (action #${f.actionId})` });
      if (!id) return;
      person = id;
      if (plan.phone) addIdentifier(id, 'phone', plan.phone, `${SOURCE}:action:${f.actionId}`);
      if (plan.email) addIdentifier(id, 'email', plan.email, `${SOURCE}:action:${f.actionId}`);
    })();
  }
  const it = itemForRef(`action:${f.actionId}`);
  if (person != null && it && !it.counterparty_entity_id) {
    applyCommand({ type: 'set_counterparty', item: it.id, entity: `people:${person}`, by: 'rule', reason: plan.action === 'create' ? 'saved at send' : 'who the message went to', source: SOURCE, sourceKey: `send:${f.actionId}:${person}` });
  }
  return { plan: plan.action, person, ...(plan.action === 'none' ? { why: plan.why } : {}) };
}

/** The hook in the send executors, after the message went out. Never throws into the sender. */
export function peopleAtSend(action: Pick<Action, 'id' | 'tool_name' | 'payload_json'>): void {
  if (!atSendOn()) return;
  try {
    const p = JSON.parse(action.payload_json) as { to?: unknown; person_id?: unknown; name?: unknown };
    const to = Array.isArray(p.to) ? p.to.map(String) : typeof p.to === 'string' ? [p.to] : [];
    const pid = Number(p.person_id);
    applyAtSend({ actionId: action.id, channel: action.tool_name === 'send_email' ? 'email' : 'imessage', to, personId: Number.isFinite(pid) && pid > 0 ? pid : null, name: typeof p.name === 'string' ? p.name : null });
  } catch (err) { console.warn('[people-at-send]', action.id, err instanceof Error ? err.message : err); }
}
