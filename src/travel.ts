// Live train status and door-to-door travel times for the owner's chat. Without these the model
// says "no feed shows a delay" or "it's a short walk" with nothing behind it. Both lookups are free
// and keyless: Amtraker (Amtrak's own live data, re-served) and OSRM on OpenStreetMap (Nominatim to
// find an address). Neither sends anything about the owner: a train number, an address, or two
// places' coordinates.

import { factsAbout } from './db.js';
import { getOwner, getTimezone } from './config.js';

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
const UA = { 'User-Agent': 'dialzero-personal-assistant/1.0' };

/** A place the owner has saved: a name ("home", "work") and its address. */
export interface SavedPlace { name: string; address: string }

export interface TravelDeps { fetch?: Fetcher; now?: number; places?: () => SavedPlace[] }

const clock = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: getTimezone(), hour: 'numeric', minute: '2-digit' }) : '');
const lateMin = (sch?: string, act?: string) => (sch && act ? Math.round((Date.parse(act) - Date.parse(sch)) / 60_000) : 0);
const lateWords = (m: number) => (m >= 2 ? `${m} min late` : m <= -2 ? `${-m} min early` : 'on time');

export interface Stop { name: string; code: string; schArr?: string; schDep?: string; arr?: string; dep?: string; status?: string; platform?: string }
export interface Train { routeName: string; trainNum: string; trainID: string; trainState?: string; statusMsg?: string; lastValTS?: string; eventName?: string; stations: Stop[]; alerts?: Array<{ message?: string }> }

/** Today's run of an Amtrak train (Amtraker), or why not: 'none' (no live run) or 'down' (the feed didn't answer). */
export async function fetchTrain(train: string | number, deps: TravelDeps = {}): Promise<Train | { error: 'none' | 'down'; status?: number }> {
  const f = deps.fetch ?? fetch;
  const num = String(train ?? '').replace(/\D/g, '');
  let data: Record<string, Train[]>;
  try {
    const r = await f(`https://api-v3.amtraker.com/v3/trains/${num}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { error: 'down', status: r.status };
    data = await r.json() as Record<string, Train[]>;
  } catch { return { error: 'down' }; }
  const runs = Array.isArray(data) ? [] : (data[num] ?? []);
  if (!runs.length) return { error: 'none' };
  // trainID is "<num>-<day of month it left>": prefer today's run.
  const today = Number(new Date(deps.now ?? Date.now()).toLocaleDateString('en-US', { timeZone: getTimezone(), day: 'numeric' }));
  return runs.find((x) => Number(x.trainID.split('-')[1]) === today) ?? runs[0];
}

/** A stop on a run by name or code ("Philadelphia", "PHL", "New York"). */
export const stopOn = (t: Train, want: string): Stop | undefined => {
  const w = want.trim().toLowerCase();
  return w ? t.stations.find((s) => s.code.toLowerCase() === w || s.name.toLowerCase().includes(w) || w.includes(s.name.toLowerCase())) : undefined;
};
export { lateMin };

/** Amtrak only (Amtraker). Station: a name or code ("Philadelphia", "PHL"); the stop the owner cares about. */
export async function trainStatus(input: { train: string | number; station?: string }, deps: TravelDeps = {}): Promise<string> {
  const num = String(input.train ?? '').replace(/\D/g, '');
  if (!num) return 'Give an Amtrak train number, like 171. (Train status covers Amtrak; commuter rail and other lines aren\'t in this feed.)';
  const got = await fetchTrain(num, deps);
  if ('error' in got && got.error === 'down') return `The Amtrak feed didn't answer${got.status ? ` (${got.status})` : ''}. Say you couldn't get it; don't guess a time.`;
  if ('error' in got) return `Amtrak has no live run of train ${num} right now (not started yet, or already finished). Say so; don't guess a time.`;
  const t = got;
  const want = (input.station ?? '').trim().toLowerCase();
  const stop = want ? t.stations.find((s) => s.code.toLowerCase() === want || s.name.toLowerCase().includes(want)) : undefined;
  const first = t.stations[0];
  const next = t.stations.find((s) => s.status === 'Enroute');
  const lines = [`Amtrak ${t.trainNum} ${t.routeName} (live, as of ${clock(t.lastValTS)}).`];
  if (first?.status === 'Departed') lines.push(`Left ${first.name} at ${clock(first.dep)}, ${lateWords(lateMin(first.schDep, first.dep))} (scheduled ${clock(first.schDep)}).`);
  else if (first) lines.push(`Hasn't left ${first.name} yet; expected ${clock(first.dep)} (scheduled ${clock(first.schDep)}).`);
  if (stop) {
    const done = stop.status === 'Departed';
    const sch = stop.schDep ?? stop.schArr; const act = stop.dep ?? stop.arr;
    lines.push(`${stop.name}: ${done ? 'left' : 'expected'} ${clock(act)}, ${lateWords(lateMin(sch, act))} (scheduled ${clock(sch)})${stop.platform ? `, track ${stop.platform}` : ''}.`);
  } else if (want) lines.push(`No stop matching "${input.station}" on this train. Stops: ${t.stations.map((s) => s.name).join(', ')}.`);
  if (next) lines.push(`Next stop ${next.name}, expected ${clock(next.arr ?? next.dep)}.`);
  const last = t.stations[t.stations.length - 1];
  if (last && last !== stop) lines.push(`Arrives ${last.name} ${clock(last.arr)} (scheduled ${clock(last.schArr)}).`);
  const alerts = (t.alerts ?? []).map((a) => a.message).filter(Boolean);
  if (alerts.length) lines.push(`Alerts: ${alerts.join(' | ')}`);
  if (t.statusMsg?.trim()) lines.push(`Note: ${t.statusMsg.trim()}`);
  return lines.join('\n');
}

export type Mode = 'walk' | 'drive' | 'bike';
const PROFILE: Record<Mode, string> = { walk: 'routed-foot/route/v1/foot', drive: 'routed-car/route/v1/driving', bike: 'routed-bike/route/v1/bike' };

interface Spot { name: string; lat: number; lon: number }

/** The owner's saved addresses (facts `home_address` / `work_address`), as named places. */
export function savedPlaces(): SavedPlace[] {
  const out: SavedPlace[] = [];
  try {
    const owner = getOwner();
    const facts = [...factsAbout(owner.name, 40), ...factsAbout('owner', 40)];
    const pick = (predicate: string) => facts.find((f) => f.predicate === predicate)?.object?.trim();
    const home = pick('home_address'); if (home) out.push({ name: 'home', address: home });
    const work = pick('work_address') ?? pick('office_address'); if (work) out.push({ name: 'work', address: work });
  } catch { /* no profile or database: no saved places */ }
  return out;
}

const SAVED_ALIASES: Record<string, string[]> = { home: ['home', 'house', 'my place'], work: ['work', 'office', 'the office', 'my office'] };

/** A saved place first ("home", "the office"), else the text as an address through OpenStreetMap. */
export async function locate(text: string, deps: TravelDeps = {}): Promise<Spot | null> {
  const q = text.trim();
  if (!q) return null;
  const bare = q.toLowerCase().replace(/^(?:the|my)\s+/, '');
  const places = (deps.places ?? savedPlaces)();
  const saved = places.find((p) => p.name.toLowerCase() === bare || (SAVED_ALIASES[p.name.toLowerCase()] ?? []).includes(bare));
  const query = saved ? saved.address : q;
  const f = deps.fetch ?? fetch;
  try {
    const r = await f(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const hits = await r.json() as Array<{ lat: string; lon: string; display_name: string }>;
    const h = hits[0];
    if (!h) return null;
    const name = saved ? `${saved.name} (${saved.address})` : h.display_name.split(',').slice(0, 3).join(',').trim();
    return { name, lat: Number(h.lat), lon: Number(h.lon) };
  } catch { return null; }
}

export async function travelTime(input: { from: string; to: string; mode?: string }, deps: TravelDeps = {}): Promise<string> {
  const modes: Mode[] = input.mode && ['walk', 'drive', 'bike'].includes(input.mode) ? [input.mode as Mode] : ['walk', 'drive'];
  const [a, b] = await Promise.all([locate(input.from, deps), locate(input.to, deps)]);
  if (!a || !b) return `Couldn't find ${!a ? `"${input.from}"` : `"${input.to}"`} on the map. Ask the owner for the address (or check the calendar invite); don't guess a time or distance.`;
  const f = deps.fetch ?? fetch;
  const out: string[] = [`From ${a.name} to ${b.name}:`];
  for (const m of modes) {
    try {
      const r = await f(`https://routing.openstreetmap.de/${PROFILE[m]}/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`, { headers: UA, signal: AbortSignal.timeout(10_000) });
      const d = await r.json() as { code?: string; routes?: Array<{ duration: number; distance: number }> };
      const route = d.routes?.[0];
      if (!r.ok || d.code !== 'Ok' || !route) { out.push(`${m}: no route found.`); continue; }
      const miles = route.distance / 1609.34;
      out.push(`${m === 'walk' ? 'Walking' : m === 'drive' ? 'Driving' : 'Biking'}: about ${Math.max(1, Math.round(route.duration / 60))} min, ${miles < 10 ? miles.toFixed(1) : Math.round(miles)} miles${m === 'drive' ? ' (without traffic)' : ''}.`);
    } catch { out.push(`${m}: the routing service didn't answer.`); }
  }
  out.push('Source: OpenStreetMap routing. No transit times here: for subway or bus, say so or use web_search.');
  return out.join('\n');
}
