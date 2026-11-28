import 'dotenv/config';
// The first full build of the person and area pages (src/context-pages-build.ts).
//   npm run pages:build -- --dry-run                  free: what would be built and what it would cost; saves nothing
//   npm run pages:build -- --dry-run --model --limit 3   calls the model on 3 pages and prints them; saves nothing
//   npm run pages:build                               the full build, up to $5 (--max-usd to change)
//   --limit N   at most N changed pages      --only person:12   one page

const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const has = (name: string) => process.argv.includes(name);

const { buildPages } = await import('../src/context-pages-build.js');
const { renderPage } = await import('../src/context-pages.js');

const dryRun = has('--dry-run');
const limit = arg('--limit') ? Number(arg('--limit')) : undefined;
const maxUsd = arg('--max-usd') ? Number(arg('--max-usd')) : undefined;
const r = await buildPages({ mode: 'full', dryRun, callModel: has('--model'), limit, maxUsd, only: arg('--only') });

console.log(`${dryRun ? 'DRY RUN, nothing saved. ' : ''}${r.pages} pages (${r.people} people, ${r.areas} areas)`);
console.log(`changed ${r.changed}, unchanged ${r.unchanged}, built without the model ${r.withoutModel}, model calls ${r.modelCalls}, partial ${r.partial}, failed ${r.failed}`);
console.log(`estimated $${r.estimatedUsd}, spent $${r.spentUsd}, cap $${r.capUsd}${r.stoppedOnBudget ? '. Budget reached: run again to finish.' : ''}`);
if (dryRun && has('--model')) for (const p of r.built) console.log(`\n=== ${p.key} ===\n${renderPage(p, { maxChars: 6000 }).text}`);
process.exit(r.failed && !r.modelCalls ? 1 : 0);
