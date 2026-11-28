// People linking: link what's already stored to people, once. Exact identifiers only, never the owner, never a
// business. Dry by default: every step runs inside a transaction that is rolled back, so the before/after counts are
// real and nothing is written.
//   dry run (default):  npm run people:link -- [--businesses] [--episodes]
//   real:               npm run people:link -- --apply --backup <a backup under an hour old> [steps]
//   take the rule's business marks back:  npm run people:link -- --apply --backup <file> --undo-businesses
// No step named: both, in order (businesses, episodes). Output is JSON.
import 'dotenv/config';
import { existsSync, statSync } from 'node:fs';
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const backup = args.includes('--backup') ? args[args.indexOf('--backup') + 1] : undefined;
if (apply && (!backup || !existsSync(backup) || Date.now() - statSync(backup).mtimeMs > 3_600_000)) {
  console.error('--apply needs --backup <file> made in the last hour (e.g. sqlite3 assistant.db ".backup backups/before-link.db")'); process.exit(1);
}
const STEPS = ['businesses', 'episodes'] as const;
const picked = STEPS.filter((s) => args.includes(`--${s}`));
const steps = picked.length ? picked : [...STEPS];
const undo = args.includes('--undo-businesses');

const { default: db } = await import('../src/db.js');
const P = await import('../src/people/link-pass.js');
const B = await import('../src/people/business.js');

const out: Record<string, unknown> = { dryRun: !apply };
db.exec('BEGIN');
try {
  if (undo) out.undo_businesses = B.unmarkBusinesses();
  else for (const s of steps) {
    const t0 = Date.now();
    // Each step reads what the one before wrote, in the dry run too.
    const r = s === 'businesses' ? P.stepBusinesses({ apply: true }) : P.stepEpisodes({ apply: true });
    out[s] = { ...r, ms: Date.now() - t0 };
  }
  db.exec(apply ? 'COMMIT' : 'ROLLBACK');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}
console.log(JSON.stringify(out, null, 2));
process.exit(0);
