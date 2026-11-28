// What the live ingest did (ITEMS_INGEST_LIVE=on) or would have done (=log) on one day, in plain lines.
//   npm run items:ingest-log              today
//   npm run items:ingest-log -- 2026-11-20
import 'dotenv/config';

const { daySummary, ingestMode } = await import('../src/items/ingest-live.js');
const day = process.argv.slice(2).find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
console.log(`Live ingest is ${ingestMode()}.`);
console.log(daySummary(day));
process.exit(0);
