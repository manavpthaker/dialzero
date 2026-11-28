// The Omi history backfill: facts only, dated when said, no tasks, no repeats; every week of history listed.
//   npm run test:omi-backfill
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-omi-backfill-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
process.env.OMI_MCP_KEY = ''; // never the real Omi REST read
process.env.OMI_SYNC_LOG = join(tempRoot, 'omi-sync.log');
writeFileSync(join(tempRoot, 'profile.json'), JSON.stringify({
  owner: { id: 'owner', name: 'Robin', fullName: 'Robin Park', tone: 'direct', role: 'admin', allowedGroups: ['admin'] },
  people: [{ name: 'Dana', fullName: 'Dana Ellis', relationship: 'partner' }, { name: 'Kit', relationship: 'son', aliases: ['Kip'] }],
}));
process.env.ASSISTANT_PROFILE_PATH = join(tempRoot, 'profile.json');

const db = await import('../src/db.js');
const omi = await import('../src/omi-sync.js');
const raw = db.default as unknown as { prepare: (s: string) => { get: (...a: unknown[]) => { c: number } } };
const NOW = Date.parse('2026-11-09T22:00:00Z');
const id = 'aaaaaaaa-0000-4000-8000-000000000001';
const card = { id, title: 'Talk', when: '2026-10-20T14:00:00.000Z', discarded: false } as const;
omi.setOmiDeps({ now: () => NOW, rest: async () => null });
let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };

await check('history makes no tasks, keeps what is true, drops a plan that has run its course, never repeats a promise', async () => {
  const w = omi.writeBack({
    commitments: [{ counterpart: 'Jordan Example', text: 'send Jordan the housing packet' }],
    todos: [{ title: 'Old to-do from October', who: 'owner' }],
    current: [{ about: 'Dr. Example', kind: 'role', text: 'Dr. Example is the family dentist.' }, { about: 'Trip', kind: 'plan', text: 'A trip was planned for the fall that is long over.', until: '2026-10-30' }],
    decisions: [{ subject: 'School', text: 'Chose the north campus for Kit', chose: 'north campus' }],
  }, card, { history: true });
  assert.equal(w.tasks, 0, 'history makes no tasks');
  assert.equal(raw.prepare("SELECT count(*) c FROM tasks WHERE title LIKE 'Old to-do%'").get().c, 0);
  assert.equal(raw.prepare("SELECT count(*) c FROM facts WHERE fact_type = 'current' AND object LIKE 'Dr. Example%'").get().c, 1, 'what is true is kept');
  assert.equal(raw.prepare("SELECT count(*) c FROM facts WHERE object LIKE 'A trip was planned%'").get().c, 0, 'a plan that has run its course is not');
  const again = omi.writeBack({ commitments: [{ counterpart: 'Jordan Example', text: 'send Jordan the housing packet' }] }, card, { history: true });
  assert.equal(again.facts, 0, 'a promise it already has is not repeated');
});

await check('every week of history is listed and saved, not just the first; a dry run reads nothing', async () => {
  const weeks: string[] = [];
  omi.setOmiDeps({ now: () => NOW, rest: async () => null, call: async (tool: string, args: Record<string, unknown>) => {
    if (tool !== 'get_conversations') throw new Error(`a dry run read ${tool}`);
    weeks.push(String(args.start_date));
    return JSON.stringify({ conversations: [{ id: `bbbbbbbb-0000-4000-8000-${String(weeks.length).padStart(12, '0')}`, created_at: `${args.start_date}T14:00:00Z`, structured: { title: 'x' } }] });
  } });
  const listed = await omi.backfillHistory({ dryRun: true, since: '2026-09-01' });
  assert.ok(weeks.length >= 9, `listed ${weeks.length} weeks`);
  assert.ok(listed.cards >= 9 && listed.read === 0, `kept ${listed.cards} cards`);
  weeks.length = 0;
  await omi.backfillHistory({ dryRun: true });
  assert.ok(weeks.length <= 1, 'a rerun carries on from the saved list');
});
console.log(`\n${passed} passed`);
process.exit(0);
