// npm run health → the daily checks (src/capability-health.ts): the newest result of each, what's red, and whether
// the last 3 days were all green.
//   npm run health -- --run                 run the quick checks now (AI accounts, email coming in)
//   npm run health -- --excuse 42 "why"     the owner's OK that red row 42 was a flaw in the check, not the assistant
import 'dotenv/config';
import * as h from '../src/capability-health.js';
import db from '../src/db.js';

const args = process.argv.slice(2);
const ex = args.indexOf('--excuse');
if (ex >= 0) {
  const id = Number(args[ex + 1]);
  const why = args.slice(ex + 2).join(' ').trim();
  if (!Number.isInteger(id) || !why) { console.log('Usage: npm run health -- --excuse <id> "why it was a flaw in the check"'); process.exit(1); }
  console.log(h.excuse(id, why, 'owner') ? `Excused #${id}: ${why}` : `Nothing excused: #${id} isn't an unexcused red row.`);
  process.exit(0);
}
if (args.includes('--run')) await h.quickChecks();

const latest = h.latest();
if (!latest.length) console.log('No checks recorded yet (they run with the morning check-in and the morning check).');
for (const c of latest) console.log(`${c.ok ? 'ok  ' : 'RED '} ${h.checkWords(c.check).padEnd(46)} ${c.at}${c.detail ? `  ${c.detail}` : ''}`);
const red = h.redLines();
if (red.length) { console.log('\nNot working right now:'); for (const l of red) console.log(`  - ${l}`); }
const reds = db.prepare(`SELECT id, "check" AS c, at, detail FROM capability_health WHERE ok = 0 AND excused IS NULL AND at >= datetime('now', '-3 days') ORDER BY id DESC LIMIT 10`).all() as Array<{ id: number; c: string; at: string; detail: string }>;
if (reds.length) { console.log('\nRed rows (last 3 days; excuse one with --excuse <id> "why"):'); for (const r of reds) console.log(`  #${r.id} ${r.c} ${r.at}  ${r.detail}`); }
const g = h.greenDaysReport(3);
console.log(`\nGreen 3 days running: ${g.green ? 'yes' : 'no'} (checks that apply here: ${h.expectedChecks().join(', ') || 'none'})`);
for (const e of g.excused) console.log(`  excused #${e.id} ${e.check} ${e.at}: ${e.why} (OK'd by the ${e.okBy})`);
process.exit(0);
