// The areas of the owner's life that get a page (src/context-pages.ts). `match` decides what goes on the page and
// which message brings the page into a reply. These are generic starting areas; add your own (or change these) in
// context/shared/areas.json (gitignored, personal):
//   [{ "key": "garden", "title": "The garden", "words": ["garden", "tomatoes", "compost"], "groups": [] }]
// A key that matches a default replaces it. Words are matched whole, case-insensitive.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AreaDef {
  /** Page key is `area:<key>`. */
  key: string;
  title: string;
  match: RegExp;
  /** Facts filed in these groups belong here whatever they say. */
  groups?: string[];
}

export const DEFAULT_AREAS: AreaDef[] = [
  {
    key: 'home',
    title: 'Home and repairs',
    match: /\b(repairs?|plumb(?:er|ing)|leak(?:s|ing)?|hvac|furnace|boiler|roof(?:er|ing)?|gutters?|contractor|handyman|electrician|appliances?|dishwasher|washer|dryer|fridge|refrigerator|water heater|garage door|basement|landscap\w*|lawn|snow removal|pest control|exterminator|house cleaners?|home insurance|homeowners)\b/i,
    groups: ['home'],
  },
  {
    key: 'health',
    title: 'Health',
    match: /\b(doctors?|dr\.?\s+[a-z]+|dentist|dental|neurolog\w*|pediatric\w*|dermatolog\w*|cardiolog\w*|ophthalmolog\w*|optometr\w*|physical therapy|clinic|hospital|urgent care|diagnos\w*|prescriptions?|medications?|lab results?|blood test|mri|ct scan|allerg\w*|vaccines?|health insurance|insurance card|copay|deductible)\b/i,
    groups: ['health'],
  },
  {
    key: 'money',
    title: 'Money',
    match: /\b(invoices?|bills?\b|billing|payments?|paycheck|payroll|salary|bank|credit card|loans?|mortgage|tax(?:es)?|accountant|cpa|401k|roth|budget|refunds?|venmo|zelle|premium|subscriptions?)\b/i,
    groups: ['finance'],
  },
  {
    key: 'work',
    title: 'Work',
    match: /\b(work|office|meeting|standup|client|colleague|manager|boss|deadline|project|quarterly|performance review|onboarding|payroll portal)\b/i,
    groups: ['work'],
  },
  {
    key: 'family',
    title: 'Family logistics',
    match: /\b(school|pick-?ups?|drop-?offs?|daycare|preschool|summer camp|soccer|hockey|swim(?:ming)?|babysit\w*|sitter|nanny|playdate|birthday party|cleaners coming|parents? visit\w*|family calendar)\b/i,
    groups: ['home', 'family'],
  },
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const areasFile = () => join(process.env.ASSISTANT_CONTEXT_ROOT?.trim() || join(__dirname, '..', '..', 'context'), 'shared', 'areas.json');
const esc = (w: string) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');

let cached: AreaDef[] | null = null;
/** The default areas with the owner's own (context/shared/areas.json) on top. */
export function areas(): AreaDef[] {
  if (cached) return cached;
  const out = new Map(DEFAULT_AREAS.map((a) => [a.key, a]));
  try {
    if (existsSync(areasFile())) {
      const raw = JSON.parse(readFileSync(areasFile(), 'utf8')) as Array<{ key?: string; title?: string; words?: string[]; groups?: string[] }>;
      for (const r of Array.isArray(raw) ? raw : []) {
        const key = String(r.key ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        const words = (r.words ?? []).map(String).filter((w) => w.trim().length >= 2);
        if (!key || !words.length) continue;
        out.set(key, { key, title: String(r.title ?? key), match: new RegExp(`\\b(${words.map(esc).join('|')})\\b`, 'i'), ...(r.groups?.length ? { groups: r.groups.map(String) } : {}) });
      }
    }
  } catch (err) { console.warn('[context-areas] areas.json unreadable:', err instanceof Error ? err.message : err); }
  cached = [...out.values()];
  return cached;
}
/** Tests and a changed areas.json: read it again. */
export function resetAreas(): void { cached = null; }
