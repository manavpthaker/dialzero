// What the assistant's memory finds for one question: the search hits and the context pack, printed (read-only).
//   npm run memory:pack -- "when is Sam's birthday?"
const q = process.argv.slice(2).join(' ').trim();
if (!q) { console.error('Usage: npm run memory:pack -- "a question"'); process.exit(2); }
const S = await import('../src/memory/search.js');
const P = await import('../src/memory/context-pack.js');
S.buildIndex();
const hits = await S.search(q, { limit: 12 });
const pack = P.buildContextPack(q, { hits });
console.log(pack.text);
console.log(`\n(${pack.tokens} tokens; ${pack.sections.map((s) => `${s.name} ${s.tokens}${s.dropped ? ` +${s.dropped} dropped` : ''}`).join(', ')})`);
process.exit(0);
