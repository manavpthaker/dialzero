// npm run -s omi-live -- stats [--hours 24]   how the live Omi feed behaved (no words, except lines that say the assistant's name)
// npm run -s omi-live -- url                  the URL to paste into Omi > Settings > Developer > Real-time transcript
// npm run -s omi-live -- clear                delete every stored live line now
import 'dotenv/config';
import { clearLive, liveStats } from '../src/omi-live.js';
import { getTimezone } from '../src/config.js';
import { tzAbbrev } from '../src/lib/time.js';

const [cmd = 'stats', ...rest] = process.argv.slice(2);
const hours = Number(rest[rest.indexOf('--hours') + 1]) || 24;

if (cmd === 'url') {
  const secret = process.env.OMI_LIVE_SECRET?.trim();
  if (!secret || secret.length < 24) { console.error('OMI_LIVE_SECRET is missing or shorter than 24 characters in .env'); process.exit(1); }
  const base = process.env.OMI_LIVE_BASE_URL?.trim().replace(/\/$/, '');
  if (!base) { console.error('Set OMI_LIVE_BASE_URL in .env to the public HTTPS address that reaches the voice server (e.g. a Tailscale Funnel or tunnel URL)'); process.exit(1); }
  console.log(`${base}/omi/live/${secret}`);
} else if (cmd === 'clear') {
  console.log(`Deleted ${clearLive()} live line(s).`);
} else {
  const s = liveStats(Date.now() - hours * 3600_000);
  const at = (t: number | null) => (t ? `${new Date(t).toLocaleString('en-US', { timeZone: getTimezone() })} ${tzAbbrev()}` : '—');
  console.log(`Last ${hours}h: ${s.segments} segments in ${s.batches} batches across ${s.sessions} session(s)`);
  console.log(`First ${at(s.firstAt)}, last ${at(s.lastAt)}`);
  console.log(`Median gap between batches: ${s.medianGapS ?? '—'}s; median words per segment: ${s.medianWords ?? '—'}`);
  console.log(`Marked as you: ${s.mine}; speaker unknown: ${s.unknownSpeaker}`);
  if (s.assistantLines.length) { console.log("Lines that say the assistant's name:"); for (const l of s.assistantLines) console.log(`  ${l}`); }
}
