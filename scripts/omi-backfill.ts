import 'dotenv/config';
// Re-reads Omi's history with today's rules: facts only, dated when said, no tasks.
//   npm run omi:backfill -- --dry-run                  how many conversations are left; nothing read
//   npm run omi:backfill -- --limit 5                  a small test
//   npm run omi:backfill -- [--since 2026-09-01]       everything since then (default: 90 days), stopping at $5 (--max-usd)
// Omi rate-limits: it waits and carries on. Safe to stop and run again. One heavy job at a time.
const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const { withLlmContext } = await import('../src/lib/llm-context.js');
const { backfillHistory } = await import('../src/omi-sync.js');
const { omiBusyUntil, isRateLimit } = await import('../src/lib/omi-limit.js');
const limit = arg('--limit'), maxUsd = arg('--max-usd'), since = arg('--since');
const dryRun = process.argv.includes('--dry-run');
const run = () => withLlmContext({ caller: 'omi-backfill', lane: 'batch' }, () => backfillHistory({ dryRun, limit: limit ? +limit : undefined, maxUsd: maxUsd ? +maxUsd : undefined, since }));
const pause = async () => {
  const until = Math.max(omiBusyUntil() || 0, Date.now() + 60_000);
  console.log(`Omi is busy; waiting until ${new Date(until).toISOString()}`);
  await new Promise((r) => setTimeout(r, until - Date.now() + 30_000));
};
for (let tries = 0; tries < 60; tries++) {
  try {
    const r = await run();
    console.log(JSON.stringify(r));
    if (r.stopped !== 'omi_busy') break;
  } catch (err) {
    if (!isRateLimit(err)) throw err;
  }
  await pause();
}
process.exit(0);
