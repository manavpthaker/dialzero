// One identity per person: fill the identity tables, see who might be the same person, merge (undoably), undo.
//   npm run people:identity                       dry run: seed + proposals inside a rolled-back transaction (counts are real)
//   npm run people:identity -- --apply            back up the database, then seed, merge what is certain, ask about the rest
//   npm run people:identity -- --merges           the merges in force (with their undo ids)
//   npm run people:identity -- --undo <id>        undo one merge (ids from --merges; a comma list undoes several)
//   npm run people:identity -- --asks             the questions waiting on you
// Nothing here calls a model. Contact rows are never changed or deleted; a merge is a logged event.
import 'dotenv/config';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const { default: db } = await import('../src/db.js');
const I = await import('../src/people/identity.js');
I.ensureIdentity();

if (args.includes('--merges')) {
  for (const m of I.listMerges(100)) console.log(`${m.id}  ${m.merged} → ${m.kept}  (${m.by}, ${m.at.slice(0, 10)}): ${m.reason}`);
  process.exit(0);
}
if (args.includes('--undo')) {
  const id = args[args.indexOf('--undo') + 1];
  if (!id) { console.error('usage: --undo <merge id>'); process.exit(1); }
  I.undoMerge(id);
  console.log(`Undone: ${id}`);
  process.exit(0);
}
if (args.includes('--asks')) {
  for (const a of I.openAsks(100)) console.log(`#${a.id} [${a.kind}] ${a.question}`);
  process.exit(0);
}

const apply = args.includes('--apply');
if (apply) {
  const dir = join(process.cwd(), 'backups');
  mkdirSync(dir, { recursive: true });
  const backup = join(dir, `assistant-before-people-identity-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.db`);
  await (db as unknown as { backup: (p: string) => Promise<unknown> }).backup(backup);
  console.log(`Backed up to ${backup}`);
}
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
db.exec('BEGIN');
try {
  const seeded = I.seedIdentity();
  const proposals = I.proposeMerges();
  const applied = I.applyProposals();
  const out = {
    dryRun: !apply, seeded, applied,
    totals: { identifiers: count('person_identifiers'), aliases: count('person_aliases'), edges: count('person_edges'), merges: count('merge_events'), questions: count('identity_asks') },
    certain: proposals.filter((p) => p.auto).slice(0, 15).map((p) => `${p.from.map(I.personName).join(', ')} → ${I.personName(p.keep)}: ${p.why}`),
    questions: I.openAsks(15).map((a) => a.question),
  };
  db.exec(apply ? 'COMMIT' : 'ROLLBACK');
  console.log(JSON.stringify(out, null, 2));
  if (!apply) console.log('\nNothing changed. Add --apply to save (a backup is made first).');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}
process.exit(0);
