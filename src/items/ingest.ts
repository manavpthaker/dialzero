// One signal in: extract what would resolve it, match it to an open item (src/items/link.ts) or make a new one, and
// close duties on proof, strongest first:
//   - the owner says done ("done", "done 2")                        → close the item
//   - an institution confirms: a bank alert whose payer is the       → close the money duty, "Closed because: bank alert
//     item's person (no model), same amount, within 7 days             13:46"; "undo that" puts it back
//   - the owner's reply in the thread                               → close the reply duty; the primary only when their
//                                                                      words say it's done ("got it", "paid")
//   - the other person confirms ("got it, thanks")                  → close a waiting duty
//   - nothing happened                                              → never auto-close
// Every write goes through applyCommand. A bank alert that arrives before the ask is kept as a proof and claimed by the
// item that asks for it within 7 days. Rows tagged health, money or children (or unsure) run rules only: no model sees
// them. In dry mode (ITEMS_INGEST_LIVE=log) nothing is written; each step says what it would do.
import db from '../db.js';
import { isStatusOnly } from '../lib/status-words.js';
import { canonicalPerson, ensureIdentity, ownerId, payerFromAlert, personName, resolveIdentifier, resolveMention } from '../people/identity.js';
import { isOwnerPerson } from '../people/link.js';
import '../people/item-links.js';
import { applyCommand, type Applied, type Command } from './apply.js';
import { extractItems, type Extracted, type Extraction } from './extract.js';
import { keyMatch, link, type Ctx, type LinkResult } from './link.js';
import { loadSignal, type Signal } from './signals.js';
import { isBlocked, noteBlocked } from './clear.js';
import { ensureItems, getItem, OPEN_STATES, type ItemState } from './store.js';

export interface Step { ref: string; action: 'create' | 'attach' | 'nudge' | 'close_duty' | 'close' | 'proof_kept' | 'did_you_mean' | 'none'; item?: string; duty?: string; why: string; tier?: number; confidence?: number }
const DAY = 86_400_000;
const SOURCE = 'ingest';

// ── People: who a handle is (the identity tables) ─────────────────────────────

/** A sender handle (phone, email, chat handle) as 'people:<id>', or null (the owner, the assistant, nobody known). */
export function personOf(handle: string): string | null {
  if (!handle || handle === 'me' || handle === 'assistant' || handle === 'omi') return null;
  try {
    const hit = resolveIdentifier(handle.includes('@') ? 'email' : 'handle', handle);
    if (!hit) return null;
    const p = canonicalPerson(hit.personId);
    return isOwnerPerson(p) ? null : `people:${p}`;
  } catch { return null; }
}
/** A name as the owner would say it ("Sam", "Mom") → 'people:N', or null. */
export function personByName(name: string): string | null {
  try {
    const owner = ownerId();
    if (owner == null) return null;
    const r = resolveMention(name, owner);
    return r.personId != null ? `people:${canonicalPerson(r.personId)}` : null;
  } catch { return null; }
}
const REL_WORD: Record<string, string> = { mother: 'Mom', father: 'Dad', spouse: 'your spouse', partner: 'your partner', child: 'your child', sibling: 'your sibling' };
/** "Mom (Alex Rivera)", "Sam Rivera (friend)", "short code 12345", for a prompt. */
export function nameOf(handle: string): string {
  const p = personOf(handle);
  if (!p) return /^\d{3,6}$/.test(handle) ? `short code ${handle}` : handle;
  const id = Number(p.slice(7));
  const owner = (() => { try { return ownerId(); } catch { return null; } })();
  if (owner != null) {
    try {
      const e = db.prepare('SELECT rel FROM person_edges WHERE from_person = ? AND to_person = ? LIMIT 1').get(owner, id) as { rel: string } | undefined;
      if (e && REL_WORD[e.rel]) return `${REL_WORD[e.rel]} (${personName(id)})`;
    } catch { /* no edges yet */ }
  }
  const r = db.prepare('SELECT name, relationship FROM people WHERE id = ?').get(id) as { name: string; relationship: string | null } | undefined;
  return r ? `${r.name}${r.relationship ? ` (${r.relationship})` : ''}` : personName(id);
}

/** A bank's "X sent you $N" alert: who paid and how much. */
export function payerOf(text: string): { name: string; amount: number } | null {
  const p = payerFromAlert(text);
  if (p) return p.direction === 'in' ? { name: p.name, amount: p.amount } : null;
  // The name: the capitalised words right before "sent you", after the bank's own sentence ends.
  const m = text.match(/^([\s\S]*?) sent you \$([\d,]+(?:\.\d{2})?)/);
  if (!m) return null;
  const tail = m[1].split(/[.:;@!?\d]\s*/).pop()!.trim().split(/\s+/);
  const name: string[] = [];
  for (let i = tail.length - 1; i >= 0 && name.length < 5 && /^[A-Z][A-Za-z'-]*$/.test(tail[i]); i--) name.unshift(tail[i]);
  return name.length ? { name: name.join(' '), amount: Number(m[2].replace(/,/g, '')) } : null;
}
function payerPerson(name: string): string | null {
  try { const id = resolveIdentifier('bank_payer_name', name); if (id) return `people:${canonicalPerson(id.personId)}`; } catch { /* none */ }
  const r = db.prepare('SELECT id FROM people WHERE lower(name) = ? ORDER BY id LIMIT 1').get(name.toLowerCase().replace(/\s+/g, ' ').trim()) as { id: number } | undefined;
  return r ? `people:${canonicalPerson(r.id)}` : null;
}

// ── Writes ───────────────────────────────────────────────────────────────────

let dry = false;
/** dry: nothing is written; every step says what it would do (the live pass in log mode). */
export function setIngestDry(on: boolean): void { dry = on; }
// Live, a move is stamped when it's made, not at the message's time.
const cmd = (c: Command): Applied => {
  if (dry) return c.type === 'create' ? { changed: false, why: 'dry' } : { changed: true, item: c.item };
  return applyCommand(c.type === 'create' ? c : { ...c, at: new Date().toISOString() });
};
function duties(item: string): Array<{ kind: string; label: string; state: string; slots: string }> {
  return db.prepare('SELECT kind, label, state, slots FROM item_duties WHERE item_id = ?').all(item) as Array<{ kind: string; label: string; state: string; slots: string }>;
}
function settle(item: string, sig: Signal, why: string): void {
  const ds = duties(item);
  const it = getItem(item);
  if (!it || !OPEN_STATES.includes(it.state)) return;
  // A duty the owner dropped ("no reply needed") counts as closed.
  if (ds.some((d) => d.state === 'done') && ds.every((d) => d.state !== 'open')) {
    cmd({ type: 'set_state', item, to: 'done', by: 'rule', reason: why, source: SOURCE, sourceKey: `${sig.ref}:done:${item}`, evidence: sig.ref });
  } else if (ds.some((d) => d.state === 'open' && d.kind !== 'waiting_on')) {
    if (it.state === 'waiting') cmd({ type: 'set_state', item, to: 'needs_you', by: 'rule', reason: why, source: SOURCE, sourceKey: `${sig.ref}:needs:${item}` });
  }
}
function closeDuty(item: string, kind: 'primary' | 'reply' | 'waiting_on', sig: Signal, why: string, steps: Step[]): boolean {
  const d = duties(item).find((x) => x.kind === kind && x.state === 'open');
  if (!d) return false;
  const r = cmd({ type: 'close_duty', item, kind, label: d.label, by: 'rule', reason: why, source: SOURCE, sourceKey: `${sig.ref}:close:${item}:${kind}`, evidence: sig.ref });
  if (r.changed) {
    cmd({ type: 'add_evidence', item, ref: sig.ref, role: 'closure', by: 'rule', reason: why, source: SOURCE, sourceKey: `${sig.ref}:ev:${item}` });
    steps.push({ ref: sig.ref, action: 'close_duty', item, duty: kind, why: dry ? `would close: ${why}` : why });
  }
  return r.changed;
}

/** Messages ingested and maybes made, for the log's summary. */
export const ingestStats = { signals: 0, maybes: 0 };
const stateFor = (e: Extracted): ItemState => (e.maybe ? 'proposed' : e.kind === 'waiting_on_other' ? 'waiting' : e.kind === 'event_or_deadline' && e.due && /T\d\d:\d\d/.test(e.due) ? 'scheduled' : 'needs_you');
function create(sig: Signal, e: Extracted, n: number, counterparty: string | null, steps: Step[]): string | null {
  // The owner's own chat with the assistant: the assistant files what they ask (a task, a job) and the mirror makes its
  // item, so ingest never makes a second one there.
  if (sig.channel === 'main_chat') { steps.push({ ref: sig.ref, action: 'none', why: `the owner's chat: the assistant files it (${e.title})` }); return null; }
  // A source the owner said to stop (src/items/clear.ts): nothing new from it, and the skip is logged, never silent.
  const blocked = sig.channel === 'email' && /@/.test(sig.from) ? ['sender', sig.from.toLowerCase()] : sig.channel === 'sms' && sig.chat ? ['chat', sig.chat] : null;
  if (blocked && isBlocked(blocked[0], blocked[1])) {
    if (!dry) noteBlocked(blocked[0], blocked[1], `ingest: ${e.title}`);
    steps.push({ ref: sig.ref, action: 'none', why: `the owner stopped this source (${blocked[0]}): ${e.title}` });
    return null;
  }
  if (dry) { steps.push({ ref: sig.ref, action: 'create', why: `would create ${e.kind}: ${e.title}${e.maybe ? ' (maybe)' : ''}` }); return null; }
  const r = cmd({ type: 'create', key: `sig:${sig.ref}:item:${n}`, kind: e.kind, title: e.title, state: stateFor(e), owner: e.owner, by: 'rule',
    reason: `from ${sig.ref}`, source: SOURCE, sourceKey: `${sig.ref}:create:${n}`, at: sig.at, origin: sig.ref, counterparty, dueAt: e.due ?? null,
    actionKind: e.kind === 'question_to_me' ? 'answer' : null });
  if (!r.item) return null;
  if (e.maybe && r.changed) ingestStats.maybes++;
  const ds = e.duties.length ? e.duties : [{ kind: e.reply_only ? 'reply' as const : e.kind === 'waiting_on_other' ? 'waiting_on' as const : 'primary' as const, label: e.title, slots: {} }];
  for (const d of ds) cmd({ type: 'add_duty', item: r.item, kind: d.kind, label: d.label.slice(0, 120), slots: { ...d.slots, ...(e.event ? { event_what: e.event.what, event_where: e.event.where, event_date: e.event.date, event_people: e.event.people } : {}), ...(e.money ? { amount: e.money.amount, currency: e.money.currency, direction: e.money.direction, merchant: e.money.merchant } : {}) }, by: 'rule', reason: 'extracted', source: SOURCE, sourceKey: `${sig.ref}:duty:${n}:${d.kind}:${d.label}` });
  // Waiting on someone else: it comes back on the owner's list in two days if nothing does (src/items/wake.ts).
  if (e.kind === 'waiting_on_other' && !e.maybe) cmd({ type: 'set_check_back', item: r.item, when: new Date(Date.parse(sig.at) + 2 * DAY).toISOString(), by: 'rule', reason: 'check back in two days', source: SOURCE, sourceKey: `${sig.ref}:checkback:${n}` });
  steps.push({ ref: sig.ref, action: 'create', item: r.item, why: `${e.kind}: ${e.title}` });
  claimProof(r.item, counterparty, e, sig, steps);
  return r.item;
}

// ── Proofs that arrive before the ask (the bank alert can come before the text that says money is coming) ──────────

let proofsReady = false;
export function ensureProofs(): void {
  if (proofsReady) return;
  db.exec('CREATE TABLE IF NOT EXISTS item_proofs (ref TEXT PRIMARY KEY, person TEXT, amount REAL, at TEXT NOT NULL, claimed_by TEXT)');
  proofsReady = true;
}
function claimProof(item: string, person: string | null, e: Extracted, sig: Signal, steps: Step[]): void {
  if (!person || !duties(item).some((d) => d.kind === 'primary')) return;
  // Only an item about money claims a bank alert: the extractor named money, a duty carries an amount or a payment
  // channel, or the title says so.
  const aboutMoney = !!e.money || e.duties.some((d) => d.slots?.amount != null || /zelle|venmo|paypal|cash ?app|wire|transfer/i.test(String(d.slots?.channel ?? '')))
    || /\b(money|zelle|venmo|payment|paid|pay|transfer|\$\d)/i.test(e.title);
  if (!aboutMoney) return;
  ensureProofs();
  const want = e.money?.amount ?? null;
  const p = db.prepare('SELECT ref, amount, at FROM item_proofs WHERE person = ? AND claimed_by IS NULL AND at >= ? AND at <= ? ORDER BY at DESC').all(person, new Date(Date.parse(sig.at) - 7 * DAY).toISOString(), sig.at) as Array<{ ref: string; amount: number; at: string }>;
  const hit = p.find((x) => want == null || Math.abs(x.amount - want) < 1);
  if (!hit) return;
  db.prepare('UPDATE item_proofs SET claimed_by = ? WHERE ref = ?').run(item, hit.ref);
  closeDuty(item, 'primary', { ...sig, ref: hit.ref }, `Closed because: bank alert ${hit.at.slice(11, 16)} ($${hit.amount}) came first`, steps);
}

// ── One signal ──────────────────────────────────────────────────────────────────

const DONE_WORDS = /\b(got it|received|paid|done|booked|sent it|all set|it came|came through)\b/i;
const THANKS_GOT = /\b(got it|received|thanks?|thank you|ok|okay|sounds good|perfect|great|yes|yep|sure|confirmed|works)\b/i;
const VAGUE = /\b(probably|maybe|not sure|let me (check|see|think)|i'?ll (check|see|let you know|get back)|good question|idk|no idea|dunno|tbd)\b/i;
const COUNTER_OFFER = /\b(can we|could we|how about|what about|would .{1,40} work|does .{1,40} work|is .{1,40} ok)\b[^?.!]{0,80}\?/i;
const SAID_DONE = /\b(told|sent|paid|booked|did it|done|called|texted|emailed|already|took care|handled|signed|submitted|rsvp'?d)\b/i;

export interface IngestDeps {
  extract?: (sig: Signal) => Promise<Extraction>;
  /** A row tagged health, money or children (or unsure): every tier that uses no model runs (the owner's done, their
   *  reply, a bank alert's proof, the same hard key); the extractor and the linker's model never see it. */
  rulesOnly?: boolean;
}
/** Is this a real new ask (reopens a closed item), or only thanks, a receipt or an FYI (attaches as an update)? */
export function realAsk(e: Pick<Extracted, 'maybe' | 'kind'>, effect: string | null, sig: Pick<Signal, 'text'>): boolean {
  if (e.maybe || effect === 'close') return false;
  const t = sig.text.trim();
  if (t.length <= 80 && THANKS_GOT.test(t) && !t.includes('?') && !/\b(can|could|would|will|please|pls|need|send|when)\b/i.test(t)) return false;
  if (isStatusOnly(t)) return false;
  return true;
}
const NO_LINK: LinkResult = { tier: 0, item: null, effect: null, confidence: 0, why: 'rules only', candidates: [], vetoed: [] };
const openIn = `(${OPEN_STATES.map(() => '?').join(',')})`;

export async function ingest(sig: Signal, d: IngestDeps = {}): Promise<Step[]> {
  ensureItems(); ensureIdentity();
  ingestStats.signals++;
  const steps: Step[] = [];
  const cx: Ctx = { load: loadSignal, personOf, personByName };
  // The owner's own text in a 1:1 chat is with the person of that chat.
  const who = personOf(sig.from) ?? (sig.chat && sig.source === 'person' ? `chat:${sig.chat}` : sig.chat && sig.source === 'owner' && sig.channel === 'sms' ? personOf(sig.chat) : null);

  // The owner says done in their chat: "done" or "done 2" (2 = the second on their list, waiting-on-them first). When
  // the assistant already closed something on their words (mark_done), this one is theirs, not a second close.
  const done = sig.source === 'owner' && sig.channel === 'main_chat' && sig.text.trim().match(/^done(?:\s+(\d+))?\.?$/i);
  if (done) {
    const handled = db.prepare("SELECT 1 FROM item_events WHERE type = 'state' AND by = 'owner' AND at >= ? AND at <= ? AND json_extract(data, '$.to') = 'done' LIMIT 1")
      .get(sig.at, new Date(Date.parse(sig.at) + 15 * 60_000).toISOString());
    if (handled) { steps.push({ ref: sig.ref, action: 'none', why: 'the owner said done; the assistant already closed it' }); return steps; }
    const open = db.prepare(`SELECT id FROM items WHERE state IN ('needs_you','waiting','scheduled','working') AND created_at <= ? ORDER BY CASE state WHEN 'needs_you' THEN 0 ELSE 1 END, updated_at DESC`).all(sig.at) as Array<{ id: string }>;
    const target = open[(done[1] ? Number(done[1]) : 1) - 1];
    if (target) {
      for (const k of ['primary', 'reply', 'waiting_on'] as const) closeDuty(target.id, k, sig, 'The owner said done', steps);
      cmd({ type: 'set_state', item: target.id, to: 'done', by: 'owner', ownWords: true, reason: 'The owner said done', source: SOURCE, sourceKey: `${sig.ref}:ownerdone`, evidence: sig.ref });
      steps.push({ ref: sig.ref, action: 'close', item: target.id, why: dry ? 'would close: the owner said done' : 'The owner said done' });
      return steps;
    }
  }

  // An institution's confirmation: a bank alert closes the money duty of that person's item, with no model.
  if (sig.source === 'institution') {
    const pay = payerOf(sig.text);
    const person = pay ? payerPerson(pay.name) : null;
    if (pay && person) {
      const open = db.prepare(`SELECT id FROM items WHERE counterparty_entity_id = ? AND state IN ${openIn} AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC`)
        .all(person, ...OPEN_STATES, new Date(Date.parse(sig.at) - 7 * DAY).toISOString(), sig.at) as Array<{ id: string }>;
      const it = open.find((o) => duties(o.id).some((x) => {
        if (x.kind !== 'primary' || x.state !== 'open') return false;
        let s: Record<string, unknown> = {}; try { s = JSON.parse(x.slots); } catch { /* none */ }
        const a = Number(String(s.amount ?? '').replace(/[^\d.]/g, '')) || null;
        return a == null || Math.abs(a - pay.amount) < 1;
      }));
      if (it) {
        closeDuty(it.id, 'primary', sig, `Closed because: bank alert ${sig.at.slice(11, 16)} ($${pay.amount.toLocaleString('en-US')} from ${pay.name})`, steps);
        settle(it.id, sig, 'bank alert');
        return steps;
      }
      if (!dry) {
        ensureProofs();
        db.prepare('INSERT OR IGNORE INTO item_proofs (ref, person, amount, at) VALUES (?, ?, ?, ?)').run(sig.ref, person, pay.amount, sig.at);
      }
      steps.push({ ref: sig.ref, action: 'proof_kept', why: `bank alert from ${pay.name} kept for the ask it answers` });
      return steps;
    }
  }

  // The owner's reply in a text thread closes the reply duty they owed there (the primary only when their words say it's done).
  let replied: string | null = null;
  if (sig.source === 'owner' && sig.chat && sig.channel === 'sms') {
    const person = personOf(sig.chat) ?? `chat:${sig.chat}`;
    // Items they owe a reply in this chat: same person, or made from this chat (a group chat's item names the sender).
    const open = db.prepare(`SELECT i.id, i.counterparty_entity_id AS cp FROM items i WHERE i.state IN ${openIn} AND i.created_at <= ?
      AND EXISTS (SELECT 1 FROM item_duties d WHERE d.item_id = i.id AND d.kind = 'reply' AND d.state = 'open') ORDER BY i.updated_at DESC LIMIT 60`).all(...OPEN_STATES, sig.at) as Array<{ id: string; cp: string | null }>;
    const evRefs = db.prepare('SELECT ref FROM item_evidence WHERE item_id = ?');
    const owed = open.filter((o) => o.cp === person || o.cp === `chat:${sig.chat}` || (evRefs.all(o.id) as Array<{ ref: string }>).some((e) => loadSignal(e.ref)?.chat === sig.chat));
    let target: string | null = owed.length === 1 ? owed[0].id : null;
    if (owed.length > 1) {
      // Rules only: no model pick between several owed replies; the proof-just-came-in rule below still runs.
      const l = d.rulesOnly ? NO_LINK : await link(sig, null, cx, nameOf);
      target = l.item && owed.some((o) => o.id === l.item) ? l.item : null;
      // No sure pick: their "got it" answers the item whose proof just came in (the money landed; now tell them).
      if (!target && DONE_WORDS.test(sig.text)) target = owed.find((o) => duties(o.id).some((x) => x.kind === 'primary' && x.state === 'done'))?.id ?? null;
    }
    // A vague answer ("good question, probably late afternoon") keeps their question open.
    if (target && VAGUE.test(sig.text) && !/\?/.test(sig.text)) {
      cmd({ type: 'add_evidence', item: target, ref: sig.ref, role: 'update', by: 'rule', reason: 'a vague answer; their question stays open', source: SOURCE, sourceKey: `${sig.ref}:vague:${target}` });
      steps.push({ ref: sig.ref, action: 'attach', item: target, why: 'a vague answer keeps the reply open' });
      return steps;
    }
    if (target) {
      closeDuty(target, 'reply', sig, "The owner's reply in the thread", steps);
      if (DONE_WORDS.test(sig.text)) closeDuty(target, 'primary', sig, "The owner's reply says it's done", steps);
      else if (SAID_DONE.test(sig.text) && !d.rulesOnly) {
        // "I already told him": their words may say the real thing is done; the model judges, with the bar to attach.
        const l = await link(sig, null, cx, nameOf);
        if (l.item === target && l.effect === 'close') closeDuty(target, 'primary', sig, `Their words say it's done: ${l.why}`.slice(0, 200), steps);
      }
      replied = target;
      // Their reply asks them back ("How's 3pm?"): it waits on their answer. Only when the reply ends on the question
      // or makes a counter-offer, and only while the real duty is still open.
      const primaryDone = duties(target).some((x) => x.kind === 'primary' && x.state === 'done');
      const asksBack = /\?["')\s]*$/.test(sig.text.trim()) || COUNTER_OFFER.test(sig.text);
      if (asksBack && !primaryDone && getItem(target) && OPEN_STATES.includes(getItem(target)!.state)) {
        cmd({ type: 'add_duty', item: target, kind: 'waiting_on', label: 'Their answer', slots: { check_back: new Date(Date.parse(sig.at) + 2 * DAY).toISOString().slice(0, 10) }, by: 'rule', reason: 'the reply asks them back', source: SOURCE, sourceKey: `${sig.ref}:waitq:${target}` });
        if (getItem(target)?.state === 'needs_you') cmd({ type: 'set_state', item: target, to: 'waiting', by: 'rule', reason: 'waiting on their answer', source: SOURCE, sourceKey: `${sig.ref}:waitingq:${target}` });
        steps.push({ ref: sig.ref, action: 'attach', item: target, why: 'now waits on their answer' });
        return steps;
      }
    }
    // Their message to someone closes the item that was to message them ("Text Sam about the lease").
    if (!replied) {
      const nm = nameOf(sig.chat).replace(/\s*\(.*$/, '').split(/\s+/)[0];
      if (nm && /^[A-Z]/.test(nm) && !/^short$/i.test(nm)) {
        const want = db.prepare(`SELECT i.id FROM items i WHERE i.state IN ${openIn} AND i.created_at <= ? AND lower(i.title) LIKE ? AND (lower(i.title) LIKE 'text %' OR lower(i.title) LIKE 'message %' OR lower(i.title) LIKE 'tell %' OR lower(i.title) LIKE 'send %' OR lower(i.title) LIKE 'reply %')
          AND EXISTS (SELECT 1 FROM item_duties d WHERE d.item_id = i.id AND d.state = 'open') ORDER BY i.updated_at DESC LIMIT 2`).all(...OPEN_STATES, sig.at, `%${nm.toLowerCase()}%`) as Array<{ id: string }>;
        if (want.length === 1) {
          for (const k of ['primary', 'reply'] as const) closeDuty(want[0].id, k, sig, `The owner messaged ${nm}`, steps);
          settle(want[0].id, sig, `the owner messaged ${nm}`);
          replied = want[0].id;
        }
      }
    }
  }

  if (d.rulesOnly) {
    // Same hard key: evidence on that open item. With no model there's no telling a new ask from thanks, so a closed
    // item is never reopened from here.
    const k = replied ? null : keyMatch(sig, cx);
    if (k?.item) {
      cmd({ type: 'add_evidence', item: k.item, ref: sig.ref, role: 'update', by: 'rule', reason: k.why, source: SOURCE, sourceKey: `${sig.ref}:key:${k.item}` });
      steps.push({ ref: sig.ref, action: 'attach', item: k.item, why: `rules only: ${k.why}`, tier: 1, confidence: 1 });
    }
    if (replied) settle(replied, sig, 'the owner replied');
    if (!steps.length) steps.push({ ref: sig.ref, action: 'none', why: 'rules only: nothing matched without the model' });
    return steps;
  }
  const ex0 = await (d.extract ?? ((s: Signal) => extractItems(s, nameOf)))(sig);
  // A failed read is an error the live pass holds and retries, never "nothing to do".
  if (ex0.error) throw new Error(`extract: ${ex0.error}`);
  // An old loop row is one thing.
  const ex = sig.channel === 'legacy' ? { ...ex0, items: ex0.items.slice(0, 1) } : ex0;
  // Their reply that asks them back: the same item now waits on them, not a new item.
  if (replied && ex.items.length && ex.items.every((e) => e.kind === 'waiting_on_other') && !duties(replied).some((x) => x.kind === 'primary' && x.state === 'done')) {
    const e = ex.items[0];
    cmd({ type: 'add_duty', item: replied, kind: 'waiting_on', label: e.title.slice(0, 120), slots: { ...(e.duties[0]?.slots ?? {}) }, by: 'rule', reason: 'the reply asks them back', source: SOURCE, sourceKey: `${sig.ref}:wait:${replied}` });
    if (getItem(replied)?.state === 'needs_you' && duties(replied).every((x) => x.kind === 'waiting_on' || x.state === 'done')) cmd({ type: 'set_state', item: replied, to: 'waiting', by: 'rule', reason: 'waiting on their answer', source: SOURCE, sourceKey: `${sig.ref}:waiting:${replied}` });
    steps.push({ ref: sig.ref, action: 'attach', item: replied, why: `now waits on them: ${e.title}` });
    return steps;
  }
  if (replied) settle(replied, sig, 'the owner replied');
  // Garbled words of the owner's: a "Did you mean…?" in the log, never an item.
  if (ex.didYouMean && sig.source === 'owner') {
    steps.push({ ref: sig.ref, action: 'did_you_mean', why: ex.didYouMean });
    return steps;
  }
  if (!ex.items.length) {
    // The other person confirms ("got it, thanks", "Ok"): closes what we were waiting on them for.
    if (sig.source === 'person' && who && THANKS_GOT.test(sig.text)) {
      const w = db.prepare(`SELECT i.id FROM items i WHERE i.counterparty_entity_id = ? AND i.state IN ${openIn} AND EXISTS (SELECT 1 FROM item_duties d WHERE d.item_id = i.id AND d.kind = 'waiting_on' AND d.state = 'open') ORDER BY i.updated_at DESC LIMIT 1`).get(who, ...OPEN_STATES) as { id: string } | undefined;
      if (w) { closeDuty(w.id, 'waiting_on', sig, 'They confirmed', steps); settle(w.id, sig, 'they confirmed'); }
    }
    if (!steps.length) steps.push({ ref: sig.ref, action: 'none', why: ex.fyi ? 'FYI: no item' : 'nothing to do' });
    return steps;
  }
  let n = 0;
  for (const e of ex.items) {
    n++;
    // A reply-only item from a status or FYI ("In the car now!", "on my way"): nothing is owed.
    if (sig.source === 'person' && e.reply_only && isStatusOnly(sig.text)) { steps.push({ ref: sig.ref, action: 'none', why: 'a status, no reply owed' }); continue; }
    const l: LinkResult = await link(sig, e, cx, nameOf);
    if (l.item) {
      // The owner's own ask of them ("Come over for Thanksgiving!") is never a close: it waits on their answer.
      const ownAsk = sig.source === 'owner' && e.kind === 'waiting_on_other';
      const effect = e.is_nudge ? 'nudge' : ownAsk && l.effect === 'close' ? 'update' : l.effect;
      const was = getItem(l.item);
      // A real ask on a quiet "maybe" item makes it real.
      if (was?.state === 'proposed' && !e.maybe) {
        cmd({ type: 'set_state', item: l.item, to: stateFor(e), by: 'rule', reason: 'a real ask on a maybe item', source: SOURCE, sourceKey: `${sig.ref}:promote:${l.item}` });
        steps.push({ ref: sig.ref, action: 'attach', item: l.item, why: 'promoted: a real ask on a maybe item' });
      }
      // A done or dropped item reopens only on a real new ask; thanks, receipts and FYIs attach as updates.
      if (was && !OPEN_STATES.includes(was.state) && realAsk(e, effect, sig)) {
        cmd({ type: 'set_state', item: l.item, to: 'needs_you', by: 'rule', reason: `a new ask on a closed item: ${e.title}`.slice(0, 200), source: SOURCE, sourceKey: `${sig.ref}:reopen:${l.item}`, evidence: sig.ref });
        steps.push({ ref: sig.ref, action: 'attach', item: l.item, why: 'reopened: a new ask on a closed item' });
      }
      cmd({ type: 'add_evidence', item: l.item, ref: sig.ref, role: effect === 'nudge' ? 'nudge' : effect === 'close' ? 'closure' : 'update', by: 'rule', reason: l.why, source: SOURCE, sourceKey: `${sig.ref}:link:${n}` });
      // An old item with no duties takes the ones this message names.
      if (!duties(l.item).length) for (const dd of e.duties) cmd({ type: 'add_duty', item: l.item, kind: dd.kind, label: dd.label.slice(0, 120), slots: dd.slots ?? {}, by: 'rule', reason: 'duties from the message', source: SOURCE, sourceKey: `${sig.ref}:duty:${l.item}:${dd.kind}:${dd.label}` });
      steps.push({ ref: sig.ref, action: effect === 'nudge' ? 'nudge' : 'attach', item: l.item, why: dry ? `would attach: ${l.why}` : l.why, tier: l.tier, confidence: l.confidence });
      if (ownAsk) {
        cmd({ type: 'add_duty', item: l.item, kind: 'waiting_on', label: e.title.slice(0, 120), slots: { check_back: new Date(Date.parse(sig.at) + 2 * DAY).toISOString().slice(0, 10) }, by: 'rule', reason: "the owner's ask waits on them", source: SOURCE, sourceKey: `${sig.ref}:ownask:${l.item}` });
        if (getItem(l.item)?.state === 'needs_you' && duties(l.item).every((x) => x.kind === 'waiting_on' || x.state !== 'open')) cmd({ type: 'set_state', item: l.item, to: 'waiting', by: 'rule', reason: 'waiting on their answer', source: SOURCE, sourceKey: `${sig.ref}:ownaskw:${l.item}` });
        continue;
      }
      // A model-judged close only closes what we were waiting on others for; the owner's own duties need proof.
      if (effect === 'close' && sig.source === 'person' && sig.channel !== 'omi') { closeDuty(l.item, 'waiting_on', sig, `They said so: ${l.why}`, steps); settle(l.item, sig, 'model-judged close'); }
      continue;
    }
    create(sig, e, n, e.owner === 'assistant' ? null : who, steps);
  }
  return steps;
}

/** Replay refs in time order through ingest (tests and a hand check). */
export async function replay(refs: string[], d: IngestDeps = {}): Promise<Step[]> {
  const sigs = refs.map((r) => loadSignal(r)).filter((s): s is Signal => !!s).sort((a, b) => a.at.localeCompare(b.at));
  const out: Step[] = [];
  for (const s of sigs) out.push(...await ingest(s, d));
  return out;
}
