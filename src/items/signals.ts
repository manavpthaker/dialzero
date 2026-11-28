// One incoming thing (a text, an email loop, a line of the owner's chat with the assistant, an Omi conversation part, an
// old row) as a signal the extractor and the linker read. Read-only over the old tables and the record (episodes);
// nothing here writes. Family-scoped texts are never read.
import db from '../db.js';
import { getProfileConfig } from '../config.js';

/** Who a signal is from: a person, an institution (a bank, a store, a short code), the owner, the assistant, a system row. */
export type SourceKind = 'person' | 'institution' | 'owner' | 'assistant' | 'system';
export interface Signal {
  ref: string;
  at: string;
  text: string;
  /** The sender's handle (phone, email, short code), or 'me' (the owner) / 'assistant'. */
  from: string;
  source: SourceKind;
  /** The conversation it belongs to: a chat id, an email thread, the owner's chat with the assistant, an Omi conversation. */
  chat: string | null;
  channel: 'sms' | 'email' | 'main_chat' | 'legacy' | 'omi';
  /** Hard keys: an email thread, the same text loop noticed again. */
  keys: string[];
  /** The few messages before it in the same conversation, oldest first (the extractor's context). */
  before?: Array<{ from: string; text: string; at: string }>;
}

const SHORT_CODE = /^\d{3,6}$/;
const INSTITUTION_MAIL = /no-?reply|notifications?@|alerts?@|billing@|receipts?@|orders?@|info@|support@|news@|updates?@/i;
const iso = (s: string | null | undefined) => {
  if (!s) return new Date(0).toISOString();
  const d = s.includes('T') ? new Date(s) : new Date(`${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
};
const hasColumn = (t: string, c: string) => { try { return (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((x) => x.name === c); } catch { return false; } };

/** A message body without quoted history or a signature (the extractor reads only what was just said). */
export function cleanBody(text: string): string {
  const out: string[] = [];
  for (const l of text.replace(/\r/g, '').split('\n')) {
    if (/^\s*>/.test(l)) continue;
    if (/^On .{4,120} wrote:\s*$/.test(l.trim()) || /^-{2,}\s*Original Message/i.test(l.trim()) || (/^From: .+/.test(l.trim()) && out.length)) break;
    if (/^(--|—)\s*$/.test(l.trim()) || /^Sent from my (iPhone|iPad|Android|Pixel)/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

function imessage(id: number): Signal | null {
  const privacy = hasColumn('imessage_log', 'privacy_scope') ? ' AND privacy_scope IS NULL' : '';
  const r = db.prepare(`SELECT id, chat_id, sender, direction, text, ts FROM imessage_log WHERE id = ?${privacy}`).get(id) as { id: number; chat_id: string | null; sender: string; direction: string; text: string | null; ts: string } | undefined;
  if (!r) return null;
  const mine = r.direction === 'out' || r.sender === 'me';
  const chat = r.chat_id || (mine ? null : r.sender);
  const before = (chat
    ? db.prepare(`SELECT sender, direction, text, ts FROM imessage_log WHERE chat_id = ? AND id < ?${privacy} ORDER BY id DESC LIMIT 5`).all(chat, id)
    : []) as Array<{ sender: string; direction: string; text: string | null; ts: string }>;
  const from = mine ? 'me' : r.sender;
  return {
    ref: `imessage_log:${id}`, at: iso(r.ts), text: cleanBody(r.text ?? ''), from,
    source: mine ? 'owner' : SHORT_CODE.test(r.sender) || INSTITUTION_MAIL.test(r.sender) ? 'institution' : 'person', chat, channel: 'sms', keys: [],
    before: before.reverse().map((b) => ({ from: b.direction === 'out' || b.sender === 'me' ? 'me' : b.sender, text: (b.text ?? '').slice(0, 400), at: iso(b.ts) })),
  };
}

let ownerUserId: string | null = null;
function ownerUser(): string {
  if (ownerUserId) return ownerUserId;
  try { ownerUserId = getProfileConfig().owner.id; } catch { ownerUserId = 'owner'; }
  return ownerUserId;
}
/** A line in the owner's own chat with the assistant: the owner's words, or the assistant's reply. */
function chatLine(id: number): Signal | null {
  const r = db.prepare('SELECT id, group_id, sender, role, content, created_at FROM messages WHERE id = ?').get(id) as { id: number; group_id: string; sender: string; role: string; content: string; created_at: string } | undefined;
  if (!r) return null;
  const owner = r.role === 'user' && r.sender === ownerUser();
  if (!owner && r.role !== 'assistant') return null;
  const before = db.prepare('SELECT role, sender, content, created_at FROM messages WHERE group_id = ? AND id < ? ORDER BY id DESC LIMIT 4').all(r.group_id, id) as Array<{ role: string; sender: string; content: string; created_at: string }>;
  return {
    ref: `messages:${id}`, at: iso(r.created_at), text: cleanBody(r.content ?? '') || (r.content ?? '').trim(), from: owner ? 'me' : 'assistant',
    source: owner ? 'owner' : 'assistant', chat: `main:${r.group_id}`, channel: 'main_chat', keys: [],
    before: before.reverse().filter((b) => b.role === 'assistant' || b.sender === ownerUser()).map((b) => ({ from: b.role === 'user' ? 'me' : 'assistant', text: (b.content ?? '').slice(0, 400), at: iso(b.created_at) })),
  };
}

function legacyJob(id: number): Signal | null {
  const r = db.prepare('SELECT id, title, kind, ref, ask, created_at FROM jobs WHERE id = ?').get(id) as { id: number; title: string; kind: string; ref: string | null; ask: string | null; created_at: string } | undefined;
  if (!r) return null;
  // A text loop's ref is text:<chat>:<kind>:<words>; the same loop noticed again is one thing (a hard key).
  const m = r.ref?.match(/^text:([^:]+):([a-z_]+):(.{12,})$/);
  const chat = r.ref?.match(/^text:([^:]+):/)?.[1] ?? null;
  return { ref: `job:${id}`, at: iso(r.created_at), text: [r.title, r.ask].filter(Boolean).join(' — '), from: chat ?? 'assistant', source: chat ? 'person' : 'system', chat, channel: 'legacy',
    keys: m ? [`loop:${m[1]}:${m[2]}:${m[3]}`] : [] };
}
function legacyTask(id: number): Signal | null {
  const r = db.prepare('SELECT id, title, notes, created_at FROM tasks WHERE id = ?').get(id) as { id: number; title: string; notes: string | null; created_at: string } | undefined;
  if (!r) return null;
  return { ref: `task:${id}`, at: iso(r.created_at), text: [r.title, r.notes].filter(Boolean).join(' — ').slice(0, 600), from: 'me', source: 'owner', chat: null, channel: 'legacy', keys: [] };
}
function legacyAction(id: number): Signal | null {
  const r = db.prepare('SELECT id, summary, proposed_at FROM actions WHERE id = ?').get(id) as { id: number; summary: string; proposed_at: string } | undefined;
  if (!r) return null;
  return { ref: `action:${id}`, at: iso(r.proposed_at), text: r.summary, from: 'assistant', source: 'system', chat: null, channel: 'legacy', keys: [`action:${id}`] };
}
function errand(id: number): Signal | null {
  const r = db.prepare('SELECT id, goal, created_at FROM errands WHERE id = ?').get(id) as { id: number; goal: string; created_at: string } | undefined;
  if (!r) return null;
  return { ref: `errand:${id}`, at: iso(r.created_at), text: r.goal, from: 'assistant', source: 'system', chat: null, channel: 'legacy', keys: [] };
}
function emailLoop(id: number): Signal | null {
  const r = db.prepare('SELECT id, subject, contact, requested_action, source_thread_key, latest_inbound_at, created_at FROM email_open_loops WHERE id = ?').get(id) as { id: number; subject: string | null; contact: string | null; requested_action: string | null; source_thread_key: string | null; latest_inbound_at: string | null; created_at: string } | undefined;
  if (!r) return null;
  const from = (r.contact ?? '').toLowerCase();
  return { ref: `email_open_loops:${id}`, at: iso(r.latest_inbound_at ?? r.created_at), text: [r.subject, r.requested_action].filter(Boolean).join(' — '), from,
    source: INSTITUTION_MAIL.test(from) || /billing@/.test(from) ? 'institution' : 'person', chat: r.source_thread_key ? `email:${r.source_thread_key}` : null, channel: 'email',
    keys: r.source_thread_key ? [`email:${r.source_thread_key}`] : [] };
}
/** An Omi conversation part from the record ("omi:<conversation>:<seconds>"); Omi isn't kept anywhere else. */
function omiPart(ref: string): Signal | null {
  const r = db.prepare("SELECT source_ref, thread_ref, t_ref, title, body_text FROM episodes WHERE source = 'omi' AND source_ref = ? AND deleted_at IS NULL").get(ref) as { source_ref: string; thread_ref: string; t_ref: string; title: string | null; body_text: string | null } | undefined;
  if (!r?.body_text) return null;
  return { ref, at: iso(r.t_ref), text: `${r.title ? `(${r.title}) ` : ''}${r.body_text}`, from: 'omi', source: 'person', chat: r.thread_ref, channel: 'omi', keys: [] };
}

const SINGULAR: Record<string, string> = { tasks: 'task', jobs: 'job', actions: 'action', errands: 'errand' };
/** The signal behind a ref ("imessage_log:12", "messages:40", "job:4", "omi:abc:120"). Never throws. */
export function loadSignal(ref: string): Signal | null {
  try {
    if (ref.startsWith('omi:')) return omiPart(ref);
    const [t0, n] = ref.split(':');
    const t = SINGULAR[t0] ?? t0;
    const id = Number(n);
    if (!Number.isFinite(id)) return null;
    switch (t) {
      case 'imessage_log': return imessage(id);
      case 'messages': return chatLine(id);
      case 'job': return legacyJob(id);
      case 'task': return legacyTask(id);
      case 'action': return legacyAction(id);
      case 'errand': return errand(id);
      case 'email_open_loops': return emailLoop(id);
      default: return null;
    }
  } catch { return null; }
}
