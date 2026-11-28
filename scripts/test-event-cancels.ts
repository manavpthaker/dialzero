// A cancelled meeting leaves the day: cancellation emails (Google "Canceled event: …", Outlook "Canceled: …") and the
// assistant's mark_event_cancelled both record it; listRawEvents and list_events drop a matching event.
//   npm run test:event-cancels
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = mkdtempSync(join(tmpdir(), 'assistant-cancels-'));
process.env.ASSISTANT_DB_PATH = join(tempRoot, 'isolated.db');
const ec = await import('../src/event-cancels.js');
await import('../src/tools/index.js');
const { calendarTools } = await import('../src/tools/calendar.js');

let passed = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`PASS  ${name}`); };
const at = (iso: string) => ({ title: 'Team Sync', start: iso });

await check('cancellation subjects: Google with its date, Outlook by title', () => {
  assert.deepEqual(ec.cancelFromSubject('Canceled event: Alex <> Sam Dinner @ Mon Nov 9, 2026 7pm - 9:30pm (EST) (alex@example.com)'), { title: 'Alex <> Sam Dinner', day: '2026-11-09' });
  assert.deepEqual(ec.cancelFromSubject('Canceled: Team Sync'), { title: 'Team Sync', day: null });
  assert.equal(ec.cancelFromSubject('Your subscription renews soon'), null);
});

await check('the assistant marks it: that day\'s event is cancelled, the next week\'s is not', async () => {
  const tool = calendarTools.find((t) => t.definition.name === 'mark_event_cancelled')!;
  assert.match(String(await tool.handler({ title: 'Team Sync', date: '2026-11-19' }, { groupKey: 'admin' } as never)), /won't show it/);
  assert.ok(ec.isCancelled(at('2026-11-19T17:30:00Z')));
  assert.ok(!ec.isCancelled(at('2026-11-26T17:30:00Z')));
  assert.match(String(await tool.handler({ title: 'Team Sync' }, { groupKey: 'admin' } as never)), /Need the event title and its date/);
});

await check('a scanned email with no date covers the next one by that title, within two days', async () => {
  ec.setCancelSearch(async () => [{ subject: 'Canceled: Budget review' }, { subject: 'Re: lunch' }]);
  ec.resetCancelScan();
  assert.equal(await ec.scanCancellations(), 1);
  assert.equal(await ec.scanCancellations(), 0, 'at most every 15 minutes');
  const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
  assert.ok(ec.isCancelled({ title: 'Budget review', start: soon }));
  assert.ok(ec.isCancelled({ title: 'FW: Budget Review!', start: soon }), 'case, punctuation and FW: ignored');
  assert.ok(!ec.isCancelled({ title: 'Budget review', start: new Date(Date.now() + 9 * 86_400_000).toISOString() }));
  ec.setCancelSearch(null);
});

await check('withoutCancelled drops a matching Google event and keeps the rest; all-day events by their date', () => {
  const events = [
    { summary: 'Team Sync', start: { dateTime: '2026-11-19T12:30:00-05:00' } },
    { summary: 'Team Sync', start: { dateTime: '2026-11-26T12:30:00-05:00' } },
    { summary: 'Dentist', start: { dateTime: '2026-11-19T15:00:00-05:00' } },
    { summary: 'Team Sync', start: { date: '2026-11-19' } },
  ];
  assert.deepEqual(ec.withoutCancelled(events).map((e) => `${e.summary} ${e.start.dateTime ?? e.start.date}`), ['Team Sync 2026-11-26T12:30:00-05:00', 'Dentist 2026-11-19T15:00:00-05:00']);
});

await check('wired: listRawEvents and list_events both drop cancelled events', () => {
  const c = readFileSync(new URL('../src/tools/calendar.ts', import.meta.url), 'utf8');
  assert.equal((c.match(/withoutCancelled\(/g) ?? []).length, 2);
});

console.log(`\n${passed} passed`);
rmSync(tempRoot, { recursive: true, force: true });
process.exit(0);
