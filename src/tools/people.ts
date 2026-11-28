import type { ToolContext, ToolDef } from './index.js';
import { getOwner } from '../config.js';
import {
  upsertPerson,
  findPersonByEmail,
  peopleSearch,
  getPersonById,
  getRecentInteractions,
  addInteraction,
  markPersonSurfaced,
  getStaleContacts,
  getDormantLeads,
  type Person,
  type Interaction,
} from '../db.js';
import { setBusinessMark } from '../people/business.js';
import { byFrecency, noteOpen } from '../frecency.js';
import { companyPage, listCompanies, removeWorksAt, worksAtOf } from '../companies.js';
import { answerAsk, candidatesForName, canonicalPerson, listMerges, mergePeople, NODE_BASE, openAsks, personName, undoMerge } from '../people/identity.js';

function profileLine(p: Person): string {
  const head = `**${p.name}**`;
  const work = [p.role, p.company].filter(Boolean).join(' at ');
  const tags: string[] = [];
  if (work) tags.push(work);
  if (p.relationship) tags.push(p.relationship);
  if (p.linkedin_url) tags.push(p.linkedin_url);
  if (p.last_contact) tags.push(`last contact ${p.last_contact.slice(0, 10)}`);
  return tags.length > 0 ? `${head} — ${tags.join(' · ')}` : head;
}

function interactionLine(i: Interaction): string {
  const when = (i.occurred_at || i.created_at || '').slice(0, 10);
  const channel = i.channel ? `[${i.channel}]` : '';
  const summary = i.summary || '(no summary)';
  return `  · ${when} ${channel} ${summary}`.trim();
}

function resolvePerson(query: string): Person | undefined {
  const q = query.trim();
  if (!q) return undefined;
  if (q.includes('@')) {
    const exact = findPersonByEmail(q);
    if (exact) return exact;
  }
  const hits = peopleByName(q, 1);
  return hits[0];
}

const isOwner = (c?: ToolContext) => { try { return !!c?.userId && c.userId === getOwner().id && !c.systemAuthored; } catch { return false; } };
const NOT_OWNER = 'Only the owner can change who is who in their contacts.';

/** A contact row for a person id (merges followed); a person node has none. */
const contactOf = (id: number): Person | undefined => { const c = canonicalPerson(id); return c < NODE_BASE ? getPersonById(c) : undefined; };
/** People by name: every name and nickname they go by (src/people/identity.ts), then the plain name/company/email search. */
function peopleByName(q: string, limit: number): Person[] {
  const out = new Map<number, Person>();
  try { for (const id of candidatesForName(q)) { const p = contactOf(id); if (p) out.set(p.id, p); } } catch { /* identity tables not ready */ }
  for (const p of peopleSearch(q, limit + 5)) { const k = contactOf(p.id) ?? p; out.set(k.id, k); }
  // The people the owner deals with most and most lately come first (src/frecency.ts); nothing is dropped for it.
  return byFrecency([...out.values()], (p) => p.id).slice(0, limit);
}
/** One person from an id ("#person:12", "12") or a name that points at exactly one. */
function onePerson(ref: string | number): { id: number } | { error: string } {
  const s = String(ref).trim().replace(/^#?person:/, '');
  if (/^\d+$/.test(s)) { const id = Number(s); return contactOf(id) || id >= NODE_BASE ? { id: canonicalPerson(id) } : { error: `No person #${id}.` }; }
  const c = [...new Set(peopleByName(s, 5).map((p) => canonicalPerson(p.id)))];
  if (c.length === 1) return { id: c[0] };
  return { error: c.length ? `"${s}" could be ${c.map((id) => `${personName(id)} (#person:${id})`).join(', ')}. Which one?` : `No person on file named "${s}".` };
}

export const peopleTools: ToolDef[] = [
  {
    definition: {
      name: 'find_person',
      description: 'Look up a person by name, email, or company. Returns their profile plus the last 3 interactions. USE WHEN: user mentions someone by name and you want context — instead of asking them to re-explain who Priya is.',
      input_schema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Name, email, or company name to search' },
          limit: { type: 'number', description: 'Max people to return (default 3)' },
        },
        required: ['query'],
      },
    },
    handler: async (input) => {
      const { query, limit } = input as { query: string; limit?: number };
      const q = query.trim();
      if (!q) return 'Need a name, email, or company to search.';

      let people: Person[] = [];
      if (q.includes('@')) {
        const exact = findPersonByEmail(q);
        if (exact) people = [exact];
      }
      if (people.length === 0) people = peopleByName(q, limit ?? 3);
      if (people.length === 0) return `No people on file matching "${q}".`;
      if (people.length === 1) noteOpen('person', people[0].id);

      return people
        .map((p) => {
          const interactions = getRecentInteractions(p.id, 3);
          const block = interactions.length === 0
            ? '  (no interactions on file)'
            : interactions.map(interactionLine).join('\n');
          const notes = p.notes ? `\n  Notes: ${p.notes}` : '';
          let at = '';
          try { const w = worksAtOf(p.id); if (w.length) at = `\n  Works at (from their email): ${w.map((c) => c.name).join(', ')}`; } catch { /* no companies yet */ }
          return `${profileLine(p)}${notes}${at}\n${block}`;
        })
        .join('\n\n');
    },
  },
  {
    definition: {
      name: 'note_about_person',
      description: 'Save or update a person record — their company, role, LinkedIn, relationship, or free-text notes. USE WHEN: user shares something durable about someone (job change, you owe them a follow-up, etc.). Identifies the person by email if given, otherwise creates/finds by name.',
      input_schema: {
        type: 'object' as const,
        properties: {
          name: { type: 'string', description: 'Person\'s name (required if no email is provided)' },
          email: { type: 'string', description: 'Email address — used to identify or link the person' },
          company: { type: 'string', description: 'Where they work' },
          role: { type: 'string', description: 'Their role / title' },
          linkedin_url: { type: 'string', description: 'LinkedIn profile URL' },
          relationship: { type: 'string', description: 'How you know them', enum: ['recruiter', 'colleague', 'friend', 'family', 'investor', 'lead', 'other'] },
          notes: { type: 'string', description: 'Free-text notes. Overwrites prior notes.' },
        },
        required: [],
      },
    },
    handler: async (input) => {
      const f = input as {
        name?: string; email?: string; company?: string; role?: string;
        linkedin_url?: string; relationship?: string; notes?: string;
      };
      if (!f.name && !f.email) return 'Need at least a name or email to save a person.';

      const id = upsertPerson({
        name: f.name,
        emails: f.email ? [f.email] : [],
        company: f.company,
        role: f.role,
        linkedin_url: f.linkedin_url,
        relationship: f.relationship,
        notes: f.notes,
      });
      const p = getPersonById(id);
      return p ? `Saved person #${id}: ${profileLine(p)}` : `Saved person #${id}`;
    },
  },
  {
    definition: {
      name: 'recent_interactions',
      description: 'List recent interactions with a specific person (emails, calendar events, etc.), sorted newest first.',
      input_schema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Person\'s name or email' },
          limit: { type: 'number', description: 'Max interactions to return (default 5)' },
        },
        required: ['query'],
      },
    },
    handler: async (input) => {
      const { query, limit } = input as { query: string; limit?: number };
      const person = resolvePerson(query);
      if (!person) return `No person on file matching "${query}".`;
      const interactions = getRecentInteractions(person.id, limit ?? 5);
      if (interactions.length === 0) return `${person.name}: no interactions on file.`;
      return [`Recent interactions with ${person.name}:`, ...interactions.map(interactionLine)].join('\n');
    },
  },
  {
    definition: {
      name: 'log_interaction',
      description: 'Record an interaction with a known person — bumps their last_contact and appends to the interactions log. USE WHEN: the user replies "reached out #person:N" or "messaged #person:N" to a brain-pulse DM, or you confirm a back-and-forth happened. The person_id comes from #person:N namespacing or from a prior find_person lookup.',
      input_schema: {
        type: 'object' as const,
        properties: {
          person_id: { type: 'number', description: 'Canonical person id (the N in #person:N).' },
          summary: { type: 'string', description: 'Short description of what happened (e.g. "sent intro email", "reached out on LinkedIn").' },
          channel: { type: 'string', description: 'Communication channel — e.g. "email", "linkedin", "imessage", "calendar". Optional.' },
        },
        required: ['person_id', 'summary'],
      },
    },
    handler: async (input) => {
      const { person_id, summary, channel } = input as { person_id: number; summary: string; channel?: string };
      const person = getPersonById(person_id);
      if (!person) return `No person on file with id ${person_id}.`;
      addInteraction({
        person_id,
        summary,
        channel: channel ?? 'manual',
        occurred_at: new Date().toISOString(),
      });
      // Also reset the brain-pulse dedup window so we don't immediately re-nag.
      markPersonSurfaced(person_id);
      return `Logged interaction with ${person.name} (#person:${person_id}).`;
    },
  },
  {
    definition: {
      name: 'who_to_reach_out_to',
      description: 'Surface people the user should reconnect with — contacts gone quiet (interacted before, now cold) plus dormant leads (prospects with no recent contact). USE WHEN: the user asks "who do I need to reach out to", "who have I been neglecting", "go through my contacts", or wants relationship maintenance suggestions. Returns names with how long since last contact so you can prioritize.',
      input_schema: {
        type: 'object' as const,
        properties: {
          days: { type: 'number', description: 'How many days of silence counts as "cold" for prior contacts (default 30).' },
          limit: { type: 'number', description: 'Max people to return (default 15).' },
        },
      },
    },
    handler: async (input) => {
      const { days, limit } = input as { days?: number; limit?: number };
      const cap = limit ?? 15;
      const stale = getStaleContacts(days ?? 30, cap);
      const leads = getDormantLeads(60, cap);
      // Merge, de-dup by id, keep leads that aren't already in the stale list.
      const seen = new Set(stale.map((p) => p.id));
      const dormantLeads = leads.filter((p) => !seen.has(p.id));
      if (stale.length === 0 && dormantLeads.length === 0) {
        return 'No one is overdue right now — your contacts are reasonably warm, or there isn\'t enough interaction history yet to tell.';
      }
      const out: string[] = [];
      if (stale.length > 0) {
        out.push('**Gone quiet (talked before, now cold):**');
        out.push(...stale.map((p) => `• ${profileLine(p)} (#person:${p.id})`));
      }
      if (dormantLeads.length > 0) {
        if (out.length) out.push('');
        out.push('**Dormant leads (prospects to warm up):**');
        out.push(...dormantLeads.map((p) => `• ${profileLine(p)} (#person:${p.id})`));
      }
      return out.join('\n');
    },
  },
  {
    definition: {
      name: 'same_person',
      description: 'The owner says two or more contacts are one person ("Sam and Sam Lee are the same", "that number is Alex too"). Merges them into one identity; the contact records stay as they are, and the merge can be undone. Owner only. USE WHEN: the owner tells you two records are the same person, or answers yes to one of your people questions. Never on your own guess.',
      input_schema: {
        type: 'object' as const,
        properties: {
          keep: { type: 'string', description: 'The person to keep: a name or #person:N.' },
          same_as: { type: 'array', items: { type: 'string' }, description: 'The other record(s) that are this same person: names or #person:N.' },
        },
        required: ['keep', 'same_as'],
      },
    },
    handler: async (input, ctx) => {
      if (!isOwner(ctx)) return NOT_OWNER;
      const { keep, same_as } = input as { keep: string; same_as: string[] };
      const k = onePerson(keep);
      if ('error' in k) return k.error;
      const from: number[] = [];
      for (const r of same_as ?? []) { const x = onePerson(r); if ('error' in x) return x.error; if (x.id !== k.id) from.push(x.id); }
      if (!from.length) return 'Those are already one person.';
      const id = mergePeople(k.id, from, { by: 'owner', reason: `the owner said ${from.map(personName).join(', ')} ${from.length === 1 ? 'is' : 'are'} ${personName(k.id)}` });
      return `Done: ${from.map(personName).join(', ')} now count as ${personName(k.id)}. Undo id ${id} (undo_same_person).`;
    },
  },
  {
    definition: {
      name: 'undo_same_person',
      description: 'Undo a merge of two people (from same_person or the merge rules), or list the merges in force when no id is given. Owner only. USE WHEN: the owner says two people you joined are different ("Sam Lee isn\'t Sam"), or asks what you merged.',
      input_schema: {
        type: 'object' as const,
        properties: { merge_id: { type: 'string', description: 'The undo id. Leave out to list recent merges.' } },
      },
    },
    handler: async (input, ctx) => {
      if (!isOwner(ctx)) return NOT_OWNER;
      const { merge_id } = input as { merge_id?: string };
      if (!merge_id?.trim()) {
        const ms = listMerges(15);
        return ms.length ? ms.map((m) => `${m.merged} → ${m.kept} (${m.by === 'owner' ? 'you said so' : 'a rule'}, ${m.at.slice(0, 10)}), undo id ${m.id}`).join('\n') : 'No merges.';
      }
      try { undoMerge(merge_id.trim()); return 'Undone: they are two people again.'; } catch (err) { return err instanceof Error ? err.message : String(err); }
    },
  },
  {
    definition: {
      name: 'people_questions',
      description: 'The questions the people rules could not settle on their own ("Is Sam the same person as Sam Lee?", "Who is the Alex who sent $40 by Zelle?"), or the owner\'s answer to one. A yes on a "same person" question merges them (undoable). Owner only. USE WHEN: the owner asks what you are unsure about in their contacts, or answers one of these questions.',
      input_schema: {
        type: 'object' as const,
        properties: {
          answer_id: { type: 'number', description: 'The question number being answered. Leave out to list open questions.' },
          yes: { type: 'boolean', description: 'The owner\'s answer.' },
          note: { type: 'string', description: 'Anything else the owner said (e.g. who it really is).' },
        },
      },
    },
    handler: async (input, ctx) => {
      if (!isOwner(ctx)) return NOT_OWNER;
      const { answer_id, yes, note } = input as { answer_id?: number; yes?: boolean; note?: string };
      if (answer_id == null) {
        const qs = openAsks(8);
        return qs.length ? qs.map((q) => `#${q.id} ${q.question}`).join('\n') : 'No open questions about people.';
      }
      if (typeof yes !== 'boolean') return 'Need yes or no.';
      return answerAsk(answer_id, yes, note ?? '');
    },
  },
  {
    definition: {
      name: 'mark_business',
      description: 'The owner says a contact is a business (a store, a bank, a lab) or a person after all. Businesses are left out of who the owner talks to and never counted as a person. The owner\'s answer wins over the rule both ways. Owner only.',
      input_schema: {
        type: 'object' as const,
        properties: {
          person: { type: 'string', description: 'The contact: a name or #person:N.' },
          business: { type: 'boolean', description: 'true = a business; false = a person.' },
        },
        required: ['person', 'business'],
      },
    },
    handler: async (input, ctx) => {
      if (!isOwner(ctx)) return NOT_OWNER;
      const { person, business } = input as { person: string; business: boolean };
      const p = onePerson(person);
      if ('error' in p) return p.error;
      setBusinessMark(p.id, !!business);
      return `${personName(p.id)} is ${business ? 'a business' : 'a person'} from now on.`;
    },
  },
  {
    definition: {
      name: 'company_info',
      description: 'The companies the owner deals with, filed from the email domains of people they wrote to (only with COMPANIES_ENABLED). With a name: that company and who works there. Without: the list, newest email first. USE WHEN: the owner asks who they know at a company, or which companies they deal with.',
      input_schema: {
        type: 'object' as const,
        properties: { company: { type: 'string', description: 'A company name or domain. Leave out for the list.' } },
      },
    },
    handler: async (input) => {
      const { company } = input as { company?: string };
      const rows = listCompanies(company ?? '');
      if (!rows.length) return company ? `No company on file matching "${company}".` : 'No companies on file yet.';
      if (company && rows.length <= 2) {
        return rows.map((r) => {
          const page = companyPage(r.id);
          const who = page?.people.length ? page.people.map((p) => `${p.name} (#person:${p.id})`).join(', ') : 'nobody on file';
          return `${r.name} (${r.domain}): ${r.line}. People: ${who}.`;
        }).join('\n');
      }
      return rows.slice(0, 25).map((r) => `• ${r.name} (${r.domain}): ${r.line}`).join('\n');
    },
  },
  {
    definition: {
      name: 'not_at_company',
      description: 'The owner says someone does not work at a company the assistant filed them under. Takes them off it for good (the nightly rule never puts them back). Owner only.',
      input_schema: {
        type: 'object' as const,
        properties: {
          person: { type: 'string', description: 'A name or #person:N.' },
          company: { type: 'string', description: 'The company name or domain.' },
        },
        required: ['person', 'company'],
      },
    },
    handler: async (input, ctx) => {
      if (!isOwner(ctx)) return NOT_OWNER;
      const { person, company } = input as { person: string; company: string };
      const p = onePerson(person);
      if ('error' in p) return p.error;
      const co = worksAtOf(p.id).filter((c) => c.name.toLowerCase().includes(company.trim().toLowerCase()) || listCompanies(company).some((r) => r.id === c.id));
      if (co.length !== 1) return co.length ? `${personName(p.id)} is filed under ${co.map((c) => c.name).join(' and ')}. Which one?` : `${personName(p.id)} isn't filed under "${company}".`;
      removeWorksAt(p.id, co[0].id);
      return `Took ${personName(p.id)} off ${co[0].name}; it won't come back.`;
    },
  },
];
