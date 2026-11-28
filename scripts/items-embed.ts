// Meaning search for search_items (optional, off by default): local vectors for the items index rows whose text
// changed. Uses the record's embedder (MEMORY_EMBED_MODEL, transformers.js outside the repo; see memory:embed).
// One heavy job at a time: run it alone, niced; it refuses with too little free memory (MEMORY_EMBED_MIN_FREE_PCT).
//   nice -n 15 npm run items:embed [-- --max 5000]
import 'dotenv/config';

const S = await import('../src/memory/search.js');
const I = await import('../src/items/search.js');
const model = S.embedModel();
if (!model) { console.log('MEMORY_EMBED_MODEL is not set: meaning search is off (search_items still finds words and people).'); process.exit(0); }
const busy = process.argv.includes('--force') ? null : S.embedGuard();
if (busy) { console.log(`Not embedding now: ${busy} (--force to override).`); process.exit(0); }
const i = process.argv.indexOf('--max');
const max = i >= 0 ? Number(process.argv[i + 1]) : undefined;
const embed = await S.localEmbedder(model);
const r = await I.embedItemDocs(model, embed, max ? { max } : {});
console.log(JSON.stringify({ model, ...r }));
process.exit(0);
