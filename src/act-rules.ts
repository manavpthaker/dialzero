// Allow once / Always / No, by text. When the assistant asks "Go?" on something it staged, the owner can answer:
//   "go" / "yes" / "allow once"   it runs this once (the normal go)
//   "always"                      it runs this once AND writes a rule: the next action of this kind at this exact
//                                 place (one website, one person's number or address, one phone number) runs without
//                                 asking, still with its undo window for texts and emails and a text saying so
//   "no"                          cancelled
// Rules are narrow (one kind at one place), listed and switched off or removed by text ("my rules", "turn off rule 2",
// "remove rule 2"; tool my_rules), and checked again in full every time one is used.
// Never a rule, in code (nothing the owner says or the assistant writes can add one): anything that spends money,
// a first message to someone new, signing in, cancelling/closing/deleting an account, and desktop control.
// A rule only covers something proposed on the owner's own live message: never the assistant's own background runs
// (a schedule, a follow-up, a resume), and never another person's message.
import db from './db.js';
import { actionIsFirstMessage } from './lib/go-policy.js';
import { spendInfo } from './lib/spend-confirm.js';

export const ALWAYS_ASKS = [
  'Spending money',
  'A first message to someone new',
  'Signing in',
  'Cancelling, closing or deleting an account',
  'Controlling the Mac',
] as const;
export type AlwaysAsks = typeof ALWAYS_ASKS[number];

export interface ActRule { id: number; act_kind: string; scope: string; created_at: string; uses: number; on: boolean; last_used_at: string | null }
interface Staged { tool_name: string; summary: string; payload_json: string; estimated_cost_cents?: number | null }

let ready = false;
export function ensureActRules(): void {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS act_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    act_kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    from_action INTEGER,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    on_ INTEGER NOT NULL DEFAULT 1,
    removed_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS act_rules_one ON act_rules (act_kind, scope) WHERE removed_at IS NULL;
  CREATE TABLE IF NOT EXISTS act_rule_log (id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id INTEGER NOT NULL, event TEXT NOT NULL, action_id INTEGER, at TEXT NOT NULL DEFAULT (datetime('now')))`);
  ready = true;
}

/** Kinds a rule may cover at all. Desktop control (computer_use, computer_use_task) never. */
const RULE_KINDS = new Set(['send_imessage', 'send_email', 'place_call', 'errand', 'web_task', 'web_booking', 'email_errand']);
const SIGN_IN_WORDS = /\b(sign ?in|log ?in|password|passcode|2fa|two-factor|verification code|one-time code|security code)\b/i;
const ACCOUNT_END_WORDS = /\b(cancel(?:l?ing|l?ed|lation)?|close (?:my |the |our )?account|delete|deactivate|terminate|unsubscribe)\b/i;

const parse = (j: string): Record<string, unknown> => { try { const v = JSON.parse(j) as unknown; return v && typeof v === 'object' ? v as Record<string, unknown> : {}; } catch { return {}; } };
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Which "always asks" item this staged action is, or null when a rule may cover it. */
export function neverRule(a: Staged): AlwaysAsks | null {
  const p = parse(a.payload_json);
  const words = `${a.summary} ${str(p.task)} ${str(p.goal)} ${str(p.what)} ${str(p.text)} ${str(p.subject)} ${str(p.body)}`;
  if (!RULE_KINDS.has(a.tool_name)) return 'Controlling the Mac';
  if ((a.estimated_cost_cents ?? 0) > 0 || spendInfo(a).spend) return 'Spending money';
  if (actionIsFirstMessage(a.tool_name, a.payload_json)) return 'A first message to someone new';
  if (SIGN_IN_WORDS.test(words)) return 'Signing in';
  // A text or email can't close an account; a website job, a call or an email thread with a company can.
  if (!['send_imessage', 'send_email'].includes(a.tool_name) && ACCOUNT_END_WORDS.test(words)) return 'Cancelling, closing or deleting an account';
  return null;
}

const host = (u: string) => { try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const digits = (s: string) => s.replace(/\D/g, '').slice(-10);

/** Where a rule for this action applies: one site, one recipient, one phone number. '' = it names none (no rule). */
export function scopeOf(a: Pick<Staged, 'tool_name' | 'payload_json'>): string {
  const p = parse(a.payload_json);
  if (a.tool_name === 'web_task') { const s = str(p.site); return s && /\./.test(s) ? host(s) : ''; }
  if (a.tool_name === 'web_booking') { const s = str(p.site) || str(p.url); return s && /\./.test(s) ? host(s) : ''; }
  if (a.tool_name === 'send_imessage' || a.tool_name === 'send_email' || a.tool_name === 'email_errand') {
    const to = Array.isArray(p.to) ? (p.to.length === 1 ? str(p.to[0]) : '') : str(p.to);
    if (!to) return '';
    return to.includes('@') ? to.toLowerCase() : (digits(to).length === 10 ? digits(to) : '');
  }
  if (a.tool_name === 'place_call') { const d = digits(str(p.to) || str(p.phone)); return d.length === 10 ? d : ''; }
  if (a.tool_name === 'errand') {
    const t = Array.isArray(p.targets) ? p.targets as Array<{ phone?: unknown }> : [];
    if (t.length !== 1) return '';
    const d = digits(str(t[0]?.phone));
    return d.length === 10 ? d : '';
  }
  return '';
}

/** Whether this staged action may get an "always": it names one place and isn't on the always-asks list. */
export function ruleAllowedFor(a: Staged): { ok: boolean; scope: string; why?: AlwaysAsks | 'no place' } {
  const never = neverRule(a);
  const scope = scopeOf(a);
  if (never) return { ok: false, scope, why: never };
  if (!scope) return { ok: false, scope, why: 'no place' };
  return { ok: true, scope };
}

function row(r: Record<string, unknown>): ActRule {
  return { id: Number(r.id), act_kind: String(r.act_kind), scope: String(r.scope), created_at: String(r.created_at), uses: Number(r.uses), on: !!r.on_, last_used_at: (r.last_used_at as string | null) ?? null };
}
function log(ruleId: number, event: string, actionId?: number): void {
  try { db.prepare('INSERT INTO act_rule_log (rule_id, event, action_id) VALUES (?, ?, ?)').run(ruleId, event, actionId ?? null); } catch { /* the log never blocks */ }
}

/** The owner's "always": a rule for this kind at this place. Refused (throws) for anything on the always-asks list. */
export function addRule(a: Staged & { id?: number }): ActRule {
  const ok = ruleAllowedFor(a);
  if (!ok.ok) throw new Error(ok.why === 'no place' ? 'It names no single place, so it asks each time.' : `${ok.why} always asks.`);
  ensureActRules();
  const had = db.prepare('SELECT * FROM act_rules WHERE act_kind = ? AND scope = ? AND removed_at IS NULL').get(a.tool_name, ok.scope) as Record<string, unknown> | undefined;
  if (had) { db.prepare('UPDATE act_rules SET on_ = 1 WHERE id = ?').run(had.id); log(Number(had.id), 'on', a.id); return row({ ...had, on_: 1 }); }
  const id = Number(db.prepare('INSERT INTO act_rules (act_kind, scope, from_action) VALUES (?, ?, ?)').run(a.tool_name, ok.scope, a.id ?? null).lastInsertRowid);
  log(id, 'made', a.id);
  return row(db.prepare('SELECT * FROM act_rules WHERE id = ?').get(id) as Record<string, unknown>);
}

/** The rule that covers this staged action right now, checked again in full (on, not removed, not on the list). */
export function ruleCovering(a: Staged): ActRule | null {
  const ok = ruleAllowedFor(a);
  if (!ok.ok) return null;
  ensureActRules();
  const r = db.prepare('SELECT * FROM act_rules WHERE act_kind = ? AND scope = ? AND removed_at IS NULL AND on_ = 1').get(a.tool_name, ok.scope) as Record<string, unknown> | undefined;
  return r ? row(r) : null;
}

export function noteRuleUse(id: number, actionId?: number): void {
  ensureActRules();
  db.prepare("UPDATE act_rules SET uses = uses + 1, last_used_at = datetime('now') WHERE id = ?").run(id);
  log(id, 'used', actionId);
}

export function listRules(): ActRule[] {
  ensureActRules();
  return (db.prepare('SELECT * FROM act_rules WHERE removed_at IS NULL ORDER BY id').all() as Array<Record<string, unknown>>).map(row);
}
export function setRuleOn(id: number, on: boolean): boolean {
  ensureActRules();
  const ok = db.prepare('UPDATE act_rules SET on_ = ? WHERE id = ? AND removed_at IS NULL').run(on ? 1 : 0, id).changes > 0;
  if (ok) log(id, on ? 'on' : 'off');
  return ok;
}
export function removeRule(id: number): boolean {
  ensureActRules();
  const ok = db.prepare("UPDATE act_rules SET removed_at = datetime('now') WHERE id = ? AND removed_at IS NULL").run(id).changes > 0;
  if (ok) log(id, 'removed');
  return ok;
}

const KIND_WORDS: Record<string, string> = {
  web_task: 'Website jobs', web_booking: 'Bookings', send_imessage: 'Texts', send_email: 'Emails',
  place_call: 'Calls', errand: 'Calls', email_errand: 'Email threads',
};
/** "Website jobs on example.com", "Texts to 5555550123". */
export function ruleWords(r: Pick<ActRule, 'act_kind' | 'scope'>): string {
  const to = /@|^\d+$/.test(r.scope);
  return `${KIND_WORDS[r.act_kind] ?? r.act_kind.replace(/_/g, ' ')} ${to ? 'to' : 'on'} ${r.scope}`;
}

/** The owner's rules in plain words, for "my rules". */
export function describeRules(): string {
  const rules = listRules();
  const never = `Always asks, whatever you say: ${ALWAYS_ASKS.join('; ').toLowerCase()}.`;
  if (!rules.length) return `No "always" rules yet. Reply "always" to a "Go?" to make one for that kind of thing at that place.\n${never}`;
  return `${rules.map((r) => `${r.id}. ${ruleWords(r)}${r.on ? '' : ' (off)'} · used ${r.uses} time${r.uses === 1 ? '' : 's'}`).join('\n')}\nSay "turn off rule N" or "remove rule N".\n${never}`;
}
