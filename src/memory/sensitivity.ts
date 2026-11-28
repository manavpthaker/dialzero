// Sensitivity at intake: health, money and children's data are tagged as they come in. Rules first, no model: a topic
// (health | finance | child) and a level. One word list serves the record (src/memory/episodes.ts) and anything else
// that needs to know whether a line is sensitive.
//   finance means the owner's own money (banks, loans, bills, payment apps); a work budget is work.
//   An undecided row (a word that only sometimes means it: "appointment", "payment", "school") is counted as unsure
//   and left untagged.
//   The household's children (profile `people` whose relationship is son, daughter, child or kid) count by name.
import { getProfileConfig } from '../config.js';

export type Topic = 'health' | 'finance' | 'child';
export type Level = 'public' | 'personal' | 'private' | 'secret';
export interface Tag { topic: Topic | null; level: Level | null; unsure?: string }

const MEDICAL = /\b(doctors?|dr\.?\s+[a-z]+|dentist|dental|neurolog\w*|pediatric\w*|dermatolog\w*|cardiolog\w*|ophthalmolog\w*|optometr\w*|eye exam|physical therapy|clinic|hospital|urgent care|check-?up|physical exam|lab work|blood test|mri)\b/i;
const HEALTH = /\b(therap(?:y|ist|ies)|vaccin\w*|sick|fever|flu|covid|how (?:are )?you(?:'re| are)? feeling|sleep(?:ing)? (?:with|problems?|apnea)|restless sleep|meds|medication|prescription|diagnos\w*|symptoms?|behavio(?:u)?ral health|pharmacy|psychiatr\w*|anxiety|depress\w*|mychart|insurance claim)\b/i;
const MY_MONEY = /\b(bank|credit union|loan|debt|credit card|card ending|mortgage|rent|paycheck|salary|payroll|zelle|venmo|paypal|cash ?app|tax(?:es)?|irs|1099|w-?2|balance|overdraft|failed payment|payment failed|direct deposit|routing)\b/i;
// A drop-off or pickup counts only as the school's: a car's drop-off isn't a kid's.
const KIDS = /\b(daycare|montessori|preschool|kindergarten|pediatric\w*|school (?:pick-?up|drop-?off))\b/i;
// Words that only sometimes mean it.
const UNSURE = /\b(appointment|payment|invoice|bill|school|pick-?up|kid|son|daughter|baby|test results?)\b/i;

let kidNames: RegExp | null | undefined;
/** The household's children by name, from the profile. */
function kidsByName(): RegExp | null {
  if (kidNames !== undefined) return kidNames;
  try {
    const names = (getProfileConfig().people ?? [])
      .filter((p) => /\b(son|daughter|child|kid|baby)\b/i.test(p.relationship ?? ''))
      .flatMap((p) => [p.name, p.fullName ?? '', ...(p.aliases ?? [])])
      .map((n) => n.trim()).filter((n) => n.length >= 3)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    kidNames = names.length ? new RegExp(`\\b(${names.join('|')})\\b`, 'i') : null;
  } catch { kidNames = null; }
  return kidNames;
}
/** Tests change the profile; this drops the cached names. */
export function resetSensitivityNames(): void { kidNames = undefined; }

/** The tag for a piece of text (and, for the record, its title). */
export function tagText(text: string): Tag {
  const t = text ?? '';
  if (MEDICAL.test(t) || HEALTH.test(t)) return { topic: 'health', level: 'private' };
  const kids = kidsByName();
  if (KIDS.test(t) || (kids && kids.test(t))) return { topic: 'child', level: 'private' };
  if (MY_MONEY.test(t)) return { topic: 'finance', level: 'private' };
  const u = UNSURE.exec(t);
  return u ? { topic: null, level: null, unsure: u[1].toLowerCase() } : { topic: null, level: null };
}
export const isSensitive = (text: string): boolean => tagText(text).topic != null;
export { MEDICAL };
