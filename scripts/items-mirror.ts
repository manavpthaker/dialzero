// The one list's mirror by hand: old rows (tasks, jobs, proposals, calls, email loops) that aren't items yet.
//   npm run items:mirror            dry: how many rows are waiting, and the items by state now
//   npm run items:mirror -- --apply make them (the same pass the assistant runs every minute), with before/after
import 'dotenv/config';

const { mirrorCounts, mirrorPass } = await import('../src/items/mirror.js');
const { agreementPass } = await import('../src/items/close.js');
const apply = process.argv.includes('--apply');
const fmt = (c: Record<string, number>) => Object.entries(c).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
const before = mirrorCounts();
console.log(`Before: ${before.waiting} old rows not on the list yet; items: ${fmt(before.items)}`);
if (!apply) { console.log('Dry run. Add --apply to make them.'); process.exit(0); }
const r = mirrorPass();
const a = agreementPass();
const after = mirrorCounts();
console.log(`Made ${r.created} items (${r.evidence} rows joined one, ${r.split} kept apart); agreement fixed ${a.closedItems + a.closedRows}.`);
console.log(`After: ${after.waiting} old rows not on the list; items: ${fmt(after.items)}`);
process.exit(0);
