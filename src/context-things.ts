// What a message is about, and how that thing is done. Name the projects and businesses it's about
// (src/entities.ts), show each one's card (stage, next step, what's filed under it, who's involved, its
// playbooks), and when the message asks for something a playbook covers, the playbook itself (src/playbooks.ts).
//
// Only the owner's own chat with the assistant reads this (the caller checks isOwnerOwnChat), like the pages.

import { homedir } from 'node:os';
import { describe, factsFor, findEntities, neighbors, type Entity } from './entities.js';
import { howLines, pickPlaybook, renderPlaybook } from './playbooks.js';

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const tilde = (p: string) => { const h = homedir(); return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };

/** A project or business as one short card. */
export function projectCard(e: Entity, maxChars = 1400): { text: string; factIds: number[] } {
  const parts = [`${e.name} (${e.kind}${e.status ? `, ${e.status}` : ''}${e.folder ? `, folder ${tilde(e.folder)}` : ''})`];
  if (e.note) parts.push(`Next step (projects file): ${clip(e.note, 400)}`);
  const people = neighbors(e.id).filter((n) => n.entity.kind === 'person').slice(0, 6).map((n) => n.entity.name);
  if (people.length) parts.push(`People: ${people.join(', ')}`);
  const how = howLines(e.id, 6);
  if (how.length) parts.push(`How we do it:\n${how.map((h) => `- ${h.t} [${h.src[0]}]`).join('\n')}`);
  const facts = factsFor(e.id, 12);
  const ids: number[] = [];
  const lines: string[] = [];
  for (const f of facts) {
    const l = `- ${f.created_at.slice(0, 10)} ${f.predicate.replace(/_/g, ' ')}: ${clip(f.object, 160)} [fact:${f.id}]`;
    if (parts.join('\n').length + lines.join('\n').length + l.length > maxChars) break;
    lines.push(l);
    ids.push(f.id);
  }
  if (lines.length) parts.push(`Known:\n${lines.join('\n')}`);
  return { text: parts.join('\n'), factIds: ids };
}

export interface ThingsContext { cards: Array<{ text: string; factIds: number[] }>; playbook: string | null; things: string[] }

/** The projects a message is about (up to 2) and the playbook it needs, if any. */
export function thingsFor(text: string): ThingsContext {
  const found = findEntities(text, { kinds: ['project', 'business', 'area', 'person'] });
  const projects = found.filter((f) => f.kind === 'project' || f.kind === 'business').slice(0, 2);
  const pb = pickPlaybook(text, found.filter((f) => f.kind !== 'person').map((f) => f.id));
  return {
    cards: projects.map((p) => projectCard(p)),
    playbook: pb ? renderPlaybook(pb) : null,
    things: found.filter((f) => f.kind !== 'person').map((f) => describe(f.id)).filter(Boolean),
  };
}
