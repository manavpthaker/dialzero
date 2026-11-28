// Playbooks: each project's how-to files and the owner's own, picked for the request that needs one, and shown
// only in the owner's own chat. Made-up businesses and folders only.
//   npm run test:playbooks
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'assistant-playbooks-'));
process.env.ASSISTANT_DB_PATH = join(root, 'isolated.db');
const ctx = join(root, 'context');
process.env.ASSISTANT_CONTEXT_ROOT = ctx;
const put = (p: string, s: string) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s); };
put(join(root, 'profile.json'), JSON.stringify({
  botName: 'Assistant', householdName: 'Test House',
  owner: { id: 'owner', name: 'Robin', fullName: 'Robin Park', tone: 'direct', role: 'admin', allowedGroups: ['admin', 'family'] },
  members: [{ id: 'dana', name: 'Dana', tone: 'warm', role: 'member', allowedGroups: ['family', 'admin'] }],
  people: [],
}));
process.env.ASSISTANT_PROFILE_PATH = join(root, 'profile.json');

const bakery = join(root, 'projects', 'example-bakery');
const shop = join(root, 'projects', 'corner-shop');
put(join(ctx, 'shared', 'projects.md'), `## Businesses & client work

| Project | Folder | Stage | Next step |
|---|---|---|---|
| Example Bakery | ${bakery} | Launched | Test the new price with 30 regulars |
| Corner Shop Site | ${shop} | Building | Shop photos |

## Personal projects

| Project | Playbook | Stage |
|---|---|---|
| Garden plan (the veggie beds) | ${join(root, 'notes', 'planting.md')} | Planning |
`);
put(join(bakery, 'README.md'), '# Example Bakery\n\nBread and cakes for the neighborhood, baked each morning.\n');
put(join(bakery, 'docs', 'sales', 'wholesale-outreach.md'), '# Wholesale Outreach — first notes to cafes\n\nWho to pick, the first note, and when to follow up.\n\n## The first note\nKeep it under 60 words.\n');
put(join(bakery, 'docs', 'pricing', 'price-decision.md'), '# Price — the loaf\n\nWhy $12 and what changes it.\n');
put(join(bakery, 'docs', 'business', 'private', 'supplier-costs.md'), '# Supplier costs\n\nPRIVATE numbers.\n');
put(join(bakery, 'node_modules', 'pkg', 'README.md'), '# Some package\n\nNot a playbook at all, just a dependency readme.\n');
put(join(shop, 'outreach-rubric.md'), '# Corner Shop Outreach Email Rubric\n\nHow every intro to a local shop is scored before it goes.\n\n## Hard gates\n## The opening line\n');
put(join(root, 'notes', 'planting.md'), '# How we plant\n\nRaised beds get compost first, then seedlings after the last frost.\n');
put(join(ctx, 'playbooks', 'cake-orders', 'SKILL.md'), '---\nname: cake-orders\ndescription: Take custom cake orders for Example Bakery: sizes, flavors, pickup times.\n---\n# Cake orders\n');
put(join(ctx, 'playbooks', 'cold-email.md'), '---\nname: cold-email\ndescription: Write cold outbound that gets replies, cold emails and follow-ups.\n---\n# Cold email\n');

await import('../src/db.js');
const ent = await import('../src/entities.js');
const pb = await import('../src/playbooks.js');
const { thingsFor } = await import('../src/context-things.js');
const { loadSystemBlocks } = await import('../src/context-resolver.js');
type Group = Parameters<typeof loadSystemBlocks>[0];
type U = Parameters<typeof loadSystemBlocks>[1];

ent.seedEntities();
const r = pb.refreshPlaybooks();
assert.ok(r.files >= 7, `indexed ${r.files}`);
const eb = ent.getEntity('project:example-bakery')!;
const paths = pb.playbooksFor(eb.id).map((p) => p.path);
assert.ok(paths.some((p) => p.endsWith('wholesale-outreach.md')));
assert.ok(!paths.some((p) => p.includes('/private/')), 'private folders are never indexed');
assert.ok(!paths.some((p) => p.includes('node_modules')), 'dependencies are never indexed');
assert.ok(paths.some((p) => p.endsWith('cake-orders/SKILL.md')), "the owner's how-to is filed under the project it names");
assert.equal(pb.playbooksFor(eb.id)[0]!.kind, 'skill', "the owner's own how-tos first");
assert.ok(pb.playbooksFor(pb.ANY).some((p) => p.path.endsWith('cold-email.md')), 'a how-to that names nothing is offered to any request');

const pick = (q: string) => pb.pickPlaybook(q)?.path.split('/').slice(-2).join('/') ?? null;
assert.equal(pick('draft a wholesale note for Example Bakery'), 'sales/wholesale-outreach.md');
assert.equal(pick('Example Bakery price question'), 'pricing/price-decision.md');
assert.equal(pick('Example Bakery cake order for Saturday'), 'cake-orders/SKILL.md');
assert.equal(pick('Corner Shop Site intro email for a florist'), 'corner-shop/outreach-rubric.md');
assert.equal(pick('when should we start planting the veggie beds'), 'notes/planting.md', "a project's Playbook file is its own how-to");
assert.equal(pick('write a cold email to a florist'), 'playbooks/cold-email.md', 'a how-to that belongs to nothing is offered when its name matches');
assert.equal(pick('what time is pickup'), null, 'an ordinary message brings nothing');
assert.equal(pick('how is Example Bakery going'), null, 'naming a project alone picks no playbook');

// The chat context: the project card and the playbook text.
const t = thingsFor('draft a wholesale note for Example Bakery');
assert.match(t.cards[0]!.text, /^Example Bakery \(business, Launched, folder .*example-bakery\)/);
assert.match(t.cards[0]!.text, /Next step \(projects file\): Test the new price/);
assert.match(t.cards[0]!.text, /How we do it:[\s\S]*Wholesale Outreach/);
assert.match(t.playbook ?? '', /Keep it under 60 words/);
assert.equal(thingsFor('what time is pickup').cards.length, 0);

// Only the owner's own chat gets them.
const group = (key: string, audience?: 'private' | 'shared') => ({ key, name: key, contextPath: `context/${key}`, tools: [], audience }) as unknown as Group;
const owner = { id: 'owner', name: 'Robin', phone: '', role: 'admin', tone: 'direct', allowedGroups: ['admin', 'family'] } as unknown as U;
const partner = { id: 'dana', name: 'Dana', phone: '', role: 'member', tone: 'warm', allowedGroups: ['family', 'admin'] } as unknown as U;
const scheduled = { ...owner, systemAuthored: true } as unknown as U;
const ask = 'draft a wholesale note for Example Bakery';
const own = loadSystemBlocks(group('admin'), owner, ask).dynamic;
assert.match(own, /How the owner does this \(follow it; don't ask them how\)[\s\S]*Keep it under 60 words/);
assert.match(own, /--- Projects \(stage, next step, people, playbooks\) ---\nExample Bakery/);
for (const [g, u, why] of [[group('family', 'shared'), owner, 'a shared chat'], [group('admin'), partner, "someone else's turn"], [group('admin'), scheduled, 'a scheduled run']] as const) {
  assert.doesNotMatch(loadSystemBlocks(g, u, ask).dynamic, /Keep it under 60 words|--- Projects/, `${why} gets no playbook or project card`);
}

// Reseeding drops playbooks whose project went away.
put(join(ctx, 'shared', 'projects.md'), '## Personal projects\n\n| Project | Stage |\n|---|---|\n| Garden plan | Planning |\n');
(await import('../src/db.js')).default.prepare("UPDATE entities SET seen_at = '2000-01-01' WHERE key LIKE 'project:%'").run();
ent.seedEntities();
pb.refreshPlaybooks();
assert.equal(pick('draft a wholesale note for Example Bakery'), null);

console.log('playbooks: all passed');
