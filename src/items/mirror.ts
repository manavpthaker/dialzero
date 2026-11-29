// The mirror: old rows become items, idempotently. At boot and every minute (core start key `items`), every task, job,
// action, call (errand) and email loop that isn't part of an item yet gets one, through applyCommand only:
//   - the same thing in two tables is one item with two evidence rows, joined by exact links only: a job's ref
//     (action:N, errand:N, task:N), a follow-up's parent job, a call's action (either way), an email loop's task;
//   - a new item takes its rows' own state (closed rows become closed items, kept for history and search);
//   - a row joining an item that is already there is added as evidence; an OPEN row joining a CLOSED item is its own
//     new item instead (new work never reopens what was closed);
//   - the mirror never changes an existing item's state: after creation, moves come only through the one close
//     (src/items/close.ts) and the row hooks in db.ts;
//   - a new item from a source the owner said to stop is dropped right after it is made (src/items/clear.ts), logged.
// Every command's source key comes from the rows, so a rerun changes nothing. Old tables are read, never written (a
// blocked source's new row closes with its item, through close.ts).
import db, { getMemory, setMemory } from '../db.js';
import { applyCommand } from './apply.js';
import { blockIfStopped } from './clear.js';
import { ensureItems, itemByKey, itemForRef, isOpenState, type ActionKind, type ItemState, type Owner } from './store.js';

type Ref = string;
interface Node { ref: Ref; title: string; at: string; state: ItemState; owner: Owner; kind: string; due?: string | null; ask?: string | null; jobKind?: string; blocked?: boolean; links: Ref[] }

const sqlMs = (s: string) => Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
const iso = (s: string) => { const ms = sqlMs(s); return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString(); };
const STATE_RANK: ItemState[] = ['working', 'needs_you', 'waiting', 'scheduled', 'snoozed', 'proposed', 'done', 'dropped', 'dismissed'];
const bestState = (ss: ItemState[]) => STATE_RANK.find((s) => ss.includes(s)) ?? 'needs_you';
const LOOP_KIND: Record<string, string> = { owe_reply: 'reply_owed', i_promised: 'my_commitment', waiting_on_them: 'waiting_on', plan: 'plan' };
const silent = (envelope: string) => { try { return (JSON.parse(envelope) as { silent?: boolean }).silent === true; } catch { return false; } };

/** Rows that are never items: practice and test calls, morning-check runs. */
export function notAnItem(n: { title: string }): boolean {
  return /^practice:|\bcanary\b|\bmorning check\b/i.test(n.title);
}
/** What an ask needs from the owner: a sign-in or a pick (unblock), an answer, or their Go. */
export function actionKindOf(text: string): ActionKind {
  if (/\bapprove\b|\bapproval\b|\byour go\b|\bsay go\b|\bgo\?\s*$/i.test(text)) return 'approve';
  if (/\bsign[- ]?in\b|\blog ?in\b|\bcode\b|\bcredits?\b|\btop up\b|\bpick (one|a)\b|\bchoose\b|\bshare it\b|\bsend me\b/i.test(text)) return 'unblock';
  if (/\?\s*$|\?\s|\breplied\b|\basked\b/i.test(text)) return 'answer';
  return 'fyi';
}
/** What closes an item, named on its primary duty. */
function proofFor(n: Node): string {
  if (n.kind === 'reply_owed' || n.kind === 'email') return "the owner's reply in the thread";
  if (n.jobKind === 'web_task' || n.kind === 'booking') return "the site's confirmation (email or page)";
  if (n.kind === 'call') return "the call's outcome";
  return 'the owner says done';
}

/** The rows with no item yet, plus the rows they link to (so a group is whole). */
function load(): Map<Ref, Node> {
  const nodes = new Map<Ref, Node>();
  const q = <T>(sql: string, ...a: unknown[]): T[] => { try { return db.prepare(sql).all(...a) as T[]; } catch { return []; } };
  const unseen = (refExpr: string) => `NOT EXISTS (SELECT 1 FROM item_evidence e WHERE e.ref = ${refExpr})`;
  for (const t of q<{ id: number; title: string; status: string; assignee: string; created_at: string; due_date: string | null }>(`SELECT id, title, status, assignee, created_at, due_date FROM tasks WHERE ${unseen("'task:' || tasks.id")}`)) {
    const mine = t.assignee === 'assistant';
    const state: ItemState = t.status === 'done' ? 'done' : t.status === 'cancelled' ? 'dropped' : mine || t.status === 'waiting' ? 'waiting' : 'needs_you';
    nodes.set(`task:${t.id}`, { ref: `task:${t.id}`, title: t.title, at: t.created_at, state, owner: mine ? 'assistant' : 'owner', kind: mine ? 'task' : 'todo', due: t.due_date, links: [] });
  }
  for (const j of q<{ id: number; kind: string; status: string; title: string; ref: string | null; parent_id: number | null; created_at: string; ask: string | null }>(`SELECT id, kind, status, title, ref, parent_id, created_at, ask FROM jobs WHERE ${unseen("'job:' || jobs.id")}`)) {
    const state: ItemState = j.status === 'working' ? 'working' : j.status === 'watching' ? 'waiting' : j.status === 'waiting_on_you' ? 'needs_you' : j.status === 'stopped' ? 'dropped' : 'done';
    const m = j.ref?.match(/^text:[^:]+:([a-z_]+):/);
    const links = [j.ref && /^(action|errand|task):\d+$/.test(j.ref) ? j.ref : null, j.parent_id ? `job:${j.parent_id}` : null].filter((x): x is string => !!x);
    nodes.set(`job:${j.id}`, { ref: `job:${j.id}`, title: j.title, at: j.created_at, state, owner: j.kind === 'text_loop' ? 'owner' : 'assistant',
      kind: m ? LOOP_KIND[m[1]] ?? 'text' : 'errand', ask: j.ask, jobKind: j.kind, blocked: j.status === 'waiting_on_you', links });
  }
  for (const a of q<{ id: number; tool_name: string; kind: string; status: string; summary: string; proposed_at: string; errand_id: number | null }>(`SELECT id, tool_name, kind, status, summary, proposed_at, errand_id FROM actions WHERE ${unseen("'action:' || actions.id")}`)) {
    const state: ItemState = a.status === 'proposed' ? 'needs_you' : ['held', 'confirmed', 'executing'].includes(a.status) ? 'working' : a.status === 'cancelled' ? 'dropped' : 'done';
    nodes.set(`action:${a.id}`, { ref: `action:${a.id}`, title: a.summary.replace(/^\p{Extended_Pictographic}️?\s*/u, ''), at: a.proposed_at, state, owner: 'assistant',
      kind: a.kind === 'booking' || a.tool_name === 'web_booking' ? 'booking' : 'errand', blocked: a.status === 'proposed', links: a.errand_id ? [`errand:${a.errand_id}`] : [] });
  }
  for (const e of q<{ id: number; action_id: number | null; goal: string; status: string; created_at: string; envelope_json: string }>(`SELECT id, action_id, goal, status, created_at, envelope_json FROM errands WHERE ${unseen("'errand:' || errands.id")}`)) {
    if (silent(e.envelope_json)) continue;
    const state: ItemState = e.status === 'active' ? 'working' : e.status === 'waiting' ? 'needs_you' : e.status === 'cancelled' ? 'dropped' : 'done';
    nodes.set(`errand:${e.id}`, { ref: `errand:${e.id}`, title: e.goal.charAt(0).toUpperCase() + e.goal.slice(1), at: e.created_at, state, owner: 'assistant', kind: 'call', blocked: e.status === 'waiting', links: e.action_id ? [`action:${e.action_id}`] : [] });
  }
  for (const l of q<{ id: number; subject: string; status: string; created_at: string; task_id: number | null }>(`SELECT id, subject, status, created_at, task_id FROM email_open_loops WHERE ${unseen("'email_open_loops:' || email_open_loops.id")}`)) {
    const open = ['open', 'drafted'].includes(l.status);
    nodes.set(`email_open_loops:${l.id}`, { ref: `email_open_loops:${l.id}`, title: l.subject, at: l.created_at, state: open ? 'needs_you' : 'done', owner: 'owner', kind: 'email', blocked: open, links: l.task_id ? [`task:${l.task_id}`] : [] });
  }
  // Rows that point AT a new row (a job whose ref is this action) are in the map already when they're new; links from
  // a new row to an old one resolve to the old one's item below.
  return nodes;
}

export interface MirrorResult { rows: number; created: number; evidence: number; split: number; changed: number }

let running = false;
/** One pass. Returns what it did (all zeros on a rerun). */
export function mirrorPass(o: { log?: (s: string) => void; dry?: boolean } = {}): MirrorResult {
  const out: MirrorResult = { rows: 0, created: 0, evidence: 0, split: 0, changed: 0 };
  if (running) return out;
  running = true;
  try {
    ensureItems();
    const nodes = load();
    for (const [ref, n] of nodes) if (notAnItem(n)) nodes.delete(ref);
    out.rows = nodes.size;
    if (o.dry) return out;
    // Union-find over the new rows, by their exact links.
    const parent = new Map<Ref, Ref>();
    const find = (r: Ref): Ref => { let p = parent.get(r) ?? r; if (p !== r) { p = find(p); parent.set(r, p); } return p; };
    const union = (a: Ref, b: Ref) => { const [x, y] = [find(a), find(b)]; if (x !== y) parent.set(y, x); };
    const home = new Map<Ref, string>(); // a new row → the existing item it links to
    for (const n of nodes.values()) for (const l of n.links) {
      if (nodes.has(l)) union(l, n.ref);
      else { const it = itemForRef(l); if (it) home.set(n.ref, it.id); }
    }
    const groups = new Map<Ref, Node[]>();
    for (const n of nodes.values()) { const r = find(n.ref); groups.set(r, [...(groups.get(r) ?? []), n]); }
    const apply = (c: Parameters<typeof applyCommand>[0]) => { const r = applyCommand(c); if (r.changed) out.changed++; return r; };
    for (const members of groups.values()) {
      members.sort((a, b) => sqlMs(a.at) - sqlMs(b.at));
      // An existing item this group belongs to: open rows join an open item; closed rows always join (history).
      const homeId = members.map((m) => home.get(m.ref)).find(Boolean);
      const homeItem = homeId ? db.prepare('SELECT id, state FROM items WHERE id = ?').get(homeId) as { id: string; state: ItemState } | undefined : undefined;
      let rest = members;
      if (homeItem) {
        const joins = members.filter((m) => isOpenState(homeItem.state) || !isOpenState(m.state));
        for (const m of joins) if (apply({ type: 'add_evidence', item: homeItem.id, ref: m.ref, role: isOpenState(m.state) ? 'update' : 'closure', by: 'rule', reason: `linked to ${m.links.join(', ')}`, source: 'mirror', sourceKey: `evidence:${homeItem.id}:${m.ref}` }).changed) out.evidence++;
        rest = members.filter((m) => !joins.includes(m));
        out.split += rest.length;
      }
      if (!rest.length) continue;
      makeItem(rest, apply, out);
    }
    if (out.changed) o.log?.(`[items] mirror: ${out.rows} rows, ${out.created} new items, ${out.evidence} joined, ${out.split} split`);
    return out;
  } finally { running = false; }
}

function makeItem(members: Node[], apply: (c: Parameters<typeof applyCommand>[0]) => { changed: boolean; item?: string }, out: MirrorResult): void {
  // The root: a task if there is one (the owner's words), else the earliest row.
  const root = members.find((m) => m.ref.startsWith('task:')) ?? members[0];
  const key = `legacy:${root.ref}`;
  let state = bestState(members.map((m) => m.state));
  // Nothing can be working on what has since stopped to ask the owner.
  if (state === 'working' && members.some((m) => m.blocked && m.state === 'needs_you' && sqlMs(m.at) >= Math.max(...members.filter((x) => x.state === 'working').map((x) => sqlMs(x.at))))) state = 'needs_you';
  const blockedOn = members.filter((m) => m.blocked && m.ask).map((m) => m.ask!).at(-1);
  const actionKind: ActionKind | null = members.some((m) => m.blocked && m.ref.startsWith('action:')) ? 'approve'
    : ['reply_owed', 'email'].includes(root.kind) ? 'answer'
      : state === 'needs_you' && blockedOn ? (() => { const k = actionKindOf(blockedOn); return k === 'fyi' ? 'answer' : k; })() : null;
  const made = apply({ type: 'create', key, kind: root.kind, title: root.title.replace(/\s+/g, ' ').trim(), state, owner: root.owner, dueAt: root.due ?? null, legacyRef: root.ref,
    origin: root.ref, actionKind, by: 'rule', reason: `from ${root.ref}`, source: 'mirror', sourceKey: `create:${key}`, at: iso(root.at) });
  if (made.changed) out.created++;
  const item = itemByKey(key);
  if (!item) return;
  for (const m of members) if (m !== root) {
    if (apply({ type: 'add_evidence', item: item.id, ref: m.ref, role: isOpenState(m.state) ? 'update' : 'closure', by: 'rule', reason: `from ${m.ref}`, source: 'mirror', sourceKey: `evidence:${key}:${m.ref}` }).changed) out.evidence++;
  }
  if (isOpenState(state)) apply({ type: 'add_duty', item: item.id, kind: 'primary', label: item.title.slice(0, 120), slots: { proof: proofFor(root) }, by: 'rule', reason: 'every open item has a primary duty', source: 'mirror', sourceKey: `duty:${key}` });
  // A new row from a source the owner said to stop (src/items/clear.ts): its item closes at once, logged, never silently.
  if (made.changed && isOpenState(state)) blockIfStopped(item.id);
}

/** The mirror's counts for `npm run items:mirror`: rows waiting, items by state. */
export function mirrorCounts(): { waiting: number; items: Record<string, number> } {
  ensureItems();
  const waiting = [...load().values()].filter((n) => !notAnItem(n)).length;
  const items: Record<string, number> = {};
  for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM items GROUP BY state').all() as Array<{ state: string; n: number }>) items[r.state] = r.n;
  return { waiting, items };
}

/** The first full pass on this install is logged once (the migration). */
export function firstPassDone(): boolean { return getMemory('items', 'first-pass') != null; }
export function markFirstPass(r: MirrorResult): void { setMemory('items', 'first-pass', JSON.stringify({ at: new Date().toISOString(), ...r })); }
