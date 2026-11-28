// Meaning search for the record (optional, off by default): local vectors for docs whose text changed. Needs
// MEMORY_EMBED_MODEL (e.g. Xenova/bge-small-en-v1.5) and transformers.js installed outside the repo:
//   mkdir -p ~/.cache/assistant-embed && cd ~/.cache/assistant-embed && npm i @huggingface/transformers
// One heavy job at a time: run it alone, niced; it refuses with too little free memory (MEMORY_EMBED_MIN_FREE_PCT, 25).
//   nice -n 15 npm run memory:embed [-- --max 5000]
const S = await import('../src/memory/search.js');
const model = S.embedModel();
if (!model) { console.log('MEMORY_EMBED_MODEL is not set: meaning search is off (keyword search still works).'); process.exit(0); }
const busy = process.argv.includes('--force') ? null : S.embedGuard();
if (busy) { console.log(`Not embedding now: ${busy} (--force to override).`); process.exit(0); }
const i = process.argv.indexOf('--max');
const max = i >= 0 ? Number(process.argv[i + 1]) : undefined;
S.buildIndex();
const embed = await S.localEmbedder(model);
const r = await S.embedDocs(model, embed, { log: (s) => console.log(s), ...(max ? { max } : {}) });
console.log(JSON.stringify({ model, ...r }));
process.exit(0);
